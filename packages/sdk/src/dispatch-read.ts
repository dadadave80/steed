// SPDX-License-Identifier: Apache-2.0
import { asField, asHex, type JobSpec, type planValue } from "@steed/chain";
import { amount, type Deployment, digest, field, rawDigest, TERMS, TESTNET, XLM } from "@steed/schema";
import {
  Address,
  Contract,
  nativeToScVal,
  type rpc,
  StrKey,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import { DISPATCH_WASM_SHA256, dispatchABI } from "./dispatch-spec";
import { ledgerTimestamp } from "./effects";
import { LedgerError, requireMatch, testnetPin } from "./pins";
import { checkedSnapshot, dataKey, releaseKeys, symbol, vecKey } from "./storage";

export type DispatchPin = { address: string; owner: string; wasmHash: string };
export type DispatchSnapshot = DispatchPin & {
  core: string;
  asset: string;
  ledger: number;
  ledgerTime: number;
  generation: number;
  dispatcher: string;
  expiresAt: number;
  cap: string;
  committed: string;
  used: number;
  count: number;
  cancelled: boolean;
  active: boolean;
  balance: string;
  plans: JobSpec[];
};

const zero = "0".repeat(64);
const digestValue = (v: unknown) => digest.safeParse(v).success && v !== zero;
const address = (v: string) => StrKey.isValidEd25519PublicKey(v) || StrKey.isValidContract(v);
export function input(valid: unknown): asserts valid {
  requireMatch(valid, "INVALID_INPUT");
}
export function u32(n: number) {
  input(Number.isInteger(n) && n >= 0 && n <= 0xffff_ffff);
  return n;
}
export function positive(n: string) {
  input(amount.safeParse(n).success && n !== "0");
  return BigInt(n);
}
export function dispatchReserve(plan: JobSpec) {
  input(plan.source === "simulator" || plan.source === "contract");
  return (plan.source === "simulator" ? 100n : 44n) * XLM;
}

export function dispatchRelease(deployment: Deployment, supplied: DispatchPin) {
  const release = testnetPin(deployment);
  const { address: budget, owner, wasmHash } = supplied;
  requireMatch(
    release.coreHash === "9e700c8bbddbb124ce5aa2e46aa093732b7f7b906eeeee27c25b2f4cc042c0cd" &&
      release.verifierHash === "de49a218ab5639787458f194b9aad4d7cfe33293a9dec042d83d5f75b665d2ac" &&
      StrKey.isValidContract(budget) &&
      address(owner) &&
      wasmHash === DISPATCH_WASM_SHA256 &&
      new Set([
        budget,
        owner,
        release.core,
        release.asset,
        release.mission.verifier,
        release.payments.verifier,
      ]).size === 6,
    "ARTIFACT_MISMATCH",
  );
  return { release, pin: { address: budget, owner, wasmHash } };
}

export function checkPlans(
  release: Deployment,
  pin: DispatchPin,
  dispatcher: string,
  cap: bigint,
  plans: JobSpec[],
) {
  const permitted = (a: string) => address(a) && ![pin.address, release.asset, release.core].includes(a);
  input(permitted(dispatcher) && Array.isArray(plans) && plans.length > 0 && plans.length <= 4);
  input(new Set(plans.map((p) => p.nonce)).size === plans.length);
  let total = 0n;
  for (const p of plans) {
    const reserve = dispatchReserve(p);
    input(
      Object.keys(p).sort().join() ===
        "filingSeconds,nonce,operator,owner,policyRoot,source,sponsor,tickets,workSeconds,worker" &&
        p.owner === pin.address &&
        p.sponsor === pin.address &&
        permitted(p.operator) &&
        permitted(p.worker) &&
        p.operator !== p.worker &&
        digestValue(p.nonce) &&
        field.safeParse(p.policyRoot).success &&
        p.policyRoot !== "0" &&
        u32(p.workSeconds) >= 10 &&
        p.workSeconds <= TERMS.workSeconds &&
        u32(p.filingSeconds) >= 10 &&
        p.filingSeconds <= TERMS.filingSeconds &&
        Array.isArray(p.tickets) &&
        p.tickets.length === (p.source === "simulator" ? 0 : 4) &&
        p.tickets.every(digestValue) &&
        new Set(p.tickets).size === p.tickets.length &&
        reserve <= cap,
    );
    total += reserve;
  }
  input(cap <= total);
}

type Grant = {
  generation: number;
  dispatcher: string;
  expires_at: bigint;
  cap: bigint;
  committed: bigint;
  used: number;
  cancelled: boolean;
  plans: ReturnType<typeof planValue>[];
};
const i128 = (n: bigint) => nativeToScVal(n, { type: "i128" });

function struct(name: "Config" | "Plan", value: unknown) {
  const type = xdr.ScSpecTypeDef.scSpecTypeUdt(new xdr.ScSpecTypeUdt({ name }));
  return dispatchABI.nativeToScVal(value, type);
}

// The private Grant storage type is absent from the public ABI. Round-trip it exactly,
// including field labels, integer widths, all plan fields and the order of slots.
export function encodeGrant(g: Grant) {
  const fields = {
    cancelled: xdr.ScVal.scvBool(g.cancelled),
    cap: i128(g.cap),
    committed: i128(g.committed),
    dispatcher: new Address(g.dispatcher).toScVal(),
    expires_at: xdr.ScVal.scvU64(g.expires_at),
    generation: xdr.ScVal.scvU32(g.generation),
    plans: xdr.ScVal.scvVec(g.plans.map((p) => struct("Plan", p))),
    used: xdr.ScVal.scvU32(g.used),
  };
  return xdr.ScVal.scvMap(
    Object.entries(fields).map(([k, val]) => new xdr.ScMapEntry({ key: symbol(k), val })),
  );
}

export function dispatchState(
  release: Deployment,
  pin: DispatchPin,
  instance: xdr.ScVal,
  balance: bigint,
  ledger: number,
  ledgerTime: number,
): DispatchSnapshot {
  requireMatch(instance.type === "scvContractInstance");
  const { executable, storage } = instance.instance;
  requireMatch(
    executable.type === "contractExecutableWasm" &&
      executable.wasmHash.toXdr("hex") === pin.wasmHash &&
      storage?.length === 2 &&
      storage[0]?.key.equals(symbol("config")) &&
      storage[1]?.key.equals(symbol("grant")),
    "ARTIFACT_MISMATCH",
  );
  const { core, asset } = release;
  requireMatch(
    storage[0]!.val.equals(struct("Config", { core, asset, owner: pin.owner })),
    "ARTIFACT_MISMATCH",
  );
  const grant = storage[1]!.val;
  const g = scValToNative(grant) as Grant;
  requireMatch(Array.isArray(g.plans) && g.plans.length <= 4 && encodeGrant(g).equals(grant));
  const plans: JobSpec[] = g.plans.map((p) => {
    requireMatch(p.source === 1 || p.source === 2);
    return {
      nonce: asHex(p.nonce),
      sponsor: p.sponsor,
      owner: p.owner,
      operator: p.operator,
      worker: p.worker,
      source: p.source === 1 ? "simulator" : "contract",
      policyRoot: asField(p.policy),
      tickets: p.tickets.map(asHex),
      workSeconds: p.work_secs,
      filingSeconds: p.file_secs,
    };
  });
  const count = plans.length;
  const expiresAt = Number(g.expires_at);
  if (g.generation === 0)
    requireMatch(!count && !g.cancelled && !expiresAt && g.cap === 0n && g.dispatcher === pin.owner);
  else {
    checkPlans(release, pin, g.dispatcher, g.cap, plans);
    requireMatch(Number.isSafeInteger(expiresAt) && expiresAt > 0);
  }
  const used = (i: number) => !!(g.used & (1 << i));
  const committed = plans.reduce((sum, p, i) => sum + (used(i) ? dispatchReserve(p) : 0n), 0n);
  requireMatch(
    g.used < 1 << count &&
      g.committed === committed &&
      committed <= g.cap &&
      typeof balance === "bigint" &&
      amount.safeParse(String(balance)).success,
  );
  const active =
    !g.cancelled &&
    ledgerTime < expiresAt &&
    plans.some((p, i) => !used(i) && dispatchReserve(p) <= g.cap - committed);
  return {
    ...pin,
    core,
    asset,
    ledger,
    ledgerTime,
    generation: g.generation,
    dispatcher: g.dispatcher,
    expiresAt,
    cap: String(g.cap),
    committed: String(committed),
    used: g.used,
    count,
    cancelled: g.cancelled,
    active,
    balance: String(balance),
    plans,
  };
}

type Reader = Pick<rpc.Server, "getNetwork" | "getLedgerEntries" | "getLatestLedger">;
/** The release and budget code are live, but this ledger returned no active instance.
 * An archived contract may need restoration. Only a successful simulation can offer creation. */
export class NoActiveBudget extends Error {
  constructor(readonly ledger: number) {
    super("No active budget was returned for this owner.");
  }
}

export async function readDispatch(server: Reader, release: Deployment, pin: DispatchPin) {
  const instance = new Contract(pin.address).getFootprint();
  const code = xdr.LedgerKey.contractCode(
    new xdr.LedgerKeyContractCode({ hash: rawDigest(pin.wasmHash) }),
  );
  const balance = dataKey(release.asset, vecKey("Balance", new Address(pin.address).toScVal()));
  const keys = [...releaseKeys(release), instance, code];
  requireMatch((await server.getNetwork()).passphrase === TESTNET, "WRONG_NETWORK");
  const response = await server.getLedgerEntries(...keys, balance);
  const hasBalance = response.entries.some((e) => e.key.equals(balance));
  const hasBudget = response.entries.some((e) => e.key.equals(instance));
  const required = hasBudget ? keys : keys.filter((k) => k !== instance);
  const snapshot = checkedSnapshot(response, hasBalance ? [...required, balance] : required, release);
  const latest = await server.getLatestLedger();
  if (latest.sequence < snapshot.latestLedger || latest.sequence > snapshot.latestLedger + 2)
    throw new LedgerError("HISTORY_UNAVAILABLE");
  if (!hasBudget) throw new NoActiveBudget(snapshot.latestLedger);
  const value = (key: xdr.LedgerKey) => {
    const entry = response.entries.find((e) => e.key.equals(key));
    requireMatch(entry?.val.type === "contractData");
    return entry.val.contractData.val;
  };
  const held = hasBalance ? scValToNative(value(balance))?.amount : 0n;
  return dispatchState(
    release,
    pin,
    value(instance),
    held,
    snapshot.latestLedger,
    ledgerTimestamp(latest.closeTime),
  );
}
