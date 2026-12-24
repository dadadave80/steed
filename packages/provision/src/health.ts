import { NATIVE } from "@steed/chain";
import { digest, rawKey } from "@steed/engine";
import { Contract, Keypair, rpc, xdr } from "@stellar/stellar-sdk";
import { check, safeError } from "./errors";
import {
  allocations,
  deploymentPin,
  instances,
  NETWORK_ID,
  PASSPHRASE,
  RPC_URL,
  type TestnetRelease,
} from "./release";

export type ReadRpc = Pick<rpc.Server, "getNetwork" | "getLedgerEntries">;
export const STEPS = [
  "friendbot",
  "roles",
  "verifier-code",
  "core-code",
  "mission",
  "payments",
  "core",
] as const;
export type Step = (typeof STEPS)[number];

export const accountKey = (address: string) =>
  xdr.LedgerKey.account(
    new xdr.LedgerKeyAccount({
      accountId: Keypair.fromPublicKey(address).xdrAccountId(),
    }),
  );
export const codeKey = (code: string) =>
  xdr.LedgerKey.contractCode(
    new xdr.LedgerKeyContractCode({
      hash: Buffer.from(code, "hex"),
    }),
  );
export const instanceKey = (address: string) => new Contract(address).getFootprint();
export const storageKey = (core: boolean) =>
  core ? xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Config")]) : xdr.ScVal.scvSymbol("vk");

export function testnetServer() {
  return new rpc.Server(RPC_URL, { timeout: 15_000 });
}

/** The RPC wire format can use a decimal string even where the SDK declares a number. */
export function rpcInteger(value: unknown, code: "WRONG_NETWORK" | "ROLLBACK" = "ROLLBACK") {
  const parsed = typeof value === "string" && /^[1-9][0-9]{0,15}$/.test(value) ? Number(value) : value;
  check(typeof parsed === "number" && Number.isSafeInteger(parsed) && parsed > 0, code);
  return parsed;
}

export async function requireNetwork(server: Pick<ReadRpc, "getNetwork">) {
  const { passphrase, protocolVersion } = await server.getNetwork();
  check(
    passphrase === PASSPHRASE && rpcInteger(protocolVersion, "WRONG_NETWORK") >= 30,
    "WRONG_NETWORK",
  );
}

export function checkedCode(value: xdr.LedgerEntryData, expected: string) {
  check(
    value.type === "contractCode" &&
      digest(value.contractCode.code) === expected &&
      Buffer.from(value.contractCode.hash.toBytes()).toString("hex") === expected,
    "MISMATCH",
  );
  return value.contractCode.code;
}

export async function snapshot(release: TestnetRelease, server: ReadRpc) {
  const { deployment: d, accounts, authorities, keys, checkpoint } = release;
  check(
    d.networkId === NETWORK_ID &&
      d.asset === NATIVE &&
      deploymentPin(d) === release.pin &&
      d.sponsor === accounts.sponsor.publicKey() &&
      d.worker === accounts.worker.publicKey() &&
      d.payee === accounts.operator.publicKey() &&
      d.sensor === rawKey(authorities.sensor) &&
      d.dock === rawKey(authorities.dock) &&
      d.observer === rawKey(authorities.observer),
    "PIN",
  );
  const contracts = instances(d, keys);
  check(
    d.core === contracts.core.address &&
      d.mission.verifier === contracts.mission.address &&
      d.payments.verifier === contracts.payments.address,
    "PIN",
  );
  const grants = allocations(release);
  const requests = [
    accountKey(d.sponsor),
    ...grants.map((g) => accountKey(g.address)),
    codeKey(d.coreHash),
    codeKey(d.verifierHash),
    instanceKey(NATIVE),
    instanceKey(d.core),
    instanceKey(d.mission.verifier),
    instanceKey(d.payments.verifier),
  ];
  const requested = new Set(requests.map((k) => k.toXdr("hex")));
  await requireNetwork(server);
  const { entries, latestLedger: ledger } = await server.getLedgerEntries(...requests);
  check(Number.isSafeInteger(ledger) && ledger > 0 && ledger >= checkpoint, "ROLLBACK");
  const found = new Map<string, xdr.LedgerEntryData>();
  let nearestExpiryLedger: number | undefined;
  for (const entry of entries) {
    const id = entry.key.toXdr("hex");
    check(requested.has(id) && !found.has(id), "MISMATCH");
    if (entry.lastModifiedLedgerSeq !== undefined)
      check(entry.lastModifiedLedgerSeq <= ledger, "MISMATCH");
    if (entry.key.type !== "account" && entry.liveUntilLedgerSeq !== undefined) {
      check(entry.liveUntilLedgerSeq >= ledger, "MISSING");
      nearestExpiryLedger = Math.min(nearestExpiryLedger ?? Infinity, entry.liveUntilLedgerSeq);
    }
    found.set(id, entry.val);
  }
  const get = (key: xdr.LedgerKey) => found.get(key.toXdr("hex"));
  const account = (address: string) => {
    const key = accountKey(address);
    const value = get(key);
    if (!value) return;
    check(
      value.type === "account" &&
        value.account.accountId.toXdr("hex") ===
          Keypair.fromPublicKey(address).xdrAccountId().toXdr("hex") &&
        value.account.signers.length === 0 &&
        value.account.thresholds.toBytes()[0] === 1 &&
        value.account.thresholds.toBytes().every((n) => n <= 1),
      "MISMATCH",
    );
    return value.account;
  };
  const hasCode = (code: string) => {
    const value = get(codeKey(code));
    if (!value) return false;
    checkedCode(value, code);
    return true;
  };
  function instance(address: string) {
    const key = instanceKey(address);
    const value = get(key);
    if (!value) return;
    check(
      key.type === "contractData" &&
        value.type === "contractData" &&
        value.contractData.contract.toXdr("hex") === key.contractData.contract.toXdr("hex") &&
        value.contractData.key.type === "scvLedgerKeyContractInstance" &&
        value.contractData.val.type === "scvContractInstance",
      "MISMATCH",
    );
    return value.contractData.val.instance;
  }
  check(instance(NATIVE)?.executable.type === "contractExecutableStellarAsset", "NATIVE");
  const sponsor = account(d.sponsor);
  const missing = grants.filter((g) => !account(g.address));
  const live = new Set<Step>();
  if (sponsor) live.add("friendbot");
  if (!missing.length) live.add("roles");
  if (hasCode(d.verifierHash)) live.add("verifier-code");
  if (hasCode(d.coreHash)) live.add("core-code");
  for (const kind of ["mission", "payments", "core"] as const) {
    const expected = contracts[kind];
    const deployed = instance(expected.address);
    if (!deployed) continue;
    const key = storageKey(kind === "core").toXdr("hex");
    const settings = deployed.storage?.filter((item) => item.key.toXdr("hex") === key);
    check(
      deployed.executable.type === "contractExecutableWasm" &&
        Buffer.from(deployed.executable.wasmHash.toBytes()).toString("hex") === expected.code &&
        settings?.length === 1 &&
        settings[0]!.val.toXdr("hex") === expected.arg.toXdr("hex"),
      "MISMATCH",
    );
    live.add(kind);
  }
  return { ledger, live, missing, sponsor, nearestExpiryLedger };
}

/** Two RPC reads. No simulations, Horizon lookups, signatures, faucet access or ledger writes. */
export async function testnetHealth(release: TestnetRelease, server: ReadRpc = testnetServer()) {
  try {
    const { ledger, live, nearestExpiryLedger } = await snapshot(release, server);
    check(
      STEPS.every((step) => live.has(step)),
      "MISSING",
    );
    return {
      healthy: true as const,
      ledger,
      nearestExpiryLedger,
      epoch: release.deployment.epoch,
      pin: release.pin,
    };
  } catch (error) {
    throw safeError(error);
  }
}
