// SPDX-License-Identifier: GPL-3.0-only
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { digest } from "@steed/engine";
import { Address, Keypair, rpc, SorobanDataBuilder, Transaction, xdr } from "@stellar/stellar-sdk";
import { asAddress, asHash, gatewaySpec } from "../src/gateway/artifacts";
import { nextAction } from "../src/gateway/commands";
import { checkManifest, operator, publicFile } from "../src/gateway/operator";
import { gatewaySnapshot, stateKeys } from "../src/gateway/state";
import { prepareGateway, resolveGateway } from "../src/gateway/transaction";
import { parseGatewayArgs } from "../src/gateway-cli";
import { accountKey, codeKey, instanceKey } from "../src/health";
import { buildRelease, NETWORK_ID, PASSPHRASE } from "../src/release";

const release = buildRelease(
  {
    version: 1,
    networkId: NETWORK_ID,
    seed: "72".repeat(32),
    coreHash: digest("core"),
    verifierHash: digest("verifier"),
  },
  1,
);
const files = { gateway: Buffer.from("guard"), v1: Buffer.from("first"), v2: Buffer.from("second") };
const hashes = { gateway: digest(files.gateway), v1: digest(files.v1), v2: digest(files.v2) };
const sponsor = release.accounts.sponsor;
const proposer = Keypair.random(),
  approver = Keypair.random();
const owners = {
  sponsor: sponsor.publicKey(),
  core: release.deployment.core,
  proposer: proposer.publicKey(),
  approver: approver.publicKey(),
};
const spec = gatewaySpec(owners, hashes);
const { coreHash } = release.deployment;
const V = xdr.ScVal;
const u32 = (n: number) => V.scvU32(n);
const now = 1798016000;

test("the CLI requires explicit Testnet writes, the exact reviewed hash and numbered change", () => {
  for (const args of [
    ["deploy"],
    ["deploy", "--confirm-testnet-writes", "--public", "x"],
    ["status", "--confirm-testnet-writes"],
    ["cancel", "--confirm-testnet-writes"],
    ["propose", "--hash", hashes.gateway, "--revision", "1", "--confirm-testnet-writes"],
    ["execute", "--hash", hashes.v2, "--revision", "0", "--confirm-testnet-writes"],
    ["execute", "--hash", hashes.v2, "--revision", "01", "--confirm-testnet-writes"],
    ["propose", "--hash", hashes.v2, "--confirm-testnet-writes"],
    ["change"],
  ]) {
    expect(() => parseGatewayArgs(args, hashes)).toThrow();
  }
  expect(
    parseGatewayArgs(
      ["propose", "--hash", hashes.v2, "--revision", "1", "--confirm-testnet-writes"],
      hashes,
    ),
  ).toMatchObject({ change: { step: "propose", target: "v2", revision: 1 } });
  expect(parseGatewayArgs(["probe", "--public", "gateway.json"], hashes)).toMatchObject({
    read: "probe",
  });
  expect(() => gatewaySpec({ ...owners, approver: owners.sponsor }, hashes)).toThrow();
});

test("administrators are disposable, distinct, stable on resume and absent from runtime packets", () => {
  const dir = mkdtempSync(join(tmpdir(), "steed-admission-"));
  try {
    const op = operator(dir, release, hashes, true);
    const next = operator(dir, release, hashes, false);
    const pub = readFileSync(join(dir, publicFile), "utf8");
    const secrets = [op.payer("proposer").secret(), op.payer("approver").secret()];
    expect(secrets[0]).not.toEqual(secrets[1]);
    for (const secret of secrets) {
      expect(pub).not.toContain(secret!);
      expect(JSON.stringify(release)).not.toContain(secret!);
      expect(JSON.stringify(op)).not.toContain(secret!);
    }
    expect(op.m.address).toEqual(next.m.address);
    expect(op.payer("approver").publicKey()).toEqual(next.m.owners.approver);
    expect(statSync(join(dir, "gateway-approver.secret")).mode & 0o777).toBe(0o600);
    expect(() => checkManifest({ ...op.m, address: owners.core }, hashes)).toThrow();
    expect(() => checkManifest(op.m, { ...hashes, v2: hashes.v1 })).toThrow();
    expect(() => checkManifest({ ...op.m, keys: [] }, hashes)).toThrow();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const map = (fields: Record<string, xdr.ScVal>) =>
  V.scvMap(
    Object.keys(fields)
      .sort()
      .map((k) => new xdr.ScMapEntry({ key: V.scvSymbol(k), val: fields[k]! })),
  );
const direct = (hash: string) => xdr.ContractExecutable.contractExecutableWasm(Buffer.from(hash, "hex"));
function fixture(fault = "", pending = false) {
  const store = new Map<string, rpc.Api.LedgerEntryResult>();
  const put = (key: xdr.LedgerKey, val: xdr.LedgerEntryData) => {
    store.set(key.toXdr("hex"), { key, val, liveUntilLedgerSeq: 5000 });
  };
  for (const owner of [sponsor, approver, proposer]) {
    const account = new xdr.AccountEntry({
      accountId: owner.xdrAccountId(),
      balance: 500000000n,
      seqNum: 101n,
      numSubEntries: 0,
      flags: 0,
      homeDomain: "",
      inflationDest: null,
      thresholds: Buffer.from([1, 0, 0, 0]),
      signers: [],
      ext: xdr.AccountEntryExt.v0(),
    });
    put(accountKey(owner.publicKey()), xdr.LedgerEntryData.account(account));
  }
  function data(key: xdr.LedgerKey, val: xdr.ScVal) {
    if (key.type !== "contractData") throw Error();
    put(
      key,
      xdr.LedgerEntryData.contractData(
        new xdr.ContractDataEntry({
          contract: key.contractData.contract,
          key: key.contractData.key,
          durability: key.contractData.durability,
          ext: xdr.ExtensionPoint.v0(),
          val,
        }),
      ),
    );
  }
  for (const [name, code] of Object.entries({ ...files, core: Buffer.from("core") })) {
    if (fault === "missing-v2" && name === "v2") continue;
    const h = digest(code);
    put(
      codeKey(h),
      xdr.LedgerEntryData.contractCode(
        new xdr.ContractCodeEntry({
          ext: xdr.ContractCodeEntryExt.v0(),
          hash: Buffer.from(h, "hex"),
          code: fault === name ? Buffer.from("unrelated") : code,
        }),
      ),
    );
  }
  const { policy, gatewayKey, policyKey, stateKey, tagKey } = stateKeys(spec);
  const instance = (key: xdr.LedgerKey, executable: xdr.ContractExecutable) =>
    data(key, V.scvContractInstance(new xdr.ScContractInstance({ executable, storage: null })));
  instance(instanceKey(owners.core), direct(coreHash));
  instance(gatewayKey, direct(fault === "executable" ? hashes.v1 : hashes.gateway));
  instance(
    policyKey,
    fault === "unlinked"
      ? direct(hashes.v1)
      : xdr.ContractExecutable.contractExecutableExternalRef(
          new xdr.ContractExecutableExternalRef({
            executableOwner: Address.fromString(
              fault === "owner" ? owners.core : spec.address,
            ).toScAddress(),
            tag: fault === "tag" ? "other" : "admission",
          }),
        ),
  );
  data(tagKey, asHash(fault === "pointer" ? hashes.v2 : hashes.v1));
  const state = {
    config: map(Object.fromEntries(Object.entries(owners).map(([k, v]) => [k, asAddress(v)]))),
    policy: asAddress(fault === "child" ? spec.address : policy),
    core_hash: asHash(coreHash),
    active: asHash(hashes.v1),
    version: u32(1),
    revision: u32(pending ? 1 : 0),
    pending: pending
      ? map({
          next: asHash(hashes.v2),
          ready_at: V.scvU64(BigInt(now + 60)),
          expires_at: V.scvU64(BigInt(now + 86400)),
          revision: u32(1),
        })
      : V.scvVoid(),
  };
  data(stateKey, map(state));
  const server = {
    getNetwork: async () =>
      ({ passphrase: PASSPHRASE, protocolVersion: "30" }) as rpc.Api.GetNetworkResponse,
    getLedgerEntries: async (...keys: xdr.LedgerKey[]) => ({
      latestLedger: 140,
      entries: keys.flatMap((k) => store.get(k.toXdr("hex")) ?? []),
    }),
  };
  return { server, read: () => gatewaySnapshot(server, spec, coreHash, 100) };
}

test("one ledger snapshot authenticates the core, fixed gateway, reference owner, tag and both binaries", async () => {
  const s = await fixture().read();
  expect(s.live).toMatchObject({
    policyHash: hashes.v1,
    version: 1,
    revision: 0,
    pending: null,
    coreHash,
  });
  expect(s.keys.approver).toBeDefined();
  for (const mismatch of [
    "executable",
    "child",
    "pointer",
    "owner",
    "tag",
    "core",
    "unlinked",
    "v1",
    "v2",
    "gateway",
  ]) {
    await expect(fixture(mismatch).read()).rejects.toThrow();
  }
  await expect(gatewaySnapshot(fixture().server, spec, coreHash, 141)).rejects.toThrow();
  expect(nextAction({ step: "deploy" }, s, now, [])).toBeUndefined();
  const change = { step: "propose", target: "v2", revision: 1 } as const;
  expect(nextAction(change, s, now, [])).toEqual(change);
  expect(() => nextAction({ ...change, target: "v1" }, s, now, [])).toThrow();
});

test("a change is bound to its hash, delay, sequence and exclusive expiry", async () => {
  const s = await fixture("", true).read();
  const execute = { step: "execute", target: "v2", revision: 1 } as const;
  expect(() => nextAction(execute, s, now + 59, [])).toThrow();
  expect(nextAction(execute, s, now + 60, [])).toEqual(execute);
  expect(() => nextAction(execute, s, now + 86400, [])).toThrow();
  expect(() => nextAction({ ...execute, revision: 2 }, s, now + 65, [])).toThrow();
  expect(() => nextAction({ ...execute, target: "v1" }, s, now + 65, [])).toThrow();
  expect(nextAction({ ...execute, step: "cancel" }, s, now + 5, [])?.step).toBe("cancel");
  expect(() => nextAction({ ...execute, step: "propose", revision: 2 }, s, now + 50, [])).toThrow();
  expect(nextAction({ ...execute, step: "propose", revision: 2 }, s, now + 86400, [])?.step).toBe(
    "propose",
  );
});

test("the proposer can cancel an absent candidate by exact hash and revision only", async () => {
  const s = await fixture("missing-v2", true).read();
  const action = { step: "cancel", target: "v2", revision: 1 } as const;
  expect(s.uploaded.has("v2")).toBeFalse();
  expect(nextAction(action, s, now, [])).toEqual(action);
  expect(() => nextAction({ ...action, target: "v1" }, s, now, [])).toThrow();
  expect(() => nextAction({ ...action, revision: 2 }, s, now, [])).toThrow();
  expect(() => nextAction({ ...action, step: "execute" }, s, now + 60, [])).toThrow();
  expect(() => nextAction({ ...action, step: "propose", revision: 2 }, s, now + 86400, [])).toThrow();

  const params = {
    spec,
    files,
    action,
    payer: proposer,
    account: s.keys.proposer!,
    checkpoint: s.ledger,
    now,
    version: 1,
    server: simServer(""),
  };
  const { tx, record } = await prepareGateway(params);
  expect(record.intent).toBe("cancel-v2-1");
  expect(tx.source).toBe(owners.proposer);
  expect(tx.signatures).toHaveLength(1);
  expect(proposer.verify(tx.hash(), tx.signatures[0]!.signature)).toBeTrue();
  const operation = tx.operations[0];
  if (
    operation?.type !== "invokeHostFunction" ||
    operation.func.type !== "hostFunctionTypeInvokeContract"
  )
    throw Error("Expected cancellation");
  const call = operation.func.invokeContract;
  expect(call.contractAddress.equals(Address.fromString(spec.address).toScAddress())).toBeTrue();
  expect(call.functionName.toString()).toBe("cancel");
  expect(call.args.map((arg) => arg.toXdr("hex"))).toEqual(
    [asHash(hashes.v2), u32(1)].map((arg) => arg.toXdr("hex")),
  );
  await expect(
    prepareGateway({ ...params, payer: approver, account: s.keys.approver! }),
  ).rejects.toMatchObject({ code: "CONFIG" });
});

test("confirmed changes remain idempotent if the inactive build disappears", async () => {
  const s = await fixture("missing-v2").read();
  const action = { step: "cancel", target: "v2", revision: 1 } as const;
  const cancelled = { ...s, live: { ...s.live!, revision: 1 } };
  expect(() => nextAction(action, cancelled, now, [])).toThrow();
  expect(() => nextAction(action, cancelled, now, ["cancel-v2-2"])).toThrow();
  expect(nextAction(action, cancelled, now, ["cancel-v2-1"])).toBeUndefined();
  expect(nextAction({ ...action, step: "propose" }, cancelled, now, ["propose-v2-1"])).toBeUndefined();
  const reverted = { ...s, live: { ...s.live!, version: 3, revision: 2 } };
  expect(nextAction({ ...action, step: "execute" }, reverted, now, ["execute-v2-1"])).toBeUndefined();
  expect(() => nextAction(action, { ...cancelled, live: null }, now, ["cancel-v2-1"])).toThrow();
});

function simServer(bad: string): Pick<rpc.Server, "simulateTransaction"> {
  return {
    async simulateTransaction(tx) {
      if (!(tx instanceof Transaction) || tx.signatures.length) throw Error("only unsigned simulation");
      const op = tx.operations[0];
      if (op?.type !== "invokeHostFunction" || op.func.type !== "hostFunctionTypeInvokeContract")
        throw Error();
      const fn = xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        op.func.invokeContract,
      );
      const nested = new xdr.SorobanAuthorizedInvocation({ function: fn, subInvocations: [] });
      const entry = new xdr.SorobanAuthorizationEntry({
        credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
        rootInvocation: new xdr.SorobanAuthorizedInvocation({
          function: fn,
          subInvocations: bad === "extra" ? [nested] : [],
        }),
      });
      return {
        _parsed: true,
        id: "test",
        latestLedger: 141,
        events: [],
        minResourceFee: bad === "fee" ? "100000000" : "1000",
        transactionData: new SorobanDataBuilder().setResourceFee(1000),
        result: {
          auth: [entry],
          retval:
            op.func.invokeContract.functionName.toString() === "cancel"
              ? V.scvVoid()
              : u32(bad === "result" ? 3 : 2),
        },
      };
    },
  };
}
test("only the approver signs the precise execution, with a bounded fee and no subcalls", async () => {
  const s = await fixture("", true).read();
  const params = {
    spec,
    files,
    action: { step: "execute", target: "v2", revision: 1 } as const,
    payer: approver,
    account: s.keys.approver!,
    checkpoint: s.ledger,
    now: now + 60,
    version: 1,
    server: simServer(""),
  };
  const { tx, record } = await prepareGateway(params);
  expect(tx.source).toBe(owners.approver);
  expect(tx.signatures.length).toBe(1);
  expect(tx.timeBounds?.maxTime).toBe(String(now + 160));
  expect(record.intent).toBe("execute-v2-1");
  expect(record.hash).toBe(Buffer.from(tx.hash()).toString("hex"));
  for (const bad of ["fee", "result", "extra"])
    await expect(prepareGateway({ ...params, server: simServer(bad) })).rejects.toThrow();
  await expect(prepareGateway({ ...params, payer: proposer })).rejects.toThrow();
});

test("an interrupted broadcast waits for its own hash and covers the full validity window", async () => {
  const record = { hash: digest("tx"), deadline: now + 100, intent: "deploy" };
  const server = (at: number, first: number, ok = false): Pick<rpc.Server, "getTransaction"> => ({
    getTransaction: async (hash) =>
      ({
        status: ok ? rpc.Api.GetTransactionStatus.SUCCESS : rpc.Api.GetTransactionStatus.NOT_FOUND,
        txHash: hash,
        ledger: 141,
        feeBump: false,
        resultXdr: { result: { type: "txSuccess" } },
        createdAt: now + 15,
        latestLedgerCloseTime: at,
        oldestLedgerCloseTime: first,
      }) as unknown as rpc.Api.GetTransactionResponse,
  });
  const check = (at: number, first: number, ok = false) =>
    resolveGateway(record, server(at, first, ok), async () => {}, 1);
  await expect(check(now + 100, now - 1)).rejects.toMatchObject({ code: "PENDING" });
  await expect(check(now + 101, now + 5)).rejects.toMatchObject({ code: "PENDING" });
  await expect(check(now + 101, now - 1)).rejects.toMatchObject({ code: "DROPPED" });
  expect(await check(now + 30, now - 1, true)).toEqual({
    hash: record.hash,
    intent: "deploy",
    at: now + 15,
    ledger: 141,
  });
});
