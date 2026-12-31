import { expect, test } from "bun:test";
import { digest } from "@steed/engine";
import { WAYBILL_PIN } from "@steed/sdk/waybill-types";
import {
  Address,
  hash,
  Keypair,
  type rpc,
  SorobanDataBuilder,
  type Transaction,
  xdr,
} from "@stellar/stellar-sdk";
import { accountKey, codeKey, instanceKey } from "../packages/provision/src/health";
import {
  CAP,
  checkDeploy,
  committed,
  contractAddress,
  deploy,
  type Log,
  type Release,
  type Sender,
  type Sent,
  withinCap,
} from "./waybill-deploy";

// A small ledger in memory. No request leaves this file, and the code is a stand-in for the built Wasm.
const wasm = Buffer.from("synthetic waybill code");
const release: Release = { wasm, pin: { ...WAYBILL_PIN, wasmSha256: digest(wasm) } };
const OTHER = Address.contract(Buffer.alloc(32, 7)).toString();

type Reply = "ok" | "lost after landing" | "lost before landing" | "busy" | "fails";

function world() {
  const key = Keypair.random();
  const state = {
    passphrase: WAYBILL_PIN.passphrase as string,
    ledger: 1000,
    time: 1_900_000_000,
    sequence: 40n,
    fee: 12_0000000,
    replies: [] as Reply[],
    config: {} as Partial<Record<"asset" | "verifier" | "policy", string>>,
    faucet: "pays" as "pays" | "pays silently" | "never answers",
    faucetCalls: 0,
    // The log as it was on disk when each transaction was sent.
    onDisk: [] as (Log | undefined)[],
    sent: [] as string[],
    lookups: [] as string[],
    saved: undefined as Log | undefined,
  };
  const entries = new Map<string, rpc.Api.LedgerEntryResult>();
  const landed = new Map<string, "SUCCESS" | "FAILED">();
  const put = (at: xdr.LedgerKey, val: xdr.LedgerEntryData) =>
    entries.set(at.toXdr("hex"), { key: at, val, liveUntilLedgerSeq: undefined });
  const code = (bytes: Uint8Array) =>
    put(
      codeKey(digest(bytes)),
      xdr.LedgerEntryData.contractCode(
        new xdr.ContractCodeEntry({
          ext: xdr.ContractCodeEntryExt.v0(),
          hash: hash(Buffer.from(bytes)),
          code: Buffer.from(bytes),
        }),
      ),
    );
  const instance = (address: string, sha256: string) => {
    const at = instanceKey(address);
    if (at.type !== "contractData") throw Error("Bad key");
    put(
      at,
      xdr.LedgerEntryData.contractData(
        new xdr.ContractDataEntry({
          ext: xdr.ExtensionPoint.v0(),
          contract: at.contractData.contract,
          key: at.contractData.key,
          durability: xdr.ContractDataDurability.persistent,
          val: xdr.ScVal.scvContractInstance(
            new xdr.ScContractInstance({
              executable: xdr.ContractExecutable.contractExecutableWasm(Buffer.from(sha256, "hex")),
              storage: null,
            }),
          ),
        }),
      ),
    );
  };
  const account = () =>
    put(
      accountKey(key.publicKey()),
      xdr.LedgerEntryData.account(
        new xdr.AccountEntry({
          accountId: key.xdrAccountId(),
          balance: 10_000n * 10_000_000n,
          seqNum: state.sequence,
          numSubEntries: 0,
          flags: 0,
          homeDomain: "",
          inflationDest: null,
          thresholds: Buffer.from([1, 0, 0, 0]),
          signers: [],
          ext: xdr.AccountEntryExt.v0(),
        }),
      ),
    );
  instance(WAYBILL_PIN.verifier, "ab".repeat(32));
  instance(WAYBILL_PIN.contract, release.pin.wasmSha256);

  const configValue = () => {
    const c = { ...release.pin, ...state.config };
    return xdr.ScVal.scvMap(
      [
        { name: "asset", val: Address.fromString(c.asset).toScVal() },
        { name: "policy", val: xdr.ScVal.scvBytes(Buffer.from(c.policy, "hex")) },
        { name: "verifier", val: Address.fromString(c.verifier).toScVal() },
      ].map(({ name, val }) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(name), val })),
    );
  };
  const execute = (tx: Transaction, commit: boolean) => {
    const op = tx.operations[0];
    if (op?.type !== "invokeHostFunction") throw Error("Unexpected operation");
    const { func } = op;
    if (func.type === "hostFunctionTypeInvokeContract") return configValue();
    if (func.type === "hostFunctionTypeUploadContractWasm") {
      if (commit) code(func.wasm);
      return xdr.ScVal.scvBytes(hash(func.wasm));
    }
    const address = contractAddress(tx.source);
    if (commit) instance(address, release.pin.wasmSha256);
    return Address.fromString(address).toScVal();
  };
  const server = {
    getNetwork: async () => ({ passphrase: state.passphrase, protocolVersion: 30 }),
    getLatestLedger: async () => ({ sequence: state.ledger, closeTime: String(state.time) }),
    getLedgerEntries: async (...keys: xdr.LedgerKey[]) => ({
      latestLedger: state.ledger,
      entries: keys.flatMap((k) => entries.get(k.toXdr("hex")) ?? []),
    }),
    simulateTransaction: async (tx: Transaction) => ({
      _parsed: true,
      id: "fake",
      latestLedger: state.ledger,
      events: [],
      result: { auth: [], retval: execute(tx, false) },
      transactionData: new SorobanDataBuilder().setResourceFee(state.fee),
      minResourceFee: String(state.fee),
    }),
    sendTransaction: async (tx: Transaction) => {
      const id = Buffer.from(tx.hash()).toString("hex");
      state.sent.push(id);
      state.onDisk.push(structuredClone(state.saved));
      const reply = state.replies.shift() ?? "ok";
      if (reply === "lost before landing") throw Error("no answer");
      if (reply === "busy") return { hash: id, status: "TRY_AGAIN_LATER" };
      if (BigInt(tx.sequence) !== state.sequence + 1n) throw Error("Bad sequence");
      state.sequence++;
      state.ledger++;
      account();
      if (reply !== "fails") execute(tx, true);
      landed.set(id, reply === "fails" ? "FAILED" : "SUCCESS");
      if (reply === "lost after landing") throw Error("no answer");
      return { hash: id, status: "PENDING" };
    },
    getTransaction: async (id: string) => {
      state.lookups.push(id);
      const status = landed.get(id);
      return status
        ? { status, ledger: state.ledger, resultXdr: { feeCharged: BigInt(state.fee) } }
        : {
            status: "NOT_FOUND",
            latestLedger: state.ledger,
            latestLedgerCloseTime: String(state.time),
          };
    },
  } as unknown as Sender;
  const run = (change: Partial<Parameters<typeof deploy>[0]> = {}) =>
    deploy({
      server,
      release,
      key,
      log: structuredClone(state.saved),
      save: (log) => {
        state.saved = structuredClone(log);
      },
      friendbot: async () => {
        state.faucetCalls++;
        if (state.faucet === "never answers") throw Error("no answer");
        account();
        if (state.faucet === "pays silently") throw Error("no answer");
      },
      sleep: async () => {
        state.ledger++;
        state.time += 5;
      },
      ...change,
    });
  return { state, server, run, key, code, instance };
}

test("deploy · uploads, creates and reads the pinned config back", async () => {
  const w = world();
  const { contract, live, log } = await w.run();
  expect(contract).toBe(contractAddress(w.key.publicKey()));
  const { wasmSha256, verifier, policy, asset } = release.pin;
  expect(live).toMatchObject({ found: true, wasmSha256, verifier, policy, asset });
  expect(log.sent.map((s) => [s.step, s.state])).toEqual([
    ["upload", "landed"],
    ["create", "landed"],
  ]);
  // A second run finds the contract and sends nothing.
  expect((await w.run()).contract).toBe(contract);
  expect(w.state.sent).toHaveLength(2);
  expect(w.state.faucetCalls).toBe(1);
});

test("deploy · code that is already on the ledger is not uploaded again", async () => {
  const w = world();
  w.code(wasm);
  expect((await w.run()).log.sent.map((s) => s.step)).toEqual(["create"]);
});

test("guard · any network but Testnet", async () => {
  const w = world();
  w.state.passphrase = "Public Global Stellar Network ; September 2015";
  await expect(w.run()).rejects.toThrow("Expected Stellar Testnet");
  await expect(checkDeploy(w.server, release)).rejects.toThrow("Expected Stellar Testnet");
  expect([w.state.sent.length, w.state.faucetCalls]).toEqual([0, 0]);
});

test("guard · local code, or live code, with another hash", async () => {
  const w = world();
  const wrong = { ...release, wasm: Buffer.from("other code") };
  await expect(w.run({ release: wrong })).rejects.toThrow("not the pinned code");
  await expect(checkDeploy(w.server, wrong)).rejects.toThrow("not the pinned code");
  expect([w.state.sent.length, w.state.faucetCalls]).toEqual([0, 0]);
  w.instance(WAYBILL_PIN.contract, "cd".repeat(32));
  await expect(checkDeploy(w.server, release)).rejects.toThrow("runs other code");
});

test("guard · a config that differs from the pin", async () => {
  for (const change of [{ asset: OTHER }, { verifier: OTHER }, { policy: "11".repeat(32) }]) {
    const w = world();
    w.state.config = change;
    const message = `The ${Object.keys(change)[0]} of contract`;
    await expect(checkDeploy(w.server, release)).rejects.toThrow(message);
    await expect(w.run()).rejects.toThrow(message);
  }
  // A pin that the published rule or Testnet XLM does not give stops before anything is sent.
  for (const change of [{ asset: OTHER }, { policy: "11".repeat(32) }]) {
    const w = world();
    await expect(w.run({ release: { wasm, pin: { ...release.pin, ...change } } })).rejects.toThrow(
      "pinned",
    );
    expect([w.state.sent.length, w.state.faucetCalls]).toEqual([0, 0]);
  }
});

test("guard · 30 XLM for the whole deploy, not for each transaction", async () => {
  const w = world();
  w.state.fee = Number(CAP);
  await expect(w.run()).rejects.toThrow("30 XLM cap");
  await expect(checkDeploy(w.server, release)).rejects.toThrow("30 XLM cap");
  expect(w.state.sent).toHaveLength(0);

  const twice = world();
  twice.state.fee = 16_0000000; // One fits. Two do not.
  await expect(twice.run()).rejects.toThrow("30 XLM cap");
  expect(twice.state.saved?.sent.map((s) => s.step)).toEqual(["upload"]);
  expect(twice.state.sent).toHaveLength(1);

  const sent = (state: Sent["state"], fee?: string) => ({ state, maxFee: "200000000", fee }) as Sent;
  expect(committed([sent("sent"), sent("landed", "5"), sent("failed", "7"), sent("expired")])).toBe(
    200000012n,
  );
  expect(() => withinCap([sent("sent")], 100000000n)).not.toThrow();
  expect(() => withinCap([sent("sent")], 100000001n)).toThrow("30 XLM cap");
});

test("stopping · every hash is in the log before its transaction is sent, and no secret is", async () => {
  const w = world();
  await w.run();
  expect(w.state.sent).toHaveLength(2);
  for (const [i, id] of w.state.sent.entries())
    expect(w.state.onDisk[i]?.sent.at(-1)).toMatchObject({ hash: id, state: "sent" });
  expect(JSON.stringify(w.state.saved)).not.toContain(w.key.secret());
});

test("stopping · a silent answer is looked up, and what landed is not sent again", async () => {
  const w = world();
  w.state.replies = ["lost after landing", "lost after landing"];
  const { log } = await w.run();
  expect(log.sent.map((s) => [s.state, s.answer])).toEqual([
    ["landed", "no answer"],
    ["landed", "no answer"],
  ]);
  expect(w.state.sent).toHaveLength(2);
});

test("stopping · killed right after sending: the next run looks up first", async () => {
  const w = world();
  // The process dies while it waits for the answer to the create.
  const stopped = { ...w.server, getTransaction: () => Promise.reject(Error("down")) } as Sender;
  w.code(wasm);
  await expect(w.run({ server: stopped })).rejects.toThrow("No certain answer yet");
  expect(w.state.saved?.sent[0]?.state).toBe("sent");
  await w.run();
  expect(w.state.lookups[0]).toBe(w.state.sent[0]!);
  expect(w.state.sent).toHaveLength(1);
});

test("stopping · what never landed is sent again only after its time is over", async () => {
  for (const reply of ["lost before landing", "busy"] as const) {
    const w = world();
    w.state.replies = [reply];
    await expect(w.run()).rejects.toThrow("never landed");
    expect(w.state.sent).toHaveLength(1);
    const [first] = w.state.saved!.sent;
    expect(first?.state).toBe("expired");
    expect(w.state.time).toBeGreaterThan(first!.deadline);
    const { log } = await w.run();
    expect(log.sent.map((s) => s.state)).toEqual(["expired", "landed", "landed"]);
  }
});

test("stopping · a used sequence number is never read as proof that nothing landed", async () => {
  for (const reply of ["fails", "lost after landing"] as const) {
    const w = world();
    w.code(wasm);
    w.state.replies = [reply];
    // This node has forgotten the transaction, but the account shows that it was used.
    const forgetful = {
      ...w.server,
      getTransaction: async () => ({
        status: "NOT_FOUND",
        latestLedger: w.state.ledger,
        latestLedgerCloseTime: String(w.state.time),
      }),
    } as unknown as Sender;
    const run = w.run({ server: forgetful });
    if (reply === "fails") await expect(run).rejects.toThrow("No certain answer yet");
    else expect((await run).live.found).toBe(true); // The contract itself is there.
    expect(w.state.saved?.sent.map((s) => s.state)).toEqual([reply === "fails" ? "sent" : "landed"]);
    expect(w.state.sent).toHaveLength(1);
  }
});

test("stopping · a failed transaction ends the run", async () => {
  const w = world();
  w.state.replies = ["fails"];
  await expect(w.run()).rejects.toThrow("failed on Testnet");
  expect(w.state.sent).toHaveLength(1);
});

test("faucet · a lost answer is settled by looking for the account", async () => {
  const w = world();
  w.state.faucet = "pays silently";
  await w.run();
  expect(w.state.faucetCalls).toBe(1);
  const never = world();
  never.state.faucet = "never answers";
  await expect(never.run()).rejects.toThrow("faucet has not paid yet");
  expect(never.state.sent).toHaveLength(0);
});

test("log · a log from another key or other code is refused", async () => {
  const w = world();
  await w.run();
  const log = w.state.saved!;
  await expect(w.run({ key: Keypair.random() })).rejects.toThrow("another deploy");
  await expect(w.run({ log: { ...log, wasmSha256: "00" } })).rejects.toThrow("another deploy");
  expect(w.state.sent).toHaveLength(2);
});
