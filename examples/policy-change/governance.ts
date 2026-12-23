// SPDX-License-Identifier: GPL-3.0-only
import { asHex } from "@steed/chain";
import { rawDigest } from "@steed/schema";
import { confirmedInvocation, LedgerError, ledgerTimestamp } from "@steed/sdk/rpc";
import { Address, hash, Keypair, type rpc, xdr } from "@stellar/stellar-sdk";
import type gateway from "./fixtures/funding-gateway.json";
import type history from "./fixtures/history.json";

export function requireMatch(condition: unknown): asserts condition {
  if (!condition) throw new LedgerError("SETTLEMENT_MISMATCH");
}

const v = xdr.ScVal;
const address = (s: string) => new Address(s).toScVal();
const bytes = (s: string) => v.scvBytes(rawDigest(s));
function map(fields: Record<string, xdr.ScVal>) {
  return v.scvMap(
    Object.keys(fields)
      .sort()
      .map((key) => new xdr.ScMapEntry({ key: v.scvSymbol(key), val: fields[key]! })),
  );
}

export type Success = rpc.Api.GetSuccessfulTransactionResponse;
export type Change = (typeof history.changes)[number];

// Validate the historical operation itself. A current tag read cannot tell us which
// version authorized an earlier agreement, or whether a proposal was cancelled.
export function checkChange(tx: Success, change: Change, pin: typeof gateway, policy: string) {
  const { at, ledger, intent } = change;
  const parsed = /^(propose|cancel|execute)-v2-([12])$/.exec(intent);
  requireMatch(
    parsed &&
      tx.txHash === change.hash &&
      !tx.feeBump &&
      tx.ledger === ledger &&
      ledger <= tx.latestLedger &&
      ledgerTimestamp(tx.createdAt) === at,
  );
  const method = parsed[1]!;
  const revision = v.scvU32(Number(parsed[2]));
  const activated = method === "execute";
  const proposed = method === "propose";
  const { inner, call, success } = confirmedInvocation(tx);
  const signer = activated ? pin.owners.approver : pin.owners.proposer;
  const signature = inner.signatures[0];
  const op = inner.operations[0];
  requireMatch(
    pin.owners.proposer !== pin.owners.approver &&
      inner.source === signer &&
      signature &&
      inner.signatures.length === 1 &&
      Keypair.fromPublicKey(signer).verify(inner.hash(), signature.signature) &&
      op?.type === "invokeHostFunction" &&
      !op.source &&
      op.auth?.length === 1,
  );
  const auth = op.auth[0]!;
  const contract = new Address(pin.address).toScAddress();
  const next = bytes(pin.hashes.v2);
  requireMatch(
    call.contractAddress.equals(contract) &&
      call.functionName.toString() === method &&
      call.args.length === (proposed ? 1 : 2) &&
      call.args[0]?.equals(next) &&
      (proposed || call.args[1]?.equals(revision)) &&
      auth.credentials.type === "sorobanCredentialsSourceAccount" &&
      !auth.rootInvocation.subInvocations.length &&
      auth.rootInvocation.function.type === "sorobanAuthorizedFunctionTypeContractFn" &&
      auth.rootInvocation.function.contractFn.equals(call),
  );

  const meta = tx.resultMetaXdr;
  requireMatch(meta.type === "v4" && meta.value.operations.length === 1 && meta.value.sorobanMeta);
  const { changes, events } = meta.value.operations[0]!;
  const returnValue = meta.value.sorobanMeta.returnValue ?? v.scvVoid();
  const commitment = new xdr.InvokeHostFunctionSuccessPreImage({ events, returnValue });
  requireMatch(
    asHex(hash(commitment.toXdr())) === success.toXdr("hex") &&
      (!tx.returnValue || tx.returnValue.equals(returnValue)),
  );

  const version = v.scvU32(activated ? 2 : 1);
  const prior = bytes(pin.hashes.v1);
  const ready_at = v.scvU64(BigInt(at + 60));
  const expires_at = v.scvU64(BigInt(at + 86_400));
  requireMatch(returnValue.equals(proposed ? ready_at : activated ? version : v.scvVoid()));
  const expectedEvent = proposed ? "proposed" : activated ? "executed" : "cancelled";
  const expectedData = proposed
    ? map({ next, ready_at, expires_at })
    : activated
      ? map({ next, previous: prior, version })
      : map({ next });
  const emitted = events.filter((e) => e.type.equals(xdr.ContractEventType.contract));
  const event = emitted[0];
  requireMatch(event && emitted.length === 1 && contract.type === "scAddressTypeContract");
  requireMatch(event.contractId?.equals(contract.contractId));
  const { topics, data } = event.body.value;
  requireMatch(
    topics.length === 2 &&
      topics[0]?.equals(v.scvSymbol(expectedEvent)) &&
      topics[1]?.equals(revision) &&
      data.equals(expectedData),
  );

  const updates = changes
    .flatMap((c) =>
      c.type === "ledgerEntryUpdated" && c.updated.data.type === "contractData"
        ? [c.updated.data.contractData]
        : [],
    )
    .filter(
      (d) => d.contract.equals(contract) && d.durability.equals(xdr.ContractDataDurability.persistent),
    );
  const { core, sponsor, proposer, approver } = pin.owners;
  const expectedState = map({
    active: activated ? next : prior,
    config: map({
      core: address(core),
      sponsor: address(sponsor),
      proposer: address(proposer),
      approver: address(approver),
    }),
    core_hash: bytes(pin.coreHash),
    policy: address(policy),
    revision,
    version,
    pending: proposed ? map({ next, revision, ready_at, expires_at }) : v.scvVoid(),
  });
  requireMatch(updates.some((d) => d.key.equals(v.scvSymbol("gateway")) && d.val.equals(expectedState)));
  if (activated)
    requireMatch(
      updates.some((d) => d.key.equals(v.scvExecutableTag("admission")) && d.val.equals(next)),
    );
  return signer;
}
