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
type Intent = { hash: string; confirmed: boolean };
type PaymentInput = {
  plan: ObserverPlan;
  index: number;
  effects: EffectJournal;
  judgeApproved?: boolean;
};

/** Each operation is built from one funded ticket. No general signing or raw XDR submission API. */
export function createClassicPayer(options: {
  deployment: Deployment;
  source: Keypair;
  server: PayRpc;
  store: ObserverStore;
}) {
  const { source, server, store } = options;
  const d = deployment(options.deployment, store);
  if (!source.canSign() || source.publicKey() !== d.worker) throw new ServiceError("NOT_AUTHORIZED");
  const attempts = store.cas<Intent[]>("observer.payments.v1");

  async function prepare(plan: ObserverPlan, index: number) {
    const { job, terms, ledger } = await readJob(server, d, plan);
    if (job.revoked) throw new ServiceError("REVOKED");
    const validUntil = Math.min(now() + 90, terms.workEnd - 1);
    if (job.closed || Math.max(now(), Number(ledger.closeTime)) >= validUntil)
      throw new ServiceError("EXPIRED");
    if (index === 3 && (job.count !== 3 || job.revision !== 1 || job.paid !== 3n * TERMS.commission))
      throw new ServiceError("EVIDENCE_INCOMPLETE");
    if (index < 3 && job.revision !== 0) throw new ServiceError("ALREADY_APPLIED");
    const existing = (await attempts.get(plan.id)) ?? [];
    if (index < existing.length) throw new ServiceError("ALREADY_APPLIED");
    if (index !== existing.length || existing.some((item) => !item.confirmed))
      throw new ServiceError("OPERATION_PENDING");
    const account = await server.getAccount(d.worker);
    valid(account.accountId() === d.worker);
    const tx = new TransactionBuilder(account, {
      fee: BASE_FEE,
      networkPassphrase: Networks.TESTNET,
      timebounds: { minTime: terms.openedAt, maxTime: validUntil },
    })
      .addMemo(Memo.hash(Buffer.from(plan.funding.plan.tickets[index]!, "hex")))
      .addOperation(
        Operation.payment({
          asset: Asset.native(),
          destination: plan.recipients[index]!,
          amount: xlm(TERMS.beneficiary),
        }),
      )
      .build();
    if (now() >= validUntil) throw new ServiceError("EXPIRED");
    tx.sign(source);
    return { reference: asHex(tx.hash()), material: tx.toXdr(), validUntil };
  }

  return {
    async verifyPrior(plan: ObserverPlan, references: readonly PaymentReference[]) {
      validatePlan(d, plan);
      const attemptsForJob = await attempts.get(plan.id);
      valid(
        references.length === 3 &&
          references.every(({ hash, index, operationIndex }, i) => {
            const earlier = attemptsForJob?.[i];
            return index === i && operationIndex === 0 && earlier?.confirmed && earlier.hash === hash;
          }),
      );
    },
    async pay({ plan: input, index, effects, judgeApproved }: PaymentInput): Promise<PaymentReference> {
      const plan = structuredClone(input);
      const funded = validatePlan(d, plan);
      if (!Number.isInteger(index) || index < 0 || index >= 4 || (index === 3 && !judgeApproved))
        throw new ServiceError("NOT_AUTHORIZED");
      const effect = {
        name: `classic.${plan.id}.${index}`,
        source: d.worker,
        fingerprint: JSON.stringify([
          d.epoch,
          plan.id,
          index,
          funded.tickets[index],
          d.worker,
          NATIVE_PAYMENT,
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
        checkPayment(tx, plan, index);
        valid(
          tx.fee === BASE_FEE &&
            asHex(tx.hash()) === hash &&
            tx.timeBounds?.maxTime === String(attempt.validUntil),
        );
        const { job, terms } = await readJob(server, d, plan);
        if (job.revoked) throw new ServiceError("REVOKED");
        if (job.closed || attempt.validUntil <= now() || attempt.validUntil >= terms.workEnd)
          throw new ServiceError("EXPIRED");
        await attempts.update(plan.id, (prior) => {
          const list = prior ?? [];
          if (list[index]?.hash === hash) return { op: "noop", result: undefined };
          if (index !== list.length || list.some((item) => !item.confirmed))
            throw new ServiceError("ALREADY_APPLIED");
          return { op: "set", value: [...list, { hash, confirmed: false }], result: undefined };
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
      decodePayment(result, reference, plan, await readJob(server, d, plan));
      await attempts.update(plan.id, (list) => {
        valid(list?.[index]?.hash === hash);
        return {
          op: "set",
          value: list.map((item) => (item.hash === hash ? { ...item, confirmed: true } : item)),
          result: undefined,
        };
      });
      await effects.settle(effect, "confirmed", reference);
      return reference;
    },
  };
}
const NATIVE_PAYMENT = `XLM:${TERMS.beneficiary}`;
