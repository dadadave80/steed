import { type Action, asField, asHex } from "@steed/chain";
import { ServiceError } from "@steed/db";
import { type PaymentsWitness, paymentEvidenceRoot, paymentPolicyRoot } from "@steed/prover";
import {
  type Agreement,
  claimContext,
  type Deployment,
  type EvidenceRef,
  hashParts,
  rawDigest,
  sourceTag,
  statement,
  unsigned,
} from "@steed/schema";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { canonical, type PaymentFact, type PaymentReference, paymentFact } from "./facts.ts";
import { type MixedProgram, mixedProgram, UNRELATED_INDEX, unrelatedTicket } from "./mixed.ts";
import {
  deployment,
  type ObserverPlan,
  type ObserverStore,
  type ReadRpc,
  readJob,
  valid,
} from "./plan.ts";

type Observe = Extract<Action, { method: "observe" }>;
export interface Observation {
  agreement: Agreement;
  revision: number;
  ledger: number;
  evidence: EvidenceRef;
  /** Private facts needed to repeat the independent check. */
  records: PaymentFact[];
  witness: PaymentsWitness;
  action: Observe;
  context: string;
  auditSignature: string;
}
type Audit = Pick<Observation, "agreement" | "evidence" | "revision" | "ledger" | "records">;

function note(records: PaymentFact[]) {
  valid(records.length > 0);
  return {
    root: paymentEvidenceRoot(records.map((r) => r.ticket)),
    count: records.length,
    observedAt: records.at(-1)!.closedAt,
  };
}

/** Supplement the on-chain statement with a separately verifiable checkpoint and private references. */
function auditMessage(snapshot: Audit) {
  const { agreement: a, evidence, revision, ledger, records } = snapshot;
  return rawDigest(
    hashParts(
      "steed/observer-audit/1",
      rawDigest(hashParts("steed/observer-epoch/1", Buffer.from(a.epoch))),
      rawDigest(a.id),
      rawDigest(a.termsHash),
      rawDigest(evidence.attestation),
      unsigned(sourceTag.observer, 4),
      unsigned(a.openedAt, 8),
      unsigned(a.workEnd, 8),
      unsigned(a.claimEnd, 8),
      unsigned(revision, 4),
      unsigned(ledger, 4),
      ...records.flatMap((record) => [
        rawDigest(record.hash),
        unsigned(record.operationIndex, 4),
        unsigned(record.index, 4),
        unsigned(record.ledger, 4),
        unsigned(record.position, 4),
        unsigned(record.closedAt, 8),
        rawDigest(record.ticket),
      ]),
    ),
  );
}

function validOrder(records: PaymentFact[], mixed?: MixedProgram) {
  if (!mixed) return records.length <= 4 && records.every((r) => r.index < UNRELATED_INDEX);
  // Initial filing may stop at a timely prefix, including immediately after
  // the unrelated transfer. Repair can append only the last obligation.
  const order = [0, 1, UNRELATED_INDEX, 2, 3];
  return records.length <= order.length && records.every((r, i) => r.index === order[i]);
}

export function verifyObservation(
  snapshot: Observation,
  manifest: Deployment,
  supplied?: MixedProgram,
): boolean {
  try {
    const d = deployment(manifest);
    const { agreement: a, evidence, action, records, witness } = snapshot;
    const key = Keypair.fromPublicKey(StrKey.encodeEd25519PublicKey(rawDigest(d.observer)));
    const mixed = mixedProgram(d, supplied);
    const ordered = canonical(records);
    const observed = note(ordered);
    const expected = statement("observer", a, observed);
    return (
      a.source === "observer" &&
      a.kind === "payments" &&
      a.network === "testnet" &&
      a.epoch === d.epoch &&
      a.core === d.core &&
      a.asset === d.asset &&
      a.payee === d.payee &&
      a.sponsor === d.sponsor &&
      a.verifier === d.payments.verifier &&
      action.method === "observe" &&
      action.id === a.id &&
      evidence.source === "observer" &&
      /^[a-f0-9]{128}$/.test(action.signature) &&
      /^[a-f0-9]{128}$/.test(snapshot.auditSignature) &&
      expected === evidence.attestation &&
      action.root === observed.root &&
      evidence.root === observed.root &&
      action.count === observed.count &&
      evidence.count === observed.count &&
      action.at === observed.observedAt &&
      evidence.observedAt === observed.observedAt &&
      witness.policy === "payments" &&
      paymentPolicyRoot(witness.tickets, witness.policySalt) === a.policyRoot &&
      witness.records.length === records.length &&
      validOrder(ordered, mixed) &&
      records.every(
        (r, i) =>
          ordered[i]?.hash === r.hash &&
          r.ticket === witness.records[i] &&
          (r.index === UNRELATED_INDEX
            ? !!mixed &&
              !witness.tickets.includes(r.ticket) &&
              r.ticket === unrelatedTicket(a.id, d.worker, witness.policySalt, mixed)
            : r.ticket === witness.tickets[r.index]),
      ) &&
      snapshot.context === claimContext(a, snapshot.revision - 1, evidence) &&
      key.verify(rawDigest(expected), Buffer.from(action.signature, "hex")) &&
      key.verify(auditMessage(snapshot), Buffer.from(snapshot.auditSignature, "hex"))
    );
  } catch {
    return false;
  }
}

export function createObserver(options: {
  deployment: Deployment;
  signer: Keypair;
  server: ReadRpc;
  store: ObserverStore;
  mixed?: MixedProgram;
}) {
  const { signer, server, store } = options;
  const d = deployment(options.deployment, store);
  const mixed = mixedProgram(d, options.mixed);
  if (!signer.canSign() || asHex(signer.rawPublicKey()) !== d.observer)
    throw new ServiceError("NOT_AUTHORIZED");
  // The private roster openings and policy salt stay with the caller.
  const snapshots = store.cas<Omit<Observation, "witness">>("observer.statement.v1");
  return {
    get program() {
      return mixed;
    },
    async observe(input: {
      plan: ObserverPlan;
      references: readonly PaymentReference[];
    }): Promise<Observation> {
      const { plan, references } = structuredClone(input);
      valid(references.length >= 1 && references.length <= (mixed ? 5 : 4));
      const funded = await readJob(server, d, plan, !!mixed);
      const { job, terms, ledger } = funded;
      if (job.closed || Number(ledger.closeTime) >= terms.claimEnd) throw new ServiceError("EXPIRED");
      const records = canonical(
        await Promise.all(references.map((r) => paymentFact(server, r, plan, funded, mixed))),
      );
      valid(validOrder(records, mixed) && records.length >= job.count);
      if (job.count > 0) {
        const prefix = note(records.slice(0, job.count));
        valid(
          asField(job.root) === prefix.root &&
            Number(job.observed) === prefix.observedAt &&
            asHex(job.attestation) === statement("observer", terms, prefix),
        );
      }
      const next = note(records);
      const attestation = statement("observer", terms, next);
      const evidence: EvidenceRef = { ...next, source: "observer", attestation };
      const checkpoint = await snapshots.update(plan.id, (prior) => {
        if (prior) {
          const earlier = prior.records;
          valid(
            earlier.length <= records.length &&
              earlier.every(
                (record, index) =>
                  record.hash === records[index]?.hash &&
                  record.ledger === records[index]?.ledger &&
                  record.position === records[index]?.position &&
                  record.closedAt === records[index]?.closedAt &&
                  record.ticket === records[index]?.ticket,
              ),
          );
          if (earlier.length === records.length) return { op: "noop", result: prior };
          if (job.count < earlier.length) throw new ServiceError("OPERATION_PENDING");
        }
        if (job.count >= next.count) throw new ServiceError("ALREADY_APPLIED");
        const revision = job.revision + 1;
        const signature = asHex(signer.sign(rawDigest(attestation)));
        const action: Observe = {
          method: "observe",
          id: plan.id,
          root: next.root,
          count: next.count,
          at: next.observedAt,
          signature,
        };
        const audit = { agreement: terms, revision, ledger: ledger.sequence, evidence, records };
        const value = {
          ...audit,
          action,
          context: claimContext(terms, job.revision, evidence),
          auditSignature: asHex(signer.sign(auditMessage(audit))),
        };
        return { op: "set", value, result: value };
      });
      const witness: PaymentsWitness = {
        policy: "payments",
        tickets: plan.funding.plan.tickets,
        policySalt: plan.policySalt,
        records: records.map((r) => r.ticket),
      };
      return { ...checkpoint, witness };
    },
  };
}
