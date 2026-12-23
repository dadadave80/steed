// SPDX-License-Identifier: GPL-3.0-only
import { digest } from "@steed/engine";
import { Address, Keypair, type rpc, xdr } from "@stellar/stellar-sdk";
import { check } from "../errors";
import { accountKey, codeKey, instanceKey, type ReadRpc, requireNetwork } from "../health";
import { type Artifact, addressFor, asAddress, asHash, type Gateway, kinds } from "./artifacts";

const hex = (raw: Uint8Array) => Buffer.from(raw).toString("hex");
const val = xdr.ScVal;
const keyData = (id: string, key: xdr.ScVal) =>
  xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: Address.fromString(id).toScAddress(),
      key,
      durability: xdr.ContractDataDurability.persistent,
    }),
  );
export function stateKeys(spec: Gateway) {
  const policy = addressFor(spec.address, Buffer.alloc(32));
  return {
    policy,
    gatewayKey: instanceKey(spec.address),
    policyKey: instanceKey(policy),
    tagKey: keyData(spec.address, val.scvExecutableTag("admission")),
    stateKey: keyData(spec.address, val.scvSymbol("gateway")),
  };
}
function fields(input: xdr.ScVal | undefined, expected: string[]) {
  check(input?.type === "scvMap" && input.map && input.map.length === expected.length, "MISMATCH");
  const obj = new Map<string, xdr.ScVal>();
  for (const { key, val } of input.map) {
    check(key.type === "scvSymbol", "MISMATCH");
    const k = key.sym.toString();
    check(expected.includes(k) && !obj.has(k), "MISMATCH");
    obj.set(k, val);
  }
  return (key: string) => {
    const result = obj.get(key);
    check(result, "MISMATCH");
    return result;
  };
}
function u32(v: xdr.ScVal) {
  check(v.type === "scvU32", "MISMATCH");
  return v.u32;
}
function time(v: xdr.ScVal) {
  check(v.type === "scvU64" && v.u64 > 0n && v.u64 <= BigInt(Number.MAX_SAFE_INTEGER), "MISMATCH");
  return Number(v.u64);
}
function directCode(exec: xdr.ContractExecutable, hash: string) {
  check(exec.type === "contractExecutableWasm" && hex(exec.wasmHash.toBytes()) === hash, "MISMATCH");
}
function approvedBuild(v: xdr.ScVal, spec: Gateway) {
  if (v.equals(asHash(spec.hashes.v1))) return "v1";
  check(v.equals(asHash(spec.hashes.v2)), "MISMATCH");
  return "v2";
}

/** All contract instances, Wasm, role accounts, state and the executable reference share a ledger read. */
export async function gatewaySnapshot(
  server: ReadRpc,
  spec: Gateway,
  coreHash: string,
  checkpoint: number,
) {
  const { policy, gatewayKey, policyKey, tagKey, stateKey } = stateKeys(spec);
  const { core, sponsor, proposer, approver } = spec.owners;
  const roles = { sponsor, proposer, approver };
  const requested = [
    ...Object.values(roles).map(accountKey),
    ...kinds.map((k) => codeKey(spec.hashes[k])),
    instanceKey(core),
    codeKey(coreHash),
    gatewayKey,
    policyKey,
    tagKey,
    stateKey,
  ];
  const lookup = new Set(requested.map((k) => k.toXdr("hex")));
  check(lookup.size === requested.length, "PIN");
  await requireNetwork(server);
  const { entries, latestLedger: ledger } = await server.getLedgerEntries(...requested);
  check(Number.isSafeInteger(ledger) && ledger >= checkpoint && ledger > 0, "ROLLBACK");
  let nearestExpiryLedger = Infinity;
  const indexed = new Map<string, rpc.Api.LedgerEntryResult>();
  for (const entry of entries) {
    const id = entry.key.toXdr("hex");
    check(lookup.has(id) && !indexed.has(id) && entry.key.type === entry.val.type, "MISMATCH");
    check(
      entry.lastModifiedLedgerSeq === undefined || entry.lastModifiedLedgerSeq <= ledger,
      "MISMATCH",
    );
    if (entry.key.type !== "account" && entry.liveUntilLedgerSeq !== undefined) {
      check(entry.liveUntilLedgerSeq >= ledger, "MISSING");
      nearestExpiryLedger = Math.min(nearestExpiryLedger, entry.liveUntilLedgerSeq);
    }
    indexed.set(id, entry);
  }
  const entry = (k: xdr.LedgerKey) => indexed.get(k.toXdr("hex"))?.val;
  const account = (id: string) => {
    const found = entry(accountKey(id));
    if (!found) return;
    check(
      found.type === "account" &&
        found.account.accountId.equals(Keypair.fromPublicKey(id).xdrAccountId()) &&
        found.account.signers.length === 0 &&
        found.account.thresholds.toBytes()[0] === 1 &&
        found.account.thresholds.toBytes().every((n) => n <= 1),
      "MISMATCH",
    );
    return found.account;
  };
  function present(h: string) {
    const found = entry(codeKey(h));
    if (!found) return false;
    check(
      found.type === "contractCode" &&
        hex(found.contractCode.hash.toBytes()) === h &&
        digest(found.contractCode.code) === h,
      "MISMATCH",
    );
    return true;
  }
  function data(k: xdr.LedgerKey) {
    const found = entry(k);
    if (!found) return;
    check(
      k.type === "contractData" &&
        found.type === "contractData" &&
        found.contractData.contract.equals(k.contractData.contract) &&
        found.contractData.key.equals(k.contractData.key) &&
        found.contractData.durability.equals(k.contractData.durability),
      "MISMATCH",
    );
    return found.contractData.val;
  }
  const payer = account(sponsor);
  check(payer && present(coreHash), "MISSING");
  const base = data(instanceKey(core));
  check(base?.type === "scvContractInstance", "MISSING");
  directCode(base.instance.executable, coreHash);
  const keys = { sponsor: payer, proposer: account(proposer), approver: account(approver) };
  check(!!keys.proposer === !!keys.approver, "MISSING");
  const uploaded = new Set<Artifact>(kinds.filter((k) => present(spec.hashes[k])));
  const gateway = data(gatewayKey),
    child = data(policyKey),
    tag = data(tagKey),
    state = data(stateKey);
  const common = {
    ledger,
    nearestExpiryLedger: Number.isFinite(nearestExpiryLedger) ? nearestExpiryLedger : null,
    keys,
    uploaded,
  };
  if (!gateway) {
    check(!state && !tag && !child, "MISSING");
    return { ...common, live: null };
  }
  check(
    gateway.type === "scvContractInstance" &&
      child?.type === "scvContractInstance" &&
      tag &&
      state &&
      keys.proposer,
    "MISSING",
  );
  directCode(gateway.instance.executable, spec.hashes.gateway);
  const exec = child.instance.executable;
  check(
    exec.type === "contractExecutableExternalRef" &&
      exec.externalRef.executableOwner.equals(Address.fromString(spec.address).toScAddress()) &&
      exec.externalRef.tag.toString() === "admission",
    "MISMATCH",
  );
  const active = approvedBuild(tag, spec);
  check(uploaded.has(active) && uploaded.has("gateway"), "MISSING");
  const get = fields(state, [
    "config",
    "policy",
    "core_hash",
    "active",
    "version",
    "revision",
    "pending",
  ]);
  const cfg = fields(get("config"), Object.keys(spec.owners));
  for (const [k, v] of Object.entries(spec.owners)) check(cfg(k).equals(asAddress(v)), "MISMATCH");
  check(
    get("policy").equals(asAddress(policy)) &&
      get("core_hash").equals(asHash(coreHash)) &&
      get("active").equals(tag),
    "MISMATCH",
  );
  const version = u32(get("version")),
    revision = u32(get("revision"));
  check(version > 0 && revision >= version - 1, "MISMATCH");
  const candidate = get("pending");
  function proposal() {
    if (candidate.type === "scvVoid") return null;
    const p = fields(candidate, ["next", "revision", "ready_at", "expires_at"]);
    const target = approvedBuild(p("next"), spec);
    const readyAt = time(p("ready_at")),
      expiresAt = time(p("expires_at"));
    check(
      target !== active &&
        revision > 0 &&
        u32(p("revision")) === revision &&
        expiresAt - readyAt === 86340,
      "MISMATCH",
    );
    return { target, next: spec.hashes[target], revision, readyAt, expiresAt };
  }
  const live = {
    address: spec.address,
    policy,
    active,
    tag: "admission",
    version,
    revision,
    pending: proposal(),
    wasmHash: spec.hashes.gateway,
    policyHash: spec.hashes[active],
    coreHash,
  };
  return { ...common, live };
}
export type Snapshot = Awaited<ReturnType<typeof gatewaySnapshot>>;
