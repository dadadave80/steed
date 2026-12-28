// SPDX-License-Identifier: GPL-3.0-only
import { asHex, paymentTicket } from "@steed/chain";
import { type Deployment, type Receipt, rawDigest, statement, TERMS } from "@steed/schema";
import {
  confirmedInvocation,
  LedgerError,
  type LedgerReader,
  planFor,
  testnetRpc,
} from "@steed/sdk/rpc";
import { Address, Keypair, rpc, StrKey, scValToNative } from "@stellar/stellar-sdk";
import type { SavedTransfer, SavedTransfers } from "../../../apps/web/lib/sample-transfers";
import { verifyOperation } from "../../../packages/testnet/src/confirmation";

function match(value: unknown): asserts value {
  if (!value) throw new LedgerError("SETTLEMENT_MISMATCH");
}

// A close can record more principal than the preceding claim. Match the prefix at each
// revision by ledger, not by the number of fees earned or the number of proofs filed.
export function checkReferences(rows: Receipt[], { funding, seal, principal }: SavedTransfers) {
  const first = rows[0]!;
  match(BigInt(funding.stroops) === BigInt(first.fees.funded) + BigInt(first.principal?.funded ?? 0));
  const seen = new Set([funding.hash]);
  let last = funding.ledger;
  match(Boolean(seal) === (first.agreement.source === "simulator" && first.action === "claim"));
  if (seal) {
    match(seal.stroops === "0" && seal.ledger > last && !seen.has(seal.hash) && !principal.length);
    seen.add(seal.hash);
    last = seal.ledger;
  }
  let paid = 0n;
  let next = 0;
  for (const row of rows) {
    const tx = row.confirmed;
    match(tx && row.agreement.id === first.agreement.id);
    while (next < principal.length && principal[next]!.ledger < tx.ledger) {
      const transfer = principal[next++]!;
      match(
        !seen.has(transfer.hash) &&
          transfer.ledger > last &&
          BigInt(transfer.stroops) === TERMS.beneficiary,
      );
      paid += TERMS.beneficiary;
      seen.add(transfer.hash);
      last = transfer.ledger;
    }
    match(!seen.has(tx.hash) && tx.ledger > last && paid === BigInt(row.principal?.paid ?? 0));
    seen.add(tx.hash);
    last = tx.ledger;
  }
  match(next === principal.length);
}

/** Null only when the RPC's history now starts after this ledger. */
async function confirmed(reader: LedgerReader, ref: SavedTransfer) {
  let tx: rpc.Api.GetTransactionResponse;
  try {
    tx = await reader.getTransaction(ref.hash);
  } catch {
    throw new LedgerError("RPC_UNAVAILABLE");
  }
  if (tx.status === rpc.Api.GetTransactionStatus.NOT_FOUND) {
    if (tx.oldestLedger > ref.ledger) return null;
    throw new LedgerError("HISTORY_UNAVAILABLE");
  }
  match(
    tx.status === rpc.Api.GetTransactionStatus.SUCCESS &&
      tx.txHash === ref.hash &&
      tx.ledger === ref.ledger,
  );
  return tx;
}

// Three archives used this funding gateway. Match its Wasm in the signed footprint and
// use the historical admission tag from that transaction. Today's tag can have rotated.
// verifyOperation verifies the sponsor signature, nested core call and SAC transfer.
function fundingRoute(tx: rpc.Api.GetSuccessfulTransactionResponse) {
  const { call } = confirmedInvocation(tx);
  if (call.args.length === 1) return;
  const tag = call.args[1];
  match(tag?.type === "scvBytes" && tag.bytes.value.length === 32);
  return {
    address: Address.fromScAddress(call.contractAddress).toString(),
    wasmHash: "0536212a8b10185f5cc374429c28c95e9be2469cdca7351f77968630a64bd331",
    policyHash: asHex(tag.bytes.value),
  };
}

// Both signatures must bind the same flight evidence used in the first claim. The
// seal invocation itself is then checked against this action by verifyOperation.
function handoff(tx: rpc.Api.GetSuccessfulTransactionResponse, pin: Deployment, first: Receipt) {
  const { agreement, evidence } = first;
  match(evidence?.source === "simulator" && evidence.count === 1);
  const { call } = confirmedInvocation(tx);
  const signature = (domain: "flight" | "dock", index: number, hex: string) => {
    const arg = call.args[index];
    match(arg?.type === "scvBytes" && arg.bytes.value.length === 64);
    const key = Keypair.fromPublicKey(StrKey.encodeEd25519PublicKey(rawDigest(hex)));
    match(key.verify(rawDigest(statement(domain, agreement, evidence)), arg.bytes.value));
    return asHex(arg.bytes.value);
  };
  return {
    method: "seal" as const,
    id: agreement.id,
    root: evidence.root,
    at: evidence.observedAt,
    sensor: signature("flight", 3, pin.sensor),
    dock: signature("dock", 4, pin.dock),
  };
}

// Reuse the same event, ledger-entry and native balance checks used after submission.
// The only inputs here are a read-only RPC client and public references. Recipient and
// salt are read from the committed invocation in memory and never saved or displayed.
// The job's final state is always checked. Returns the references too old to look up.
export async function verifyTransfers(
  reader: LedgerReader,
  pin: Deployment,
  rows: Receipt[],
  { funding, seal, principal }: SavedTransfers,
) {
  const head = rows.at(-1)!;
  const { id, source, termsHash } = head.agreement;
  const client = testnetRpc(reader, pin);
  const job = await client.readJob(id, head.confirmed!.ledger);
  const plan = planFor(pin, id, job);
  match(
    job.closed &&
      job.revision === head.revision &&
      asHex(job.terms) === termsHash &&
      plan.source === source,
  );
  match(!job.revoked && plan.owner === plan.sponsor && job.count === (seal ? 1 : principal.length));
  const dropped: SavedTransfer[] = [];
  const funded = await confirmed(reader, funding);
  if (funded)
    await verifyOperation(funded, pin, id, { method: "fund", plan }, client, fundingRoute(funded));
  else dropped.push(funding);
  if (seal) {
    const tx = await confirmed(reader, seal);
    if (tx) await verifyOperation(tx, pin, id, handoff(tx, pin, rows[0]!), client);
    else dropped.push(seal);
  }
  for (const [index, ref] of principal.entries()) {
    const tx = await confirmed(reader, ref);
    if (!tx) {
      dropped.push(ref);
      continue;
    }
    const { call } = confirmedInvocation(tx);
    const [, , recipient, opening] = call.args;
    match(
      recipient?.type === "scvAddress" &&
        opening?.type === "scvBytes" &&
        opening.bytes.value.length === 32,
    );
    const to = scValToNative(recipient);
    const salt = asHex(opening.bytes.value);
    match(typeof to === "string" && paymentTicket(id, index, to, salt) === plan.tickets[index]);
    await verifyOperation(tx, pin, id, { method: "pay_once", id, index, to, salt }, client);
  }
  return dropped;
}
