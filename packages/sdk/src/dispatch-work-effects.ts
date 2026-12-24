// SPDX-License-Identifier: Apache-2.0
import { asField, asHex, type ChainJob, type ChainRow, coreABI } from "@steed/chain";
import {
  type Deployment,
  entitlement,
  feeCap,
  field,
  rawDigest,
  statement,
  TERMS,
  TESTNET,
} from "@steed/schema";
import { type rpc, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import type { WorkAction } from "./dispatch-work";
import { invocationEffects, transferEffect, verifySettled } from "./effects";
import { requireMatch } from "./pins";
import { address, bytes, decode, jobKey, persistent, symbol, typeDef } from "./storage";

export function checkResult(
  action: WorkAction,
  before: ChainJob,
  context: string | null,
  value: xdr.ScVal,
  ledgerTime: number,
  expiresAt: number,
) {
  if (action.method === "pay_once") {
    requireMatch(value.type === "scvBytes" && value.bytes.value.length === 32);
    const root = asField(value.bytes.value);
    requireMatch(field.safeParse(root).success && root !== "0" && root !== asField(before.root));
    return;
  }
  const row = decode<ChainRow>(value, "ResultRow");
  const outcome = Number(action.bundle.publicSignals[0]);
  const paid = entitlement("payments", outcome);
  requireMatch(
    context &&
      row.at >= BigInt(ledgerTime) &&
      row.at <= BigInt(expiresAt) &&
      value.equals(
        coreABI.nativeToScVal(
          {
            at: row.at,
            revision: before.revision + 1,
            context: rawDigest(context),
            count: before.count,
            root: before.root,
            paid,
            delta: paid - before.paid,
            outcome,
            closed: paid === feeCap("payments"),
            principal: BigInt(before.count) * TERMS.beneficiary,
            principal_back: 0n,
            refunded: 0n,
          },
          typeDef("ResultRow"),
        ),
      ),
  );
}

/** Verify committed metadata for this exact envelope. A later head could
 * already contain another ticket, claim or revocation. */
export function checkWorkEffects(
  result: rpc.Api.GetSuccessfulTransactionResponse,
  signedXdr: string,
  pin: Deployment,
  action: WorkAction,
  before: ChainJob,
  simulated: string,
) {
  requireMatch(
    !result.feeBump && TransactionBuilder.fromXdr(result.envelopeXdr, TESTNET).toXdr() === signedXdr,
  );
  const effects = invocationEffects(result, pin, action);
  const { returnValue, closedAt } = effects;
  if (action.method === "claim") {
    const row = decode<ChainRow>(returnValue, "ResultRow");
    const { job } = verifySettled(effects, pin, action, row);
    const expected = { ...before, paid: row.paid, revision: row.revision, closed: row.closed };
    requireMatch(
      coreABI.nativeToScVal(expected, typeDef("Job")).equals(coreABI.nativeToScVal(job, typeDef("Job"))),
    );
    return;
  }
  requireMatch(
    returnValue.type === "scvBytes" &&
      returnValue.toXdr("hex") === simulated &&
      BigInt(closedAt) >= before.observed &&
      BigInt(closedAt) < before.work_end,
  );
  const count = before.count + 1;
  const next: ChainJob = {
    ...before,
    count,
    mask: before.mask | (1 << action.index),
    root: returnValue.bytes.value,
    observed: BigInt(closedAt),
    attestation: rawDigest(
      statement(
        "book",
        { id: action.id, termsHash: asHex(before.terms) },
        { count, root: asField(returnValue.bytes.value), observedAt: closedAt },
      ),
    ),
  };
  const core = address(pin.core);
  requireMatch(core.type === "scAddressTypeContract");
  const slot = jobKey(action.id);
  const changes = effects.changes.filter((change) => {
    if (change.type === "ledgerEntryRemoved") return false;
    const data = change.value.data;
    return (
      data.type === "contractData" &&
      data.contractData.contract.equals(core) &&
      data.contractData.durability.equals(persistent) &&
      data.contractData.key.equals(slot)
    );
  });
  requireMatch(changes.length === 2);
  for (const [index, job] of [before, next].entries()) {
    const change = changes[index]!;
    requireMatch(change.type === (index ? "ledgerEntryUpdated" : "ledgerEntryState"));
    const data = change.value.data;
    requireMatch(
      data.type === "contractData" &&
        data.contractData.val.equals(coreABI.nativeToScVal(job, typeDef("Job"))),
    );
  }
  const token = transferEffect(effects, pin, pin.core, action.to, TERMS.beneficiary);
  const records = effects.events.filter(
    (event) =>
      event.type.equals(xdr.ContractEventType.contract) && event.contractId?.equals(core.contractId),
  );
  requireMatch(records.length === 1 && effects.events.indexOf(records[0]!) < token);
  const { topics, data } = records[0]!.body.value;
  requireMatch(
    topics.length === 2 &&
      topics[0]?.equals(symbol("recorded")) &&
      topics[1]?.equals(bytes(action.id)) &&
      data.equals(
        xdr.ScVal.scvMap([
          new xdr.ScMapEntry({ key: symbol("count"), val: xdr.ScVal.scvU32(count) }),
          new xdr.ScMapEntry({ key: symbol("root"), val: returnValue }),
        ]),
      ),
  );
}
