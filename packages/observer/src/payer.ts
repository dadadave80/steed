import { asHex } from "@steed/chain";
import { type EffectJournal, ServiceError } from "@steed/db";
import { type Deployment, TERMS, xlm } from "@steed/schema";
import {
  Asset,
  BASE_FEE,
  type Keypair,
  Memo,
  Networks,
  Operation,
  type rpc,
  Transaction,
  TransactionBuilder,
} from "@stellar/stellar-sdk";
import { checkPayment, decodePayment, type PaymentReference } from "./facts.ts";
import { type MixedProgram, mixedProgram, paymentTerms, UNRELATED_INDEX } from "./mixed.ts";
import {
  checkNetwork,
  deployment,
  now,
  type ObserverPlan,
  type ObserverStore,
  type ReadRpc,
  readJob,
  valid,
  validatePlan,
} from "./plan.ts";

type PayRpc = ReadRpc & Pick<rpc.Server, "getAccount" | "sendTransaction">;
type Intent = { hash: string; confirmed: boolean; reportBuyer?: string; ticket?: string };
type PaymentInput = {
  plan: ObserverPlan;
  index: number;
  effects: EffectJournal;
  judgeApproved?: boolean;
};

/** Sign one funded stipend, or the separately authorized fixed mixed-program transfer. */
export function createClassicPayer(options: {
  deployment: Deployment;
  source: Keypair;
  server: PayRpc;
  store: ObserverStore;
  mixed?: MixedProgram;
}) {
  const { source, server, store } = options;
  const d = deployment(options.deployment, store);
  if (!source.canSign() || source.publicKey() !== d.worker) throw new ServiceError("NOT_AUTHORIZED");
  const attempts = store.cas<Intent[]>("observer.payments.v1");
  const outside = store.cas<Intent[]>("observer.unrelated.v1");
  const mixed = mixedProgram(d, options.mixed);

  // Freeze the mode in the payer journal as well as the example's run slot.
  // Older four-stipend journals have no reportBuyer and remain standard runs.
  function checkProgram(prior: Intent[] | null) {
    if (prior?.some((item) => item.reportBuyer !== mixed?.reportBuyer))
      throw new ServiceError("SOURCE_MISMATCH");
  }

  function slot(index: number) {
    return index === UNRELATED_INDEX ? { log: outside, offset: 0 } : { log: attempts, offset: index };
  }

  async function guard(
    plan: ObserverPlan,
    index: number,
    job: Awaited<ReturnType<typeof readJob>>["job"],
  ) {
    if (index === 3) {
      if (job.count !== (mixed ? 4 : 3) || job.revision !== 1 || job.paid !== 3n * TERMS.commission)
        throw new ServiceError("EVIDENCE_INCOMPLETE");
    } else if (job.revision !== 0 || (mixed && job.count !== 0)) {
      throw new ServiceError("ALREADY_APPLIED");
    }
    if (!mixed) return;
    const expected = paymentTerms(plan, UNRELATED_INDEX, mixed);
    if (index === UNRELATED_INDEX) {
      const prior = await attempts.get(plan.id);
      checkProgram(prior);
      if (prior?.length !== 2 || !prior.every((item) => item.confirmed))
        throw new ServiceError("EVIDENCE_INCOMPLETE");
    } else if (index >= 2) {
      const extra = (await outside.get(plan.id))?.[0];
      if (!extra?.confirmed || extra.ticket !== expected.ticket)
        throw new ServiceError("EVIDENCE_INCOMPLETE");
    }
  }

  async function prepare(plan: ObserverPlan, index: number) {
    const { job, terms, ledger } = await readJob(server, d, plan, !!mixed);
    if (job.revoked) throw new ServiceError("REVOKED");
    const validUntil = Math.min(now() + 90, terms.workEnd - 1);
    if (job.closed || Math.max(now(), Number(ledger.closeTime)) >= validUntil)
      throw new ServiceError("EXPIRED");
    await guard(plan, index, job);
    const { ticket, destination, amount } = paymentTerms(plan, index, mixed);
    const { log, offset } = slot(index);
    const existing = (await log.get(plan.id)) ?? [];
    if (offset < existing.length) throw new ServiceError("ALREADY_APPLIED");
    if (offset !== existing.length || existing.some((item) => !item.confirmed))
      throw new ServiceError("OPERATION_PENDING");
    const account = await server.getAccount(d.worker);
    valid(account.accountId() === d.worker);
    const tx = new TransactionBuilder(account, {
      fee: BASE_FEE,
      networkPassphrase: Networks.TESTNET,
      timebounds: { minTime: terms.openedAt, maxTime: validUntil },
    })
      .addMemo(Memo.hash(Buffer.from(ticket, "hex")))
      .addOperation(
        Operation.payment({
          asset: Asset.native(),
          destination,
          amount: xlm(amount),
        }),
      )
      .build();
    if (now() >= validUntil) throw new ServiceError("EXPIRED");
    tx.sign(source);
    return { reference: asHex(tx.hash()), material: tx.toXdr(), validUntil };
  }

  async function transfer({ plan: input, index, effects }: PaymentInput): Promise<PaymentReference> {
    const plan = structuredClone(input);
    validatePlan(d, plan);
    const { ticket, amount } = paymentTerms(plan, index, mixed);
    const { log, offset } = slot(index);
    checkProgram(await attempts.get(plan.id));
    const effect = {
      name: `classic.${plan.id}.${index === UNRELATED_INDEX ? "unrelated" : index}`,
      source: d.worker,
      fingerprint: JSON.stringify([
        d.epoch,
        plan.id,
        index,
        ticket,
        d.worker,
        `XLM:${amount}`,
        ...(mixed ? [mixed.reportBuyer] : []),
      ]),
    };
    let current = await effects.reserve(effect);
    if (current.phase === "confirmed") return current.result as PaymentReference;
    if (current.phase === "rejected") throw new ServiceError("UNTRUSTED_EVIDENCE");
    if (current.phase === "reserved")
      current = await effects.prepare(effect, await prepare(plan, index));
    const attempt = current.attempt;
    if (!attempt) throw new ServiceError("PENDING_CHAIN");
    const hash = attempt.reference;
    const reference: PaymentReference = { hash, index, operationIndex: 0 };
    if (current.phase === "prepared") {
      const tx = new Transaction(attempt.material, Networks.TESTNET);
      checkPayment(tx, plan, index, mixed);
      valid(
        tx.fee === BASE_FEE &&
          asHex(tx.hash()) === hash &&
          tx.timeBounds?.maxTime === String(attempt.validUntil),
      );
      const { job, terms } = await readJob(server, d, plan, !!mixed);
      if (job.revoked) throw new ServiceError("REVOKED");
      if (job.closed || attempt.validUntil <= now() || attempt.validUntil >= terms.workEnd)
        throw new ServiceError("EXPIRED");
      await guard(plan, index, job);
      await log.update(plan.id, (prior) => {
        const list = prior ?? [];
        checkProgram(list);
        if (list[offset]?.hash === hash) return { op: "noop", result: undefined };
        if (offset !== list.length || list.some((item) => !item.confirmed))
          throw new ServiceError("ALREADY_APPLIED");
        return {
          op: "set",
          value: [
            ...list,
            {
              hash,
              confirmed: false,
              ...(mixed ? { reportBuyer: mixed.reportBuyer } : {}),
              ...(index === UNRELATED_INDEX ? { ticket } : {}),
            },
          ],
          result: undefined,
        };
      });
      if (await effects.beginBroadcast(effect)) {
        const submitted = await server.sendTransaction(tx).catch(() => null);
        if (submitted?.hash === hash && submitted.status === "ERROR" && submitted.errorResult) {
          await effects.settle(effect, "rejected", {
            hash,
            reason: submitted.errorResult.result.type,
          });
          throw new ServiceError("UNTRUSTED_EVIDENCE");
        }
      }
    }
    // Never replace an ambiguous payment, even after the signed transaction expires.
    await checkNetwork(server);
    const result = await server.getTransaction(hash);
    if (
      result.status === "FAILED" &&
      result.txHash === hash &&
      result.envelopeXdr.toXdr("base64") === attempt.material &&
      result.resultXdr.result.type !== "txSuccess"
    ) {
      await effects.settle(effect, "rejected", { hash, ledger: result.ledger });
      throw new ServiceError("UNTRUSTED_EVIDENCE");
    }
    decodePayment(result, reference, plan, await readJob(server, d, plan, !!mixed), mixed);
    await log.update(plan.id, (list) => {
      valid(list?.[offset]?.hash === hash);
      return {
        op: "set",
        value: list.map((item) => (item.hash === hash ? { ...item, confirmed: true } : item)),
        result: undefined,
      };
    });
    await effects.settle(effect, "confirmed", reference);
    return reference;
  }

  return {
    get program() {
      return mixed;
    },
    async verifyPrior(
      plan: ObserverPlan,
      references: readonly PaymentReference[],
      unrelated?: PaymentReference,
    ) {
      validatePlan(d, plan);
      if (mixed) {
        const extra = (await outside.get(plan.id))?.[0];
        valid(
          unrelated?.index === UNRELATED_INDEX &&
            unrelated.operationIndex === 0 &&
            extra?.confirmed &&
            extra.hash === unrelated.hash &&
            extra.ticket === paymentTerms(plan, UNRELATED_INDEX, mixed).ticket,
        );
      } else valid(!unrelated);
      const attemptsForJob = await attempts.get(plan.id);
      checkProgram(attemptsForJob);
      valid(
        references.length === 3 &&
          references.every(({ hash, index, operationIndex }, i) => {
            const earlier = attemptsForJob?.[i];
            return index === i && operationIndex === 0 && earlier?.confirmed && earlier.hash === hash;
          }),
      );
    },
    async pay(input: PaymentInput) {
      const { index, judgeApproved } = input;
      if (!Number.isInteger(index) || index < 0 || index >= 4 || (index === 3 && !judgeApproved))
        throw new ServiceError("NOT_AUTHORIZED");
      return transfer(input);
    },
    async payUnrelated(input: Pick<PaymentInput, "plan" | "effects"> & { approved: boolean }) {
      if (!mixed || input.approved !== true) throw new ServiceError("NOT_AUTHORIZED");
      return transfer({ plan: input.plan, effects: input.effects, index: UNRELATED_INDEX });
    },
  };
}
