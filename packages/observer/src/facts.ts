import { asHex } from "@steed/chain";
import { ServiceError } from "@steed/db";
import { ledgerTimestamp } from "@steed/sdk/rpc";
import { Keypair, Networks, type rpc, Transaction } from "@stellar/stellar-sdk";
import { type MixedProgram, paymentTerms, UNRELATED_INDEX } from "./mixed.ts";
import { type ObserverPlan, type ReadRpc, type readJob, valid } from "./plan.ts";

export interface PaymentReference {
  hash: string;
  operationIndex: 0;
  index: number;
}
export interface PaymentFact extends PaymentReference {
  ledger: number;
  position: number;
  closedAt: number;
  ticket: string;
}
export type Funded = Awaited<ReturnType<typeof readJob>>;

export function checkPayment(tx: Transaction, plan: ObserverPlan, index: number, mixed?: MixedProgram) {
  const { ticket, amount, destination } = paymentTerms(plan, index, mixed);
  const worker = plan.funding.plan.worker;
  const envelope = tx.toEnvelope();
  valid(
    envelope.type === "envelopeTypeTx" &&
      ticket &&
      tx.networkPassphrase === Networks.TESTNET &&
      tx.source === worker &&
      tx.operations.length === 1 &&
      tx.memo.type === "hash" &&
      tx.memo.value instanceof Uint8Array &&
      asHex(tx.memo.value) === ticket,
  );
  const op = tx.operations[0];
  const raw = envelope.value.tx.operations[0]?.body;
  valid(
    op?.type === "payment" &&
      op.destination === destination &&
      (op.source ?? tx.source) === worker &&
      op.asset.isNative() &&
      raw?.type === "payment" &&
      raw.paymentOp.asset.type === "assetTypeNative" &&
      raw.paymentOp.amount === amount,
  );
  const sig = tx.signatures[0];
  valid(
    tx.signatures.length === 1 && sig && Keypair.fromPublicKey(worker).verify(tx.hash(), sig.signature),
  );
  return ticket;
}

function timestamp(value: unknown) {
  try {
    return ledgerTimestamp(value);
  } catch {
    throw new ServiceError("UNTRUSTED_EVIDENCE");
  }
}

export function decodePayment(
  result: rpc.Api.GetTransactionResponse,
  reference: PaymentReference,
  plan: ObserverPlan,
  funded: Funded,
  mixed?: MixedProgram,
): PaymentFact {
  const { terms, job, ledger } = funded;
  const { index, hash, operationIndex } = reference;
  valid(
    operationIndex === 0 &&
      Number.isInteger(index) &&
      index >= 0 &&
      (index < UNRELATED_INDEX || (index === UNRELATED_INDEX && !!mixed)) &&
      /^[a-f0-9]{64}$/.test(hash),
  );
  if (result.status === "NOT_FOUND")
    throw new ServiceError(
      String(result.oldestLedgerCloseTime) !== "0" &&
        timestamp(result.oldestLedgerCloseTime) > terms.openedAt
        ? "HISTORY_UNAVAILABLE"
        : "PENDING_CHAIN",
    );
  valid(
    result.status === "SUCCESS" &&
      result.txHash === hash &&
      !result.feeBump &&
      result.envelopeXdr.type === "envelopeTypeTx" &&
      result.resultXdr.result.type === "txSuccess" &&
      result.resultXdr.result.results.length === 1,
  );
  const operation = result.resultXdr.result.results[0];
  valid(
    operation?.type === "opInner" &&
      operation.tr.type === "payment" &&
      operation.tr.paymentResult.type === "paymentSuccess",
  );
  const createdAt = timestamp(result.createdAt);
  valid(
    Number.isSafeInteger(result.ledger) &&
      result.ledger > 0 &&
      result.ledger <= ledger.sequence &&
      Number.isSafeInteger(result.applicationOrder) &&
      result.applicationOrder >= 0 &&
      createdAt >= terms.openedAt &&
      createdAt < terms.workEnd &&
      createdAt <= timestamp(ledger.closeTime),
  );
  if (job.revoked && createdAt >= Number(job.revoked_at)) throw new ServiceError("REVOKED");
  const tx = new Transaction(result.envelopeXdr, Networks.TESTNET);
  valid(asHex(tx.hash()) === hash);
  if (tx.timeBounds) {
    const closedAt = BigInt(createdAt);
    const maximum = BigInt(tx.timeBounds.maxTime);
    valid(BigInt(tx.timeBounds.minTime) <= closedAt && (maximum === 0n || closedAt <= maximum));
  }
  const ticket = checkPayment(tx, plan, index, mixed);
  return {
    index,
    hash,
    operationIndex,
    ledger: result.ledger,
    position: result.applicationOrder,
    closedAt: createdAt,
    ticket,
  };
}

export async function paymentFact(
  server: ReadRpc,
  reference: PaymentReference,
  plan: ObserverPlan,
  funded: Funded,
  mixed?: MixedProgram,
) {
  valid(/^[a-f0-9]{64}$/.test(reference.hash));
  return decodePayment(await server.getTransaction(reference.hash), reference, plan, funded, mixed);
}

export function canonical(facts: PaymentFact[]) {
  const sorted = [...facts].sort((a, b) => a.ledger - b.ledger || a.position - b.position);
  valid(
    new Set(sorted.map((f) => f.hash)).size === sorted.length &&
      new Set(sorted.map((f) => f.ticket)).size === sorted.length &&
      new Set(sorted.map((f) => `${f.ledger}/${f.position}`)).size === sorted.length &&
      sorted.every((fact, index) => index === 0 || fact.closedAt >= sorted[index - 1]!.closedAt),
  );
  return sorted;
}
