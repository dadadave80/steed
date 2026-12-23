import { expect, test } from "bun:test";
import { inspect } from "node:util";
import { keyArg, NATIVE } from "@steed/chain";
import { digest, policyRelease, releaseKeys } from "@steed/engine";
import { deployment } from "@steed/schema";
import { Networks, xdr } from "@stellar/stellar-sdk";
import { deploymentPin, NETWORK_ID, ProvisionError, testnetHealth } from "../src";
import { cli } from "../src/cli";
import { accountKey, codeKey, instanceKey, STEPS } from "../src/health";
import { provision } from "../src/provision";
import { allocations, buildRelease } from "../src/release";
import { fixture } from "./fixture";

test("CLI and implementation both require confirmation before key generation or Testnet requests", async () => {
  expect(await cli(["--help"])).toContain("--confirm-testnet-writes");
  await expect(cli(["provision"])).rejects.toMatchObject({ code: "CONFIRM" });
  await expect(cli(["check", "--confirm-testnet-writes"])).rejects.toMatchObject({ code: "CONFIG" });
  const f = fixture();
  await expect(provision({ ...f.options, confirm: false })).rejects.toMatchObject({ code: "CONFIRM" });
  expect(f.state.networkReads).toBe(0);
  f.state.passphrase = Networks.PUBLIC;
  await expect(provision(f.options)).rejects.toMatchObject({ code: "WRONG_NETWORK" });
  f.state.passphrase = Networks.TESTNET;
  f.state.protocolVersion = "3e1";
  await expect(provision(f.options)).rejects.toMatchObject({ code: "WRONG_NETWORK" });
  f.state.protocolVersion = "29";
  await expect(provision(f.options)).rejects.toMatchObject({ code: "WRONG_NETWORK" });
  expect(f.state.seedCalls).toBe(0);
  expect(f.state.faucetCalls).toBe(0);
  expect(f.sent).toHaveLength(0);
  expect(f.store.get()).toBeUndefined();
});

test("one grant, fixed 11-account batch, two installs and three immutable instances", async () => {
  const f = fixture();
  const release = await provision(f.options);
  const { deployment: d, accounts, authorities } = release;
  expect(f.state.faucetCalls).toBe(1);
  expect(f.state.seedCalls).toBe(1);
  expect(f.sent).toHaveLength(6);
  expect(
    f.sent[0]?.operations.map(
      (op) =>
        op.type === "createAccount" && { address: op.destination, xlm: Number(op.startingBalance) },
    ),
  ).toEqual(allocations(release));
  expect(f.sent[0]?.operations).toHaveLength(11);
  expect(
    f.sent
      .slice(1)
      .map((tx) => tx.operations[0])
      .map((op) => op?.type === "invokeHostFunction" && op.func.type),
  ).toEqual([
    "hostFunctionTypeUploadContractWasm",
    "hostFunctionTypeUploadContractWasm",
    "hostFunctionTypeCreateContractV2",
    "hostFunctionTypeCreateContractV2",
    "hostFunctionTypeCreateContractV2",
  ]);
  const identities = [
    ...Object.values(accounts).map((k) => k.publicKey()),
    ...[authorities.dock, authorities.sensor, authorities.observer].map((k) => k.publicKey()),
    ...authorities.recipients,
  ];
  expect(new Set(identities).size).toBe(15);
  expect(d.networkId).toBe(NETWORK_ID);
  expect(d.network).toBe("testnet");
  expect(d.asset).toBe(NATIVE);
  expect(d.payee).toBe(accounts.operator.publicKey());
  expect(d.worker).toBe(accounts.worker.publicKey());
  expect(d.mission.verifier).not.toBe(d.payments.verifier);
  expect(d.mission).toEqual(policyRelease("mission", d.mission.verifier));
  expect(d.payments).toEqual(policyRelease("payments", d.payments.verifier));
  expect(d.coreHash).toBe(digest(f.options.artifacts.core));
  expect(d.verifierHash).toBe(digest(f.options.artifacts.verifier));
  const keys = releaseKeys();
  for (const [i, kind] of ["mission", "payments"].entries()) {
    const op = f.sent[3 + i]!.operations[0]!;
    if (op.type !== "invokeHostFunction" || op.func.type !== "hostFunctionTypeCreateContractV2")
      throw Error("Not v2");
    const arg = op.func.createContractV2.constructorArgs[0]?.toXdr("hex");
    expect(arg).toBe(keyArg(kind === "mission" ? keys.mission : keys.payments).toXdr("hex"));
  }
  expect(f.store.get()?.confirmed).toEqual([...STEPS]);
  expect(f.store.get()?.pending).toBeUndefined();
  const reversed = Object.fromEntries(Object.entries(d).reverse());
  expect(deploymentPin(reversed as typeof d)).toBe(release.pin);
  expect(digest(JSON.stringify(deployment.parse(d)))).toBe(release.pin);
  const publicText = `${JSON.stringify(release)} ${inspect(release)} ${Bun.inspect(release)}`;
  for (const secret of [
    f.store.get()!.credentials.seed,
    Buffer.from(authorities.secret).toString("hex"),
    accounts.sponsor.secret(),
    authorities.sensor.secret(),
  ])
    expect(publicText.includes(secret)).toBe(false);
  expect(JSON.parse(JSON.stringify(release))).toEqual({
    deployment: d,
    pin: release.pin,
    checkpoint: f.state.ledger,
  });
  const replay = await provision(f.options);
  expect(replay.pin).toBe(release.pin);
  expect(f.state.faucetCalls).toBe(1);
  expect(f.state.seedCalls).toBe(1);
  expect(f.sent).toHaveLength(6);
});

test("two-read health checks fail closed on Testnet reset, disappearance and TTL expiry", async () => {
  const f = fixture();
  const release = await provision(f.options);
  f.state.networkReads = f.state.ledgerReads = 0;
  expect(await testnetHealth(release, f.server)).toMatchObject({
    healthy: true,
    ledger: f.state.ledger,
    pin: release.pin,
    nearestExpiryLedger: 550000,
  });
  expect(f.state.networkReads).toBe(1);
  expect(f.state.ledgerReads).toBe(1);
  f.state.ledger--;
  await expect(testnetHealth(release, f.server)).rejects.toMatchObject({ code: "ROLLBACK" });
  await expect(provision(f.options)).rejects.toMatchObject({ code: "ROLLBACK" });
  f.state.ledger++;
  const key = instanceKey(release.deployment.core).toXdr("hex");
  f.entries.get(key)!.liveUntilLedgerSeq = f.state.ledger - 1;
  await expect(testnetHealth(release, f.server)).rejects.toMatchObject({ code: "MISSING" });
  f.entries.delete(key);
  f.entries.delete(accountKey(release.deployment.sponsor).toXdr("hex"));
  await expect(provision(f.options)).rejects.toMatchObject({ code: "MISSING" });
  expect(f.state.faucetCalls).toBe(1);
  expect(f.sent).toHaveLength(6);
});

test("mismatched verification keys or executable bytes never become healthy", async () => {
  const f = fixture();
  const release = await provision(f.options);
  const { deployment: d, keys } = release;
  const key = codeKey(d.verifierHash).toXdr("hex");
  const original = f.entries.get(key)!;
  const code = f.entries.get(codeKey(d.coreHash).toXdr("hex"))!;
  f.entries.set(key, { ...original, val: code.val });
  await expect(testnetHealth(release, f.server)).rejects.toMatchObject({ code: "MISMATCH" });
  f.entries.set(key, original);
  f.deploy(
    d.mission.verifier,
    xdr.ContractExecutable.contractExecutableWasm(Buffer.from(d.verifierHash, "hex")),
    keyArg(keys.payments),
  );
  await expect(testnetHealth(release, f.server)).rejects.toMatchObject({ code: "MISMATCH" });
  await expect(provision(f.options)).rejects.toMatchObject({ code: "MISMATCH" });
  const artifacts = { ...f.options.artifacts, core: Buffer.from("different build") };
  await expect(provision({ ...f.options, artifacts })).rejects.toMatchObject({ code: "PIN" });
  expect(f.sent).toHaveLength(6);
});

test("faucet can only be retried once, explicitly and after the cooldown", async () => {
  const f = fixture();
  f.state.failFaucet = true;
  await expect(provision(f.options)).rejects.toMatchObject({ code: "FRIEND_PENDING" });
  const retry = { ...f.options, retryFriendbot: true };
  await expect(provision(retry)).rejects.toMatchObject({ code: "FRIEND_PENDING" });
  f.state.closeTime += 121;
  await expect(provision(f.options)).rejects.toMatchObject({ code: "FRIEND_PENDING" });
  expect(f.state.faucetCalls).toBe(1);
  await expect(provision(retry)).rejects.toMatchObject({ code: "FRIEND_PENDING" });
  f.state.closeTime += 121;
  await expect(provision(retry)).rejects.toMatchObject({ code: "FRIEND_PENDING" });
  expect(f.state.faucetCalls).toBe(2);
  f.account(f.state.sponsor, 10000);
  await provision(retry);
  expect(f.state.faucetCalls).toBe(2);
});

test("an interrupted response after commit reconciles without resubmitting", async () => {
  const f = fixture();
  f.state.fault = "after";
  await expect(provision(f.options)).rejects.toMatchObject({ code: "PENDING" });
  expect(f.store.get()?.pending?.step).toBe("roles");
  f.state.fault = "";
  await provision(f.options);
  expect(f.sent).toHaveLength(6);
  expect(f.state.faucetCalls).toBe(1);
});

test("a missing request stays pending until a ledger past its deadline confirms absence", async () => {
  const f = fixture();
  f.state.fault = "before";
  await expect(provision(f.options)).rejects.toMatchObject({ code: "PENDING" });
  f.state.fault = "";
  await expect(provision(f.options)).rejects.toMatchObject({ code: "PENDING" });
  expect(f.sent).toHaveLength(1);
  f.state.closeTime = Infinity;
  await expect(provision(f.options)).rejects.toMatchObject({ code: "ROLLBACK" });
  expect(f.sent).toHaveLength(1);
  f.state.closeTime = f.store.get()!.pending!.deadline + 1;
  f.state.ledger += 20;
  await provision(f.options);
  expect(f.sent).toHaveLength(7);
  expect(f.sent[0]?.sequence).toBe(f.sent[1]?.sequence);
  expect(f.sent[0]?.timeBounds?.maxTime).not.toBe(f.sent[1]?.timeBounds?.maxTime);
});

test("failed transfers resume with a fresh sequence and no additional faucet grant", async () => {
  const f = fixture();
  f.state.fault = "fail";
  await expect(provision(f.options)).rejects.toMatchObject({ code: "FAILED" });
  expect(f.store.get()?.pending).toBeUndefined();
  f.state.fault = "";
  await provision(f.options);
  expect(f.sent[0]?.sequence).not.toBe(f.sent[1]?.sequence);
  expect(f.state.faucetCalls).toBe(1);
});

test("a sponsor never signs injected authorizations, incorrect addresses or excessive fees", async () => {
  for (const [fault, code, count] of [
    ["nested", "MISMATCH", 3],
    ["invalid-output", "MISMATCH", 1],
    ["expensive", "QUOTA", 1],
  ] as const) {
    const f = fixture();
    f.state.fault = fault;
    if (fault === "expensive") f.state.premium = 51_000_000;
    await expect(provision(f.options)).rejects.toMatchObject({ code });
    expect(f.sent).toHaveLength(count);
  }
});

test("existing code and accounts are not paid for twice", async () => {
  const initial = fixture();
  const first = await provision(initial.options);
  const other = fixture();
  for (const [id, entry] of initial.entries)
    if (entry.key.type === "contractCode") other.entries.set(id, entry);
  const release = await provision({
    ...other.options,
    friendbot: async (sponsor) => {
      await other.options.friendbot(sponsor);
      const saved = other.store.get()!;
      const current = buildRelease(saved.credentials, saved.checkpoint);
      other.account(current.accounts.worker.publicKey(), 124);
    },
  });
  expect(other.sent).toHaveLength(4);
  expect(other.sent[0]!.operations).toHaveLength(10);
  expect(
    other.sent[0]!.operations.some(
      (op) => op.type === "createAccount" && op.destination === release.deployment.worker,
    ),
  ).toBe(false);
  expect(first.deployment.epoch).not.toBe(release.deployment.epoch);
  expect(first.deployment.core).not.toBe(release.deployment.core);
  expect(first.pin).not.toBe(release.pin);
});

test("errors from untrusted services are redacted", async () => {
  const f = fixture();
  const release = await provision(f.options);
  f.state.readFailure = f.store.get()!.credentials.seed;
  const error = await testnetHealth(release, f.server).catch((e) => e);
  expect(error).toBeInstanceOf(ProvisionError);
  expect(error.code).toBe("UNAVAILABLE");
  expect(inspect(error).includes(f.state.readFailure)).toBe(false);
});

test("the core constructor has a separate bounded rent budget including the inclusion fee", async () => {
  for (const fee of [75_145_145, 99_999_950, 101_000_000]) {
    const f = fixture();
    const simulate = f.server.simulateTransaction.bind(f.server);
    f.server.simulateTransaction = async (tx, ...args) => {
      if (f.sent.length === 5) f.state.premium = fee;
      return simulate(tx, ...args);
    };
    if (fee === 75_145_145) {
      await provision(f.options);
      expect(f.sent.length).toBe(6);
    } else {
      await expect(provision(f.options)).rejects.toMatchObject({ code: "QUOTA" });
      expect(f.sent.length).toBe(5);
    }
  }
});
