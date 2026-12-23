import {
  type Action,
  asField,
  asHex,
  type ChainJob,
  type JobSpec,
  jobId,
  paymentTicket,
  termsHash,
  toInvocation,
} from "@steed/chain";
import {
  agreement,
  allocation,
  claimContext,
  type Deployment,
  digest,
  type EvidenceRef,
  entitlement,
  type errorCode,
  feeCap,
  field,
  type ProofBundle,
  proofBundle,
  type Source,
  TERMS,
} from "@steed/schema";
import { testnetPin } from "./pins";
import { planFor } from "./storage";

const remedies = {
  INVALID_INPUT: "Check the agreement fields and use canonical Stellar addresses and integers.",
  NOT_READY: "Read the latest job and ledger time before continuing.",
  NOT_AUTHORIZED: "Obtain a new approval from the agreement owner.",
  ALREADY_APPLIED: "Read the stored result before considering another operation.",
  EXPIRED: "Check the deadline and return any unearned reserve when filing ends.",
  REVOKED: "Stop further spending. Previously earned work may still be claimed.",
  SOURCE_MISMATCH: "Use the evidence provider fixed when the agreement was funded.",
  UNTRUSTED_EVIDENCE: "Check the authenticated commitment, ticket and observation time.",
  EVIDENCE_INCOMPLETE: "Collect the missing evidence within the work window.",
  INVALID_PROOF: "Prepare a proof against this agreement’s exact commitments.",
  STALE_REVISION: "Reload the job and regenerate the proof for its current revision.",
  ARTIFACT_MISMATCH: "Use the registered policy, deployment and verification key.",
} as const satisfies Partial<Record<keyof typeof errorCode.enum, string>>;

export class ActionError extends Error {
  constructor(readonly code: keyof typeof remedies) {
    super(remedies[code]);
    this.name = "ActionError";
  }
}

/** Decode a settlement contract error only after identifying its emitting contract. */
export function contractError(code: number) {
  const mapping = [
    "NOT_READY",
    "INVALID_INPUT",
    "ALREADY_APPLIED",
    "EXPIRED",
    "REVOKED",
    "EVIDENCE_INCOMPLETE",
    "UNTRUSTED_EVIDENCE",
    "INVALID_PROOF",
    "STALE_REVISION",
    "ALREADY_APPLIED",
    "NOT_READY",
    "SOURCE_MISMATCH",
    "NOT_AUTHORIZED",
    "ALREADY_APPLIED",
  ] as const;
  const known = mapping[code - 1];
  return known ? new ActionError(known) : undefined;
}

function expect(ok: unknown, code: keyof typeof remedies = "INVALID_INPUT"): asserts ok {
  if (!ok) throw new ActionError(code);
}
const timestamp = (t: number) => Number.isSafeInteger(t) && t > 0;
const nonzero = (hex: string) => digest.safeParse(hex).success && !/^0+$/.test(hex);

function checked<A extends Action>(action: A): A {
  try {
    toInvocation(action);
    return action;
  } catch {
    throw new ActionError("INVALID_INPUT");
  }
}

export type PolicyRegistration = Readonly<{
  policy: string;
  source: Source;
  policyRoot: string;
  verifier: string;
  keyHash: string;
}>;

/** An external policy can exercise this interface without receiving any settlement authority. */
export interface PolicyAdapter<Input, Proof = ProofBundle> {
  readonly registration: PolicyRegistration;
  prove(input: Input, context: string, signal?: AbortSignal): Promise<Proof>;
  verify(proof: Proof, context: string, signal?: AbortSignal): Promise<boolean>;
}

export async function evaluatePolicy<T, P>(
  expected: PolicyRegistration,
  adapter: PolicyAdapter<T, P>,
  input: T,
  context: string,
  signal?: AbortSignal,
): Promise<P> {
  const registered = adapter.registration;
  expect(
    expected.policy === registered.policy &&
      expected.source === registered.source &&
      expected.policyRoot === registered.policyRoot &&
      expected.verifier === registered.verifier &&
      expected.keyHash === registered.keyHash,
    "ARTIFACT_MISMATCH",
  );
  expect(digest.safeParse(context).success);
  signal?.throwIfAborted();
  const proof = await adapter.prove(input, context, signal);
  signal?.throwIfAborted();
  expect(await adapter.verify(proof, context, signal), "INVALID_PROOF");
  signal?.throwIfAborted();
  return proof;
}

function prepare(pin: Deployment, input: JobSpec) {
  const p = structuredClone(input);
  expect(p.sponsor === pin.sponsor && p.operator === pin.payee && p.worker === pin.worker);
  expect(
    ["simulator", "contract", "observer"].includes(p.source) &&
      nonzero(p.nonce) &&
      field.safeParse(p.policyRoot).success &&
      p.policyRoot !== "0" &&
      Array.isArray(p.tickets) &&
      p.tickets.length === (p.source === "simulator" ? 0 : 4) &&
      p.tickets.every(nonzero) &&
      Number.isSafeInteger(p.workSeconds) &&
      p.workSeconds >= 10 &&
      p.workSeconds <= TERMS.workSeconds &&
      Number.isSafeInteger(p.filingSeconds) &&
      p.filingSeconds >= 10 &&
      p.filingSeconds <= TERMS.filingSeconds,
  );
  try {
    const id = jobId(pin.core, p.sponsor, p.nonce);
    return { id, plan: p, terms: termsHash(id, p) };
  } catch {
    throw new ActionError("INVALID_INPUT");
  }
}

type Sealed = { root: string; at: number; sensor: string; dock: string };
type Observed = { root: string; at: number; count: number; signature: string };

/** Constructs ABI-checked actions only. Signers and transaction submission stay with the caller.
 * Use a fresh readJob result and ledger close time to obtain a new view after every transition. */
export function agreementActions(deployment: Deployment, input: JobSpec) {
  const pin = testnetPin(deployment);
  const { id, plan, terms } = prepare(pin, input);
  const { source, policyRoot } = plan;
  const kind = source === "simulator" ? "mission" : "payments";
  const feeReserve = feeCap(kind);
  const principalReserve = source === "contract" ? TERMS.beneficiary * 4n : 0n;

  function at(snapshot: ChainJob, now: number) {
    const job = structuredClone(snapshot);
    try {
      planFor(pin, id, job);
    } catch {
      throw new ActionError("UNTRUSTED_EVIDENCE");
    }
    expect(asHex(job.terms) === terms, "SOURCE_MISMATCH");
    expect(
      timestamp(now) &&
        now >= Number(job.opened) &&
        now >= Number(job.observed) &&
        now >= Number(job.revoked_at),
      "NOT_READY",
    );
    const a = agreement.parse({
      version: 1,
      id,
      kind,
      source,
      policyRoot,
      termsHash: terms,
      network: pin.network,
      epoch: pin.epoch,
      core: pin.core,
      verifier: pin[kind].verifier,
      asset: pin.asset,
      sponsor: pin.sponsor,
      payee: pin.payee,
      openedAt: Number(job.opened),
      workEnd: Number(job.work_end),
      claimEnd: Number(job.claim_end),
    });
    const registration: PolicyRegistration = Object.freeze({
      policy: kind,
      source,
      policyRoot,
      verifier: a.verifier,
      keyHash: pin[kind].keyHash,
    });
    const evidence: EvidenceRef | null =
      job.count === 0
        ? null
        : {
            source,
            count: job.count,
            root: asField(job.root),
            attestation: asHex(job.attestation),
            observedAt: Number(job.observed),
          };
    const context = evidence && claimContext(a, job.revision, evidence);
    const open = () => expect(!job.closed, "ALREADY_APPLIED");
    const work = (required: Source, observed: number) => {
      open();
      expect(source === required, "SOURCE_MISMATCH");
      expect(
        timestamp(observed) &&
          observed <= now &&
          observed >= Number(job.opened) &&
          observed >= Number(job.observed),
        "UNTRUSTED_EVIDENCE",
      );
      expect(now < a.claimEnd && observed < a.workEnd, "EXPIRED");
      // Revocation stops every new debit, but timely signed evidence may still arrive late.
      expect(!job.revoked || (required !== "contract" && observed < Number(job.revoked_at)), "REVOKED");
    };
    function claimContextNow() {
      open();
      expect(now < a.claimEnd, "EXPIRED");
      expect(context, "EVIDENCE_INCOMPLETE");
      return context;
    }
    const claim = (bundle: ProofBundle) => {
      const digest = claimContextNow();
      const parsed = proofBundle.safeParse(bundle);
      expect(parsed.success && parsed.data.policy === kind, "INVALID_PROOF");
      const [earned, policy, root, , hi, lo] = parsed.data.publicSignals;
      const outcome = Number(earned);
      expect(
        hi === BigInt(`0x${digest.slice(0, 32)}`).toString() &&
          lo === BigInt(`0x${digest.slice(32)}`).toString(),
        "STALE_REVISION",
      );
      expect(policy === policyRoot && root === asField(job.root), "UNTRUSTED_EVIDENCE");
      expect(outcome <= (kind === "mission" ? 1 : Math.min(job.count, TERMS.count)), "INVALID_PROOF");
      expect(entitlement(kind, outcome) > job.paid, "ALREADY_APPLIED");
      return checked({ method: "claim", id, prior: job.revision, bundle: parsed.data });
    };
    return {
      agreement: Object.freeze(a),
      registration,
      evidence,
      context,
      revision: job.revision,
      fees: allocation(feeReserve, job.paid, job.closed),
      principal:
        source === "contract"
          ? allocation(principalReserve, TERMS.beneficiary * BigInt(job.count), job.closed)
          : null,
      payOnce(index: number, to: string, salt: string) {
        work("contract", now);
        expect(Number.isSafeInteger(index) && index >= 0 && index < TERMS.count && to !== pin.core);
        expect((job.mask & (1 << index)) === 0, "ALREADY_APPLIED");
        let ticket: string;
        try {
          ticket = paymentTicket(id, index, to, salt);
        } catch {
          throw new ActionError("INVALID_INPUT");
        }
        expect(ticket === plan.tickets[index], "UNTRUSTED_EVIDENCE");
        return checked({ method: "pay_once", id, index, to, salt });
      },
      seal({ root, at, sensor, dock }: Sealed) {
        work("simulator", at);
        expect(job.count === 0, "ALREADY_APPLIED");
        return checked({ method: "seal", id, root, at, sensor, dock });
      },
      observe({ root, at, count, signature }: Observed) {
        work("observer", at);
        expect(Number.isSafeInteger(count) && count <= 8 && count > 0);
        expect(count > job.count, "ALREADY_APPLIED");
        return checked({ method: "observe", id, root, at, count, signature });
      },
      claim,
      async proveClaim<T>(adapter: PolicyAdapter<T>, input: T, signal?: AbortSignal) {
        return claim(await evaluatePolicy(registration, adapter, input, claimContextNow(), signal));
      },
      revoke() {
        open();
        expect(!job.revoked, "ALREADY_APPLIED");
        return checked({ method: "revoke", id });
      },
      close() {
        open();
        expect(now >= a.claimEnd, "NOT_READY");
        return checked({ method: "close", id });
      },
    };
  }
  return {
    id,
    termsHash: terms,
    feeReserve,
    principalReserve,
    approve(expires: number, now: number) {
      expect(timestamp(expires) && timestamp(now) && expires > now && expires <= now + 900, "EXPIRED");
      return checked({ method: "approve", owner: plan.owner, mandate: terms, expires });
    },
    fund: () => checked({ method: "fund", plan: structuredClone(plan) }),
    get: () => checked({ method: "get", id }),
    receipt(revision: number) {
      expect(
        Number.isSafeInteger(revision) && revision >= 1 && revision <= (kind === "mission" ? 2 : 5),
      );
      return checked({ method: "receipt", id, revision });
    },
    at,
  };
}
