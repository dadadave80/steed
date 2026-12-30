// SPDX-License-Identifier: Apache-2.0
// One waybill on the ledger, against a scripted RPC. Nothing here reaches a network.
import { expect, test } from "bun:test";
import { rawDigest } from "@steed/schema";
import {
  grid,
  heldHalf,
  keySigner,
  readHalf,
  recordContext,
  recordMessage,
  waybillChain,
  waybillId,
} from "@steed/sdk/waybill";
import {
  type Act,
  type Filing,
  type Signer,
  WAYBILL_PIN,
  type Waybill,
  type WaybillTerms,
} from "@steed/sdk/waybill-types";
import {
  Address,
  hash,
  Keypair,
  nativeToScVal,
  SorobanDataBuilder,
  StrKey,
  scValToNative,
  type Transaction,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import { waybillABI } from "../src/waybill-spec";
import v from "./fixtures/shipment-vectors.json";

const XLM = 10_000_000n;
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");
const termsOf = (t: (typeof v.trips)[number]["terms"]): WaybillTerms => ({
  ...t,
  pickup_fee: BigInt(t.pickup_fee),
  delivery_fee: BigInt(t.delivery_fee),
  bonus: BigInt(t.bonus),
  pickup_by: BigInt(t.pickup_by),
  deliver_by: BigInt(t.deliver_by),
});
const udt = (name: string) => xdr.ScSpecTypeDef.scSpecTypeUdt(new xdr.ScSpecTypeUdt({ name }));
const fill = (n: number) => n.toString(16).padStart(2, "0").repeat(32);

// The judged fixture's cold case, contracts/waybill/fixtures/proofs.json.
const judged = {
  id: "ba86ed2d5f1f03bacb299dd27b56d750bd304a7ffbc8c9af6a3b84b8404fdbdd",
  root: "2b05080b88adacb781c1ba98ae3cf82d74e9971e213e9880604163810c2a2e87",
  first: 1800000100,
  step: 180000,
  message:
    "73746565642f77617962696c6c2f7265636f72642f31ba86ed2d5f1f03bacb299dd27b56d750bd304a7ffbc8c9af6a3b84b8404fdbdd2b05080b88adacb781c1ba98ae3cf82d74e9971e213e9880604163810c2a2e87000000006b49d264000000000002bf20",
  context: "fe6a37b15cf46ab9403367ecdd7b5813d65885964c05dd914dca714df91df2dc",
};
// A transaction that failed on Testnet with the contract's 307: its own last diagnostic event, unchanged.
const REAL_307 =
  "AAAAAAAAAAAAAAAAAAAAAgAAAAAAAAACAAAADwAAAA5ob3N0X2ZuX2ZhaWxlZAAAAAAAAgAAAAAAAAEzAAAAAQ==";

type Call = { method: string; params: Record<string, unknown> };
type Reply = unknown;
type Script = Partial<Record<string, (params: never) => Reply | Promise<Reply>>>;
const rpcError = (code: number, message = "scripted") => ({ rpcError: { code, message } });
const dataKey = (contract: string, key: xdr.ScVal) =>
  xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(contract).toScAddress(),
      key,
      durability: xdr.ContractDataDurability.persistent,
    }),
  ).toXdr("base64");
const waybillKey = (contract: string, id: string) =>
  dataKey(
    contract,
    xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Waybill"), xdr.ScVal.scvBytes(rawDigest(id))]),
  );
const instanceKey = (contract: string) => dataKey(contract, xdr.ScVal.scvLedgerKeyContractInstance());
const contractData = (contract: string, key: xdr.ScVal, val: xdr.ScVal) =>
  xdr.LedgerEntryData.contractData(
    new xdr.ContractDataEntry({
      ext: xdr.ExtensionPoint.v0(),
      contract: new Address(contract).toScAddress(),
      key,
      val,
      durability: xdr.ContractDataDurability.persistent,
    }),
  ).toXdr("base64");
function instanceEntry(
  contract: string,
  change: { code?: string; config?: Record<string, unknown>; more?: xdr.ScMapEntry[] } = {},
) {
  const config = {
    asset: WAYBILL_PIN.asset,
    verifier: WAYBILL_PIN.verifier,
    policy: rawDigest(WAYBILL_PIN.policy),
    ...change.config,
  };
  return contractData(
    contract,
    xdr.ScVal.scvLedgerKeyContractInstance(),
    xdr.ScVal.scvContractInstance(
      new xdr.ScContractInstance({
        executable: xdr.ContractExecutable.contractExecutableWasm(
          rawDigest(change.code ?? WAYBILL_PIN.wasmSha256),
        ),
        storage: [
          new xdr.ScMapEntry({
            key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Config")]),
            val: waybillABI.nativeToScVal(config, udt("Config")),
          }),
          ...(change.more ?? []),
        ],
      }),
    ),
  );
}
const STATES = ["Open", "Moving", "Delivered", "Cold", "Warm", "Refunded"];
function waybillEntry(contract: string, w: Waybill) {
  const stored = {
    terms: { ...w.terms, nonce: rawDigest(w.terms.nonce), logger: rawDigest(w.terms.logger) },
    state: STATES.indexOf(w.state),
    picked_at: BigInt(w.picked_at),
    delivered_at: BigInt(w.delivered_at),
    closed_at: BigInt(w.closed_at),
    root: w.root === null ? null : rawDigest(w.root),
  };
  return contractData(
    contract,
    xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Waybill"), xdr.ScVal.scvBytes(rawDigest(w.id))]),
    waybillABI.nativeToScVal(stored, udt("Waybill")),
  );
}
const cursorAt = (ledger: number) =>
  `${String((BigInt(ledger) << 32n) | 0xffffffffn).padStart(19, "0")}-4294967295`;
const failure = (error: xdr.ScError) =>
  new xdr.DiagnosticEvent({
    inSuccessfulContractCall: false,
    event: new xdr.ContractEvent({
      ext: xdr.ExtensionPoint.v0(),
      contractId: null,
      type: xdr.ContractEventType.diagnostic,
      body: xdr.ContractEventBody.v0(
        new xdr.ContractEventV0({
          topics: [xdr.ScVal.scvSymbol("host_fn_failed"), xdr.ScVal.scvError(error)],
          data: xdr.ScVal.scvVoid(),
        }),
      ),
    }),
  }).toXdr("base64");

const invocation = (
  call: xdr.InvokeContractArgs,
  subInvocations: xdr.SorobanAuthorizedInvocation[] = [],
) =>
  new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(call),
    subInvocations,
  });
const calling = (to: string, functionName: string, args: xdr.ScVal[]) =>
  new xdr.InvokeContractArgs({ contractAddress: new Address(to).toScAddress(), functionName, args });
/** The asset contract's transfer, as a company is asked to permit it. */
const transfer = (
  from: string,
  to: string,
  stroops: bigint,
  asset: string = WAYBILL_PIN.asset,
  children: xdr.SorobanAuthorizedInvocation[] = [],
) =>
  invocation(
    calling(asset, "transfer", [
      new Address(from).toScVal(),
      new Address(to).toScVal(),
      nativeToScVal(stroops, { type: "i128" }),
    ]),
    children,
  );
/** named: the newer kind of permission, which names its signer inside what is signed. A C address only has that one. */
const permission = (
  address: string,
  root: xdr.SorobanAuthorizedInvocation,
  nonce = 1n,
  named = address.startsWith("C"),
) => {
  const credentials = new xdr.SorobanAddressCredentials({
    address: new Address(address).toScAddress(),
    nonce,
    signatureExpirationLedger: 0,
    signature: xdr.ScVal.scvVoid(),
  });
  return new xdr.SorobanAuthorizationEntry({
    rootInvocation: root,
    credentials: named
      ? xdr.SorobanCredentials.sorobanCredentialsAddressV2(credentials)
      : xdr.SorobanCredentials.sorobanCredentialsAddress(credentials),
  });
};
type Forge = (
  entries: xdr.SorobanAuthorizationEntry[],
  call: xdr.InvokeContractArgs,
) => xdr.SorobanAuthorizationEntry[];

let serial = 0;
/** A small ledger behind a scripted RPC. A script entry that answers undefined leaves the call to the ledger. */
function world(script: Script = {}, contract: string = WAYBILL_PIN.contract) {
  const calls: Call[] = [];
  const sequences = new Map<string, bigint>();
  const stored = new Map<string, string>([[instanceKey(contract), instanceEntry(contract)]]);
  const sent: Transaction[] = [];
  const landed = new Map<string, { status: string; ledger: number; events?: string[] }>();
  const state = {
    ledger: 6_500_000,
    at: 1_800_000_000,
    /** Addresses whose signature the next calls need. */
    needs: [] as string[],
    /** A node that answers with other permissions than the contract asks for. */
    forge: undefined as Forge | undefined,
    /** Every permission is of the newer kind, as Testnet answers. */
    named: false,
    resourceFee: 617_480n,
    lands: "SUCCESS" as "SUCCESS" | "FAILED" | "NOT_FOUND",
    events: undefined as string[] | undefined,
    waits: 0,
    /** This device's clock, in milliseconds. It moves only when the code waits, or when a script moves it. */
    clock: 0,
    /** The milliseconds the request now on its way was given. */
    patience: 0,
    /** The wallets now being waited for: how long each is given, and a way to let that time pass. */
    wallets: [] as { ms: number; giveUp: () => void }[],
  };
  const stamp = () => ({
    latestLedger: state.ledger,
    latestLedgerCloseTime: String(state.at),
    oldestLedger: state.ledger - 120_959,
    oldestLedgerCloseTime: String(state.at - 604_795),
  });
  const parse = (envelope: unknown) =>
    TransactionBuilder.fromXDR(envelope as string, WAYBILL_PIN.passphrase) as Transaction;
  const ledger: Record<string, (params: Record<string, unknown>) => Reply> = {
    getHealth: () => ({ status: "healthy", ...stamp(), ledgerRetentionWindow: 120_960 }),
    getLedgerEntries({ keys }) {
      const entries = (keys as string[]).flatMap((key) => {
        const parsed = xdr.LedgerKey.fromXdr(key, "base64");
        if (parsed.type === "account") {
          const address = Address.fromScAddress(
            xdr.ScAddress.scAddressTypeAccount(parsed.account.accountId),
          ).toString();
          const sequence = sequences.get(address);
          if (sequence === undefined) return [];
          const entry = xdr.LedgerEntryData.account(
            new xdr.AccountEntry({
              accountId: parsed.account.accountId,
              balance: 100n * XLM,
              seqNum: sequence,
              numSubEntries: 0,
              inflationDest: null,
              flags: 0,
              homeDomain: "",
              thresholds: new Uint8Array(4),
              signers: [],
              ext: xdr.AccountEntryExt.v0(),
            }),
          );
          return [{ key, xdr: entry.toXdr("base64"), lastModifiedLedgerSeq: state.ledger }];
        }
        const found = stored.get(key);
        return found ? [{ key, xdr: found, lastModifiedLedgerSeq: state.ledger }] : [];
      });
      return { entries, latestLedger: state.ledger };
    },
    simulateTransaction({ transaction }) {
      const tx = parse(transaction);
      const op = tx.operations[0]!;
      if (op.type !== "invokeHostFunction" || op.func.type !== "hostFunctionTypeInvokeContract")
        throw Error("not a contract call");
      const call = op.func.invokeContract;
      // An open moves the whole amount from the sponsor to the contract, and the sponsor permits that too.
      const locked = (t: WaybillTerms) =>
        transfer(t.sponsor, contract, t.pickup_fee + t.delivery_fee + t.bonus);
      const rootInvocation = invocation(
        call,
        String(call.functionName) === "open" ? [locked(scValToNative(call.args[0]!))] : [],
      );
      const recorded = state.needs.map((address, n) =>
        address === tx.source
          ? new xdr.SorobanAuthorizationEntry({
              rootInvocation,
              credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
            })
          : permission(address, rootInvocation, BigInt(n + 1), state.named || address.startsWith("C")),
      );
      const auth = (state.forge?.(recorded, call) ?? recorded).map((entry) => entry.toXdr("base64"));
      return {
        transactionData: new SorobanDataBuilder()
          .setResourceFee(state.resourceFee)
          .build()
          .toXdr("base64"),
        minResourceFee: String(state.resourceFee),
        results: [{ auth, xdr: xdr.ScVal.scvVoid().toXdr("base64") }],
        latestLedger: state.ledger,
      };
    },
    sendTransaction({ transaction }) {
      const tx = parse(transaction);
      sent.push(tx);
      const id = hex(tx.hash());
      if (state.lands !== "NOT_FOUND") {
        state.ledger += 1;
        state.at += 5;
        landed.set(id, { status: state.lands, ledger: state.ledger, events: state.events });
        sequences.set(tx.source, BigInt(tx.sequence));
      }
      return { status: "PENDING", hash: id, ...stamp() };
    },
    getEvents: ({ endLedger }) => ({
      events: [],
      cursor: cursorAt(((endLedger as number | undefined) ?? state.ledger + 1) - 1),
      ...stamp(),
    }),
    getTransaction({ hash: id }) {
      const found = landed.get(id as string);
      if (!found) return { status: "NOT_FOUND", txHash: id, ledger: 0, createdAt: "0", ...stamp() };
      return {
        status: found.status,
        txHash: id,
        ledger: found.ledger,
        createdAt: String(state.at),
        diagnosticEventsXdr: found.events,
        ...stamp(),
      };
    },
  };
  const fetch = async (_url: unknown, init?: { body?: unknown }) => {
    const { method, params } = JSON.parse(String(init?.body)) as Call;
    calls.push({ method, params });
    const scripted = await script[method]?.(params as never);
    if (scripted instanceof Response) return scripted;
    const reply = scripted ?? ledger[method]?.(params ?? {});
    if (reply === undefined) throw Error(`unscripted ${method}`);
    const failed = (reply as { rpcError?: unknown }).rpcError;
    return Response.json({ jsonrpc: "2.0", id: 1, ...(failed ? { error: failed } : { result: reply }) });
  };
  const wait = async (ms: number, cancel?: AbortSignal) => {
    // A wait that can be called off is the wait for a wallet. It ends only when a test says so.
    if (cancel) return new Promise<void>((giveUp) => void state.wallets.push({ ms, giveUp }));
    state.waits += 1;
    state.clock += ms;
  };
  const now = () => state.clock;
  const timeout = (ms: number) => {
    state.patience = ms;
    return new AbortController().signal;
  };
  const account = (start = 100n) => {
    const signer = keySigner(Keypair.random().secret());
    sequences.set(signer.address, start);
    return signer;
  };
  const w = {
    chain: waybillChain(`https://rpc.test/${++serial}`, contract, { fetch, wait, now, timeout }),
    contract,
    calls,
    sequences,
    stored,
    sent,
    state,
    ledger,
    account,
    count: (method: string) => calls.filter((call) => call.method === method).length,
  };
  return w;
}

const someTerms = (sponsor: string, carrier: string, giver: string, receiver: string): WaybillTerms => ({
  nonce: fill(1),
  sponsor,
  carrier,
  giver,
  receiver,
  logger: fill(2),
  pickup_fee: 10n * XLM,
  delivery_fee: 50n * XLM,
  bonus: 20n * XLM,
  pickup_by: 1_800_000_600n,
  deliver_by: 1_800_001_200n,
  prove_secs: 300,
});
const filing: Filing = {
  root: judged.root,
  signature: "ab".repeat(64),
  cold: true,
  binding: fill(9),
  proof: "cd".repeat(256),
};
const pickup = (id = fill(3)): Act => ({ kind: "pickup", id });
const invoked = (tx: Transaction) => {
  const op = tx.operations[0]!;
  if (op.type !== "invokeHostFunction" || op.func.type !== "hostFunctionTypeInvokeContract")
    throw Error("not a contract call");
  return { call: op.func.invokeContract, auth: op.auth ?? [] };
};

test("ids_match_the_vectors", () => {
  for (const trip of v.trips)
    expect(waybillId(termsOf(trip.terms), v.contract.address)).toBe(trip.waybill_id);
  expect(waybillId(termsOf(v.trips[0]!.terms), v.contract.address)).toBe(
    "d2b72a875aaa724dbebf07ef2e918cba89c7c8746255f48c9f37898d7a215fa8",
  );
  // The default is the pinned contract, and the contract is inside the id.
  expect(waybillId(termsOf(v.trips[0]!.terms))).toBe(
    waybillId(termsOf(v.trips[0]!.terms), WAYBILL_PIN.contract),
  );
  expect(waybillId(termsOf(v.trips[0]!.terms))).not.toBe(v.trips[0]!.waybill_id);
  expect(() => waybillId({ ...termsOf(v.trips[0]!.terms), nonce: "00" })).toThrow();
});

test("the record's bytes are the ones the contract checks", () => {
  expect(grid(1800000100, 1800002800)).toEqual({ first: judged.first, step: judged.step });
  // 29 seconds in 15 gaps: the contract rounds the step down.
  expect(grid(1800000100, 1800000129)).toEqual({ first: 1800000100, step: 1933 });
  const message = recordMessage(judged.id, judged.root, judged.first, judged.step);
  expect(message).toBeInstanceOf(Uint8Array);
  expect(hex(message)).toBe(judged.message);
  expect(message.length).toBe(102);
  expect(recordContext(judged.id, judged.root, judged.first, judged.step)).toBe(judged.context);
  expect(recordContext(judged.id, judged.root, judged.first, judged.step)).toBe(hex(hash(message)));
  expect(() => recordMessage(judged.id, "12", judged.first, judged.step)).toThrow();
});

test("a key signer signs a message, a permission and a transaction", async () => {
  const pair = Keypair.random();
  const signer = keySigner(pair.secret());
  expect(signer.address).toBe(pair.publicKey());
  expect(keySigner(fill(5)).address).toBe(Keypair.fromRawEd25519Seed(rawDigest(fill(5))).publicKey());
  const said = Buffer.from(await signer.message("Steed stop report 1"), "base64");
  expect(pair.verifyMessage("Steed stop report 1", said)).toBe(true);
  const preimage = Buffer.from("any permission bytes");
  const allowed = Buffer.from(await signer.authorize(preimage.toString("base64")), "base64");
  expect(allowed.length).toBe(64);
  expect(pair.verify(hash(preimage), allowed)).toBe(true);
  const w = world();
  const payer = w.account();
  w.state.needs = [payer.address];
  expect((await w.chain.send(pickup(), { payer, signers: [] })).kind).toBe("ok");
  const tx = w.sent[0]!;
  expect(Keypair.fromPublicKey(payer.address).verify(tx.hash(), tx.signatures[0]!.signature)).toBe(true);
});

test("a call that lands answers with its hash, ledger and time", async () => {
  const w = world();
  const [carrier, giver] = [w.account(41n), w.account()];
  w.state.needs = [giver.address, carrier.address];
  const answer = await w.chain.send(pickup(), { payer: carrier, signers: [giver] });
  const tx = w.sent[0]!;
  expect(answer).toEqual({
    kind: "ok",
    value: { hash: hex(tx.hash()), ledger: 6_500_001, at: 1_800_000_005 },
  });
  expect(w.sent.length).toBe(1);
  expect(tx.source).toBe(carrier.address);
  expect(tx.sequence).toBe("42");
  expect(tx.networkPassphrase).toBe(WAYBILL_PIN.passphrase);
  // The last moment it can land comes from the ledger's clock, not from this device.
  expect(Number(tx.timeBounds?.maxTime)).toBeGreaterThan(1_800_000_000);
  expect(Number(tx.timeBounds?.maxTime)).toBeLessThanOrEqual(1_800_000_000 + 600);
  const op = invoked(tx);
  expect(Address.fromScAddress(op.call.contractAddress).toString()).toBe(w.contract);
  expect(String(op.call.functionName)).toBe("pickup");
  expect(op.call.args.map((arg) => arg.toXdr("hex"))).toEqual(
    waybillABI.funcArgsToScVals("pickup", { id: rawDigest(fill(3)) }).map((arg) => arg.toXdr("hex")),
  );
  // The giver signed its own permission. The carrier's is covered by the transaction it signed.
  const kinds = op.auth.map((entry) => entry.credentials.type);
  expect(kinds).toEqual(["sorobanCredentialsAddress", "sorobanCredentialsSourceAccount"]);
  const signed = op.auth[0]!.credentials;
  if (signed.type !== "sorobanCredentialsAddress") throw Error("no address credentials");
  expect(signed.address.signature.type).toBe("scvVec");
  expect(signed.address.signatureExpirationLedger).toBe(6_500_100);
  // Once to record who must sign, once more with the signatures in place.
  const asked = w.calls.filter((call) => call.method === "simulateTransaction");
  expect(asked.map((c) => c.params.authMode)).toEqual([undefined, "enforce"]);
  // Both ask for permissions that name their signer.
  expect(asked.map((c) => c.params.useUpgradedAuth)).toEqual([true, true]);
});

test("every call is built as the contract takes it", async () => {
  const w = world();
  const payer = w.account();
  const terms = someTerms(payer.address, w.account().address, w.account().address, w.account().address);
  w.state.needs = [payer.address];
  const acts: Act[] = [
    { kind: "open", terms },
    { kind: "deliver", id: fill(3) },
    { kind: "refund", id: fill(3) },
    { kind: "prove", id: fill(3), ...filing },
  ];
  for (const act of acts) expect((await w.chain.send(act, { payer, signers: [] })).kind).toBe("ok");
  const built = w.sent.map((tx) => invoked(tx).call);
  expect(built.map((call) => String(call.functionName))).toEqual(["open", "deliver", "refund", "prove"]);
  expect(built[0]!.args[0]!.toXdr("hex")).toBe(
    waybillABI
      .funcArgsToScVals("open", {
        terms: { ...terms, nonce: rawDigest(terms.nonce), logger: rawDigest(terms.logger) },
      })[0]!
      .toXdr("hex"),
  );
  expect(built[3]!.args.map((arg) => arg.toXdr("hex"))).toEqual(
    waybillABI
      .funcArgsToScVals("prove", {
        id: rawDigest(fill(3)),
        record: { root: rawDigest(filing.root), signature: Buffer.from(filing.signature, "hex") },
        cold: true,
        binding: rawDigest(filing.binding),
        proof: {
          a: Buffer.from("cd".repeat(64), "hex"),
          b: Buffer.from("cd".repeat(128), "hex"),
          c: Buffer.from("cd".repeat(64), "hex"),
        },
      })
      .map((arg) => arg.toXdr("hex")),
  );
  // A filing of the wrong size is stopped here. Nothing is asked of the ledger.
  const before = w.calls.length;
  expect(
    await w.chain.send({ kind: "prove", id: fill(3), ...filing, proof: "cd" }, { payer, signers: [] }),
  ).toEqual({ kind: "failed", why: "other" });
  expect(await w.chain.send({ kind: "deliver", id: "zz" }, { payer, signers: [] })).toEqual({
    kind: "failed",
    why: "other",
  });
  expect(w.calls.length).toBe(before);
});

test("silence_is_never_refused", async () => {
  const timeout = () => {
    throw new DOMException("The operation timed out.", "TimeoutError");
  };
  const quiet: [Script[string], unknown][] = [
    [timeout, { kind: "silent", why: "timeout" }],
    [() => new Response("upstream", { status: 500 }), { kind: "silent", why: "down" }],
    [() => rpcError(-32004), { kind: "silent", why: "busy" }],
    [
      () => {
        throw new TypeError("fetch failed");
      },
      { kind: "silent", why: "down" },
    ],
    [() => new Response("<html>", { status: 200 }), { kind: "silent", why: "down" }],
    [() => rpcError(-32603, "internal"), { kind: "silent", why: "down" }],
  ];
  for (const [answer, expected] of quiet) {
    // Asking, sending, reading and searching: none of them may turn silence into a refusal or a failure.
    const asked = world({ simulateTransaction: answer });
    const payer = asked.account();
    expect(await asked.chain.ask({ kind: "refund", id: fill(3) })).toEqual(expected as never);
    expect(await asked.chain.send(pickup(), { payer, signers: [] })).toEqual(expected as never);
    expect(asked.sent.length).toBe(0);
    const read = world({ getLedgerEntries: answer, getHealth: answer, getEvents: answer });
    expect(await read.chain.read([fill(3)])).toEqual(expected as never);
    expect(await read.chain.time()).toEqual(expected as never);
    expect(await read.chain.opened(payer.address)).toEqual(expected as never);
    expect(await read.chain.send(pickup(), { payer, signers: [] })).toEqual(expected as never);
  }
  // A send whose answer has a status nobody knows may have landed. It is silent with its hash, not a failure.
  let offered = "";
  const odd = world({
    sendTransaction({ transaction }: { transaction: string }) {
      offered = hex(TransactionBuilder.fromXDR(transaction, WAYBILL_PIN.passphrase).hash());
      return { status: "SOMETHING_NEW", hash: offered };
    },
  });
  expect(await odd.chain.send(pickup(), { payer: odd.account(), signers: [] })).toEqual({
    kind: "silent",
    why: "down",
    hash: offered,
  });
  expect(offered).toMatch(/^[a-f0-9]{64}$/);
  expect(odd.count("sendTransaction")).toBe(1);
  // Busy is tried again before it is given up, and a late answer is a real answer.
  const busy = world({ simulateTransaction: () => rpcError(-32004) });
  await busy.chain.ask({ kind: "refund", id: fill(3) });
  expect(busy.count("simulateTransaction")).toBeGreaterThan(3);
  expect(busy.state.waits).toBe(busy.count("simulateTransaction") - 1);
  let tries = 0;
  const late = world({ simulateTransaction: () => (tries++ < 2 ? rpcError(-32004) : undefined) });
  expect((await late.chain.ask({ kind: "refund", id: fill(3) })).kind).toBe("ok");

  // Only the contract's own seven codes are a refusal, asked or sent.
  for (const code of [301, 302, 303, 304, 305, 306, 307] as const) {
    const refusing = world({
      simulateTransaction: () => ({
        error: `HostError: Error(Contract, #${code})`,
        latestLedger: 6_500_000,
      }),
    });
    const payer = refusing.account();
    expect(await refusing.chain.ask({ kind: "prove", id: fill(3), ...filing })).toEqual({
      kind: "refused",
      code,
    });
    expect(await refusing.chain.send(pickup(), { payer, signers: [] })).toEqual({
      kind: "refused",
      code,
    });
    expect(refusing.sent.length).toBe(0);
  }
  // The ledger can refuse a call that was fine when it was asked.
  const raced = world();
  const payer = raced.account();
  raced.state.needs = [payer.address];
  raced.state.lands = "FAILED";
  raced.state.events = [failure(xdr.ScError.sceContract(304))];
  expect(await raced.chain.send(pickup(), { payer, signers: [] })).toEqual({
    kind: "refused",
    code: 304,
  });
  raced.state.events = [
    "AAAAAAAAAAAAAAAAAAAAAgAAAAAAAAACAAAADwAAAAxjb3JlX21ldHJpY3MAAAAPAAAACnJlYWRfZW50cnkAAAAAAAUAAAAAAAAACA==",
    REAL_307,
  ];
  expect(await raced.chain.send(pickup(), { payer, signers: [] })).toEqual({
    kind: "refused",
    code: 307,
  });
});

test("a_closed_wallet_is_not_an_outage", async () => {
  const w = world();
  const [carrier, giver] = [w.account(), w.account()];
  w.state.needs = [giver.address, carrier.address];
  const no = async (): Promise<string> => {
    throw Error("The user closed the wallet");
  };
  const by = (payer: Signer, ...signers: Signer[]) => ({ payer, signers });
  // A wallet that says no, as the payer or as the other signer.
  expect(await w.chain.send(pickup(), by({ ...carrier, transaction: no }, giver))).toEqual({
    kind: "failed",
    why: "wallet",
  });
  expect(await w.chain.send(pickup(), by(carrier, { ...giver, authorize: no }))).toEqual({
    kind: "failed",
    why: "wallet",
  });
  // A missing signature: nobody here can sign for the giver, a wallet hands the transaction back unsigned,
  // a wallet signs something else, or signs as someone else.
  expect(await w.chain.send(pickup(), by(carrier))).toEqual({ kind: "failed", why: "signature" });
  const unsigned = { ...carrier, transaction: async (envelope: string) => envelope };
  expect(await w.chain.send(pickup(), by(unsigned, giver))).toEqual({
    kind: "failed",
    why: "signature",
  });
  const other = keySigner(Keypair.random().secret());
  expect(
    await w.chain.send(pickup(), by({ ...carrier, transaction: other.transaction }, giver)),
  ).toEqual({ kind: "failed", why: "signature" });
  expect(await w.chain.send(pickup(), by(carrier, { ...giver, authorize: other.authorize }))).toEqual({
    kind: "failed",
    why: "signature",
  });
  expect(
    await w.chain.send(pickup(), by(carrier, { ...giver, authorize: async () => "not a signature" })),
  ).toEqual({ kind: "failed", why: "signature" });
  // A wallet that signs another transaction than the one it was shown.
  const swapped = world();
  const owner = swapped.account();
  let earlier = "";
  const swapping = {
    ...owner,
    async transaction(envelope: string) {
      earlier ||= await owner.transaction(envelope);
      return earlier;
    },
  };
  expect((await swapped.chain.send(pickup(), by(swapping))).kind).toBe("ok");
  expect(await swapped.chain.send(pickup(), by(swapping))).toEqual({ kind: "failed", why: "signature" });
  expect(swapped.sent.length).toBe(1);
  // An empty account: Stellar holds no such account, so it cannot pay for anything.
  const empty = keySigner(Keypair.random().secret());
  const before = w.count("simulateTransaction");
  expect(await w.chain.send(pickup(), by(empty, giver))).toEqual({ kind: "failed", why: "funds" });
  expect(w.count("simulateTransaction")).toBe(before);
  expect(await w.chain.createAccounts(empty, [giver.address], XLM)).toEqual({
    kind: "failed",
    why: "funds",
  });
  expect(w.sent.length).toBe(0);
  expect(w.count("sendTransaction")).toBe(0);

  // The host's own errors are not the contract's codes. Code 5 is not our State, and nothing is a refusal.
  const hosts: [string, string][] = [
    ["HostError: Error(Budget, ExceededLimit)", "other"],
    ["HostError: Error(Contract, #5)", "other"],
    ["HostError: Error(Storage, #5)", "other"],
    ["HostError: Error(WasmVm, InvalidAction)", "other"],
    ["HostError: Error(Contract, #3041)", "other"],
    ["HostError: Error(Contract, #10)", "funds"],
    ["HostError: Error(Auth, InvalidAction)", "signature"],
    ["HostError: Error(Crypto, InvalidInput)", "signature"],
    ["something nobody has seen before", "other"],
  ];
  for (const [error, why] of hosts) {
    const host = world({ simulateTransaction: () => ({ error, latestLedger: 6_500_000 }) });
    const payer = host.account();
    expect(await host.chain.send(pickup(), by(payer))).toEqual({ kind: "failed", why } as never);
    expect(await host.chain.ask({ kind: "refund", id: fill(3) })).toEqual({
      kind: "failed",
      why,
    } as never);
    expect(host.sent.length).toBe(0);
  }
  // A call that would first have to pay an archived entry back in is not sent.
  const archived = world({
    simulateTransaction: (params: Record<string, unknown>) => ({
      ...(archived.ledger.simulateTransaction!(params) as object),
      restorePreamble: { minResourceFee: "1", transactionData: "AAAA" },
    }),
  });
  expect(await archived.chain.send(pickup(), by(archived.account()))).toEqual({
    kind: "failed",
    why: "other",
  });
  expect(await archived.chain.ask({ kind: "refund", id: fill(3) })).toEqual({
    kind: "failed",
    why: "other",
  });
  expect(archived.count("sendTransaction")).toBe(0);
  // The same when the ledger itself stops the call, or turns the transaction away at the door.
  const stopped = world();
  const payer = stopped.account();
  stopped.state.needs = [payer.address];
  stopped.state.lands = "FAILED";
  for (const [events, why] of [
    [[failure(xdr.ScError.sceBudget(xdr.ScErrorCode.scecExceededLimit))], "other"],
    [[failure(xdr.ScError.sceContract(5))], "other"],
    [[failure(xdr.ScError.sceContract(10))], "funds"],
    [[failure(xdr.ScError.sceCrypto(xdr.ScErrorCode.scecInvalidInput))], "signature"],
    [undefined, "other"],
  ] as const) {
    stopped.state.events = events as string[] | undefined;
    expect(await stopped.chain.send(pickup(), by(payer))).toEqual({ kind: "failed", why } as never);
  }
  for (const [result, why] of [
    ["AAAAAAAAAGT////7AAAAAA==", "other"], // txBadSeq
    ["AAAAAAAAAGT////5AAAAAA==", "funds"], // txInsufficientBalance
    ["AAAAAAAAAGT////6AAAAAA==", "signature"], // txBadAuth
  ] as const) {
    const door = world({
      sendTransaction: () => ({ status: "ERROR", hash: fill(0), errorResultXdr: result }),
    });
    const payer = door.account();
    expect(await door.chain.send(pickup(), by(payer))).toEqual({ kind: "failed", why } as never);
    expect(door.count("getTransaction")).toBe(0);
  }
});

test("a wallet that never answers is given up when its transaction could no longer land", async () => {
  const never = () => new Promise<string>(() => {});
  const soon = () => new Promise((resolve) => setTimeout(resolve, 20));
  for (const stuck of ["payer", "signer"] as const) {
    const w = world();
    const [carrier, giver] = [w.account(), w.account()];
    w.state.needs = [giver.address, carrier.address];
    const first = w.chain.send(pickup(), {
      payer: stuck === "payer" ? { ...carrier, transaction: never } : carrier,
      signers: [stuck === "signer" ? { ...giver, authorize: never } : giver],
    });
    // The payer's next call waits behind the wallet.
    const second = w.chain.send(pickup(fill(4)), { payer: carrier, signers: [giver] });
    await soon();
    const asked = w.state.wallets.length;
    expect(asked).toBe(stuck === "payer" ? 2 : 1);
    expect(w.count("simulateTransaction")).toBe(stuck === "payer" ? 2 : 1);
    // 300 seconds: as long as the transaction could have landed.
    expect(w.state.wallets.at(-1)!.ms).toBe(300_000);
    w.state.wallets.at(-1)!.giveUp();
    expect(await first).toEqual({ kind: "failed", why: "wallet" });
    expect((await second).kind).toBe("ok");
    expect(w.sent.length).toBe(1);
    // A wallet that answered is not failed later, when its time is up.
    for (const wallet of w.state.wallets) wallet.giveUp();
    await soon();
    expect(w.sent.length).toBe(1);
  }
});

test("silent_after_sending_reads_before_it_sends_again", async () => {
  // The status never arrives. The call may have landed, so the answer carries its hash and is not a failure.
  const w = world();
  const payer = w.account();
  w.state.needs = [payer.address];
  w.state.lands = "NOT_FOUND";
  const lost = await w.chain.send(pickup(), { payer, signers: [] });
  expect(lost).toEqual({ kind: "silent", why: "timeout", hash: hex(w.sent[0]!.hash()) });
  expect(w.count("sendTransaction")).toBe(1);
  expect(w.count("getTransaction")).toBeGreaterThan(30);
  // Nothing was sent a second time, and the account is free for the next call.
  w.state.lands = "SUCCESS";
  expect((await w.chain.send(pickup(), { payer, signers: [] })).kind).toBe("ok");
  expect(w.sent.length).toBe(2);

  // The request to send got no answer at all. It may still have arrived.
  let seen = "";
  const cut = world({
    sendTransaction({ transaction }: { transaction: string }) {
      seen = hex(TransactionBuilder.fromXDR(transaction, WAYBILL_PIN.passphrase).hash());
      throw new DOMException("The operation timed out.", "TimeoutError");
    },
  });
  const second = cut.account();
  expect(await cut.chain.send(pickup(), { payer: second, signers: [] })).toEqual({
    kind: "silent",
    why: "timeout",
    hash: seen,
  });
  expect(seen).toMatch(/^[a-f0-9]{64}$/);
  expect(cut.count("sendTransaction")).toBe(1);

  // Status lookups that fail are tried again, and a late status still counts.
  let lookups = 0;
  const flaky = world({
    getTransaction: () => (lookups++ < 3 ? new Response("", { status: 502 }) : undefined),
  });
  const third = flaky.account();
  expect((await flaky.chain.send(pickup(), { payer: third, signers: [] })).kind).toBe("ok");

  // A node too busy to take it: the same transaction is offered again, never a new one.
  const full = world({ sendTransaction: () => ({ status: "TRY_AGAIN_LATER", hash: fill(0) }) });
  const fourth = full.account();
  const answer = await full.chain.send(pickup(), { payer: fourth, signers: [] });
  expect(answer.kind === "silent" && answer.why).toBe("busy");
  expect(answer.kind === "silent" && answer.hash).toMatch(/^[a-f0-9]{64}$/);
  const offered = full.calls.filter((call) => call.method === "sendTransaction");
  expect(offered.length).toBeGreaterThan(1);
  expect(new Set(offered.map((call) => call.params.transaction)).size).toBe(1);
});

test("the wait after a send is one minute, however slowly the node answers", async () => {
  const hang = (w: ReturnType<typeof world>) => {
    w.state.clock += w.state.patience;
    throw new DOMException("The operation timed out.", "TimeoutError");
  };
  // Every lookup hangs until its own timeout.
  const given: number[] = [];
  const script: Script = {
    getTransaction() {
      given.push(hung.state.patience);
      return hang(hung);
    },
  };
  const hung = world(script);
  const payer = hung.account();
  const lost = await hung.chain.send(pickup(), { payer, signers: [] });
  expect(lost).toEqual({ kind: "silent", why: "timeout", hash: hex(hung.sent[0]!.hash()) });
  expect(hung.state.clock).toBeGreaterThanOrEqual(60_000);
  expect(hung.state.clock).toBeLessThanOrEqual(61_000);
  // The last lookup was given only the time that was left.
  expect(given).toEqual([12_000, 12_000, 12_000, 12_000, 9_500]);
  // The payer's next call then starts.
  script.getTransaction = undefined;
  expect((await hung.chain.send(pickup(), { payer, signers: [] })).kind).toBe("ok");
  expect(hung.sent.length).toBe(2);

  // A node that answers every lookup with busy, or with an error, or never finds the transaction.
  for (const lookup of [
    () => rpcError(-32004),
    () => new Response("", { status: 502 }),
    () => undefined,
  ]) {
    const w = world({ getTransaction: lookup });
    w.state.lands = "NOT_FOUND";
    const answer = await w.chain.send(pickup(), { payer: w.account(), signers: [] });
    expect(answer).toEqual({ kind: "silent", why: "timeout", hash: hex(w.sent[0]!.hash()) });
    expect(w.state.clock).toBeGreaterThanOrEqual(60_000);
    expect(w.state.clock).toBeLessThanOrEqual(61_000);
  }
  // A busy node that takes ten seconds to say so each time the transaction is offered.
  const slow = world({
    sendTransaction() {
      slow.state.clock += 10_000;
      return { status: "TRY_AGAIN_LATER", hash: fill(0) };
    },
  });
  const offered = await slow.chain.send(pickup(), { payer: slow.account(), signers: [] });
  expect(offered.kind === "silent" && [offered.why, offered.hash?.length]).toEqual(["busy", 64]);
  expect(slow.state.clock).toBeLessThanOrEqual(72_000);
  expect(slow.count("getTransaction")).toBe(0);
  // And one whose every answer to the offer hangs.
  const mute = world({ sendTransaction: () => hang(mute) });
  const unheard = await mute.chain.send(pickup(), { payer: mute.account(), signers: [] });
  expect(unheard.kind === "silent" && [unheard.why, unheard.hash?.length]).toEqual(["timeout", 64]);
  expect(mute.state.clock).toBe(12_000);
});

test("one_account_sends_one_at_a_time", async () => {
  const w = world();
  const payer = w.account(7n);
  w.state.needs = [payer.address];
  const answers = await Promise.all([
    w.chain.send(pickup(fill(3)), { payer, signers: [] }),
    w.chain.send(pickup(fill(4)), { payer, signers: [] }),
    w.chain.send(pickup(fill(5)), { payer, signers: [] }),
  ]);
  expect(answers.map((a) => a.kind)).toEqual(["ok", "ok", "ok"]);
  expect(w.sent.map((tx) => tx.sequence)).toEqual(["8", "9", "10"]);
  expect(w.sent.map((tx) => invoked(tx).call.args[0]!.toXdr("hex").slice(-64))).toEqual([
    fill(3),
    fill(4),
    fill(5),
  ]);
  // The second waits for the first to be on the ledger before it reads the account.
  const order = w.calls.map((call) => call.method);
  expect(order.indexOf("getTransaction")).toBeLessThan(order.lastIndexOf("sendTransaction"));
  expect(order.filter((m) => m === "sendTransaction" || m === "getTransaction").slice(0, 2)).toEqual([
    "sendTransaction",
    "getTransaction",
  ]);

  // Two payers do not wait for each other: the second finishes while the first is still held.
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const source = (envelope: string) =>
    (TransactionBuilder.fromXDR(envelope, WAYBILL_PIN.passphrase) as Transaction).source;
  const slow = world({
    simulateTransaction: ({ transaction }: { transaction: string }) =>
      source(transaction) === payer.address ? held.then(() => undefined) : undefined,
  });
  slow.sequences.set(payer.address, 30n);
  const other = slow.account();
  slow.state.needs = [];
  const first = slow.chain.send(pickup(), { payer, signers: [] });
  expect((await slow.chain.send(pickup(), { payer: other, signers: [] })).kind).toBe("ok");
  expect(slow.sent.map((tx) => tx.source)).toEqual([other.address]);
  // A second chain shares the queue of an account: it asks nothing while the first call is on its way.
  const twin = world();
  twin.sequences.set(payer.address, 50n);
  const second = twin.chain.send(pickup(), { payer, signers: [] });
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(twin.calls.length).toBe(0);
  release();
  expect((await first).kind).toBe("ok");
  expect((await second).kind).toBe("ok");
  expect(slow.sent.map((tx) => tx.source)).toEqual([other.address, payer.address]);
  expect(twin.sent.map((tx) => tx.sequence)).toEqual(["51"]);
});

test("time_uses_getHealth", async () => {
  const w = world();
  expect(await w.chain.time()).toEqual({ kind: "ok", value: { ledger: 6_500_000, at: 1_800_000_000 } });
  expect(w.calls.map((call) => call.method)).toEqual(["getHealth"]);
  // Nothing this file does asks for the latest ledger, which is up to 1.2 MB.
  const payer = w.account();
  w.state.needs = [payer.address];
  await w.chain.send(pickup(), { payer, signers: [] });
  await w.chain.ask({ kind: "refund", id: fill(3) });
  await w.chain.read([fill(3)]);
  await w.chain.opened(payer.address);
  await w.chain.createAccounts(payer, [Keypair.random().publicKey()], XLM);
  const methods = new Set(w.calls.map((call) => call.method));
  expect([...methods].sort()).toEqual([
    "getEvents",
    "getHealth",
    "getLedgerEntries",
    "getTransaction",
    "sendTransaction",
    "simulateTransaction",
  ]);
  const odd = world({ getHealth: () => ({ status: "healthy", latestLedger: "soon" }) });
  expect(await odd.chain.time()).toEqual({ kind: "silent", why: "down" });
});

test("reads_all_waybills_in_one_request", async () => {
  const contract = v.contract.address;
  const w = world({}, contract);
  const [one, two] = [v.trips[0]!, v.trips[1]!];
  const moving: Waybill = {
    id: one.waybill_id,
    terms: termsOf(one.terms),
    state: "Moving",
    picked_at: 1_800_000_050,
    delivered_at: 0,
    closed_at: 0,
    root: null,
  };
  const cold: Waybill = {
    id: two.waybill_id,
    terms: termsOf(two.terms),
    state: "Cold",
    picked_at: 1_800_000_700,
    delivered_at: 1_800_000_800,
    closed_at: 1_800_000_830,
    root: judged.root,
  };
  w.stored.set(waybillKey(contract, moving.id), waybillEntry(contract, moving));
  w.stored.set(waybillKey(contract, cold.id), waybillEntry(contract, cold));
  expect(await w.chain.read([moving.id, fill(7), cold.id])).toEqual({
    kind: "ok",
    value: [moving, null, cold],
  });
  // One request: the contract's own entry and the three waybills.
  expect(w.calls.map((call) => call.method)).toEqual(["getLedgerEntries"]);
  expect(w.calls[0]!.params.keys).toEqual([
    instanceKey(contract),
    waybillKey(contract, moving.id),
    waybillKey(contract, fill(7)),
    waybillKey(contract, cold.id),
  ]);
  expect(await w.chain.read([])).toEqual({ kind: "ok", value: [] });
  expect(await w.chain.read(["not an id"])).toEqual({ kind: "failed", why: "other" });

  // Another contract's code or settings behind the pinned address is not read at all.
  const wrong = [
    { code: fill(8) },
    { config: { verifier: WAYBILL_PIN.asset } },
    { config: { asset: WAYBILL_PIN.verifier } },
    { config: { policy: rawDigest(fill(8)) } },
  ];
  for (const change of wrong) {
    w.stored.set(instanceKey(contract), instanceEntry(contract, change));
    expect(await w.chain.read([moving.id])).toEqual({ kind: "failed", why: "other" });
  }
  // The pinned settings with one more stored value beside them are not the pinned contract.
  const more = [
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Owner")]),
      val: new Address(WAYBILL_PIN.asset).toScVal(),
    }),
  ];
  w.stored.set(instanceKey(contract), instanceEntry(contract, { more }));
  expect(await w.chain.read([moving.id])).toEqual({ kind: "failed", why: "other" });
  w.stored.delete(instanceKey(contract));
  expect(await w.chain.read([moving.id])).toEqual({ kind: "failed", why: "other" });
  // A stored value with one more field than a waybill, or with a field of another width, is not a waybill.
  w.stored.set(instanceKey(contract), instanceEntry(contract));
  const fields = (
    xdr.LedgerEntryData.fromXdr(waybillEntry(contract, moving), "base64") as {
      contractData: { val: { map: xdr.ScMapEntry[] } };
    }
  ).contractData.val.map;
  const wider = [
    ...fields,
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("zz"), val: xdr.ScVal.scvU32(1) }),
  ];
  const other = fields.map((field) =>
    field.key.type === "scvSymbol" && String(field.key.sym) === "state"
      ? new xdr.ScMapEntry({ key: field.key, val: xdr.ScVal.scvU64(1n) })
      : field,
  );
  for (const odd of [wider, other]) {
    w.stored.set(
      waybillKey(contract, moving.id),
      contractData(
        contract,
        xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Waybill"), xdr.ScVal.scvBytes(rawDigest(moving.id))]),
        xdr.ScVal.scvMap(odd),
      ),
    );
    expect(await w.chain.read([moving.id])).toEqual({ kind: "silent", why: "down" });
  }
  // An entry that is not a waybill is not passed on as one.
  w.stored.set(instanceKey(contract), instanceEntry(contract));
  w.stored.set(
    waybillKey(contract, moving.id),
    contractData(
      contract,
      xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Waybill"), xdr.ScVal.scvBytes(rawDigest(moving.id))]),
      xdr.ScVal.scvU32(1),
    ),
  );
  expect(await w.chain.read([moving.id])).toEqual({ kind: "silent", why: "down" });

  // The RPC takes 200 keys a request, and each request carries the contract's own entry: 199 waybills at a time.
  const many = world({}, contract);
  many.stored.set(waybillKey(contract, cold.id), waybillEntry(contract, cold));
  const ids = Array.from({ length: 450 }, (_, n) =>
    n === 430 ? cold.id : n.toString(16).padStart(64, "0"),
  );
  const read = await many.chain.read(ids);
  expect(read.kind === "ok" && read.value.length).toBe(450);
  expect(read.kind === "ok" && read.value.flatMap((found, n) => (found ? [n] : []))).toEqual([430]);
  expect(read.kind === "ok" && read.value[430]).toEqual(cold);
  const asked = many.calls.map((call) => call.params.keys as string[]);
  expect(asked.map((keys) => keys.length)).toEqual([200, 200, 53]);
  expect(asked.every((keys) => keys[0] === instanceKey(contract))).toBe(true);
  expect(new Set(asked.flat()).size).toBe(451);
});

test("opened_reads_every_range", async () => {
  const sponsor = Keypair.random().publicKey();
  const latest = 6_500_000;
  const oldest = latest - 120_959;
  const event = (ledger: number, id: string, contract: string = WAYBILL_PIN.contract) => ({
    type: "contract",
    ledger,
    contractId: contract,
    id: `${String(BigInt(ledger) << 32n).padStart(19, "0")}-0000000001`,
    topic: [
      xdr.ScVal.scvSymbol("opened").toXdr("base64"),
      xdr.ScVal.scvBytes(rawDigest(id)).toXdr("base64"),
      new Address(sponsor).toScVal().toXdr("base64"),
      new Address(sponsor).toScVal().toXdr("base64"),
    ],
    value: xdr.ScVal.scvVoid().toXdr("base64"),
  });
  type Ask = {
    startLedger?: number;
    endLedger?: number;
    pagination: { cursor?: string; limit: number };
  };
  let waiting: (() => void)[] = [];
  let started = 0;
  const firsts: Ask[] = [];
  const later: Ask[] = [];
  const pages = (stuck: boolean) => async (ask: Ask) => {
    if (ask.startLedger !== undefined) {
      firsts.push(ask);
      started += 1;
      // Side by side: nothing is answered until all 13 ranges have been asked for.
      await new Promise<void>((resolve) => {
        waiting.push(resolve);
        if (started === 13) for (const go of waiting) go();
      });
      const last = ask.endLedger! - 1;
      // The third range holds two waybills, one of them on its last ledger.
      if (firsts.indexOf(ask) === 2)
        return {
          events: [event(ask.startLedger + 5, fill(1)), event(last, fill(2))],
          cursor: cursorAt(last),
        };
      // The fifth range answers with an empty page and a cursor that is only half way.
      if (firsts.indexOf(ask) === 4) return { events: [], cursor: cursorAt(ask.startLedger + 4000) };
      return { events: [], cursor: cursorAt(last) };
    }
    later.push(ask);
    const from = Number(BigInt(ask.pagination.cursor!.split("-")[0]!) >> 32n);
    if (stuck) return { events: [], cursor: ask.pagination.cursor };
    // The rest of the fifth range, and one event past its end that belongs to the next range.
    return {
      events: [event(from + 100, fill(3)), event(from + 6500, fill(4))],
      cursor: cursorAt(from + 9000),
    };
  };
  const w = world({ getEvents: pages(false) as never });
  w.state.ledger = latest;
  const answer = await w.chain.opened(sponsor);
  expect(answer).toEqual({ kind: "ok", value: { ids: [fill(1), fill(2), fill(3)], complete: true } });
  expect(firsts.length).toBe(13);
  expect(later.length).toBe(1);
  expect(later[0]!.startLedger).toBeUndefined();
  // The ranges cover every ledger the RPC still keeps, once, in steps of at most 10,000.
  const ranges = firsts
    .map((ask) => [ask.startLedger!, ask.endLedger! - 1] as const)
    .sort((a, b) => a[0] - b[0]);
  expect(ranges[0]![0]).toBeGreaterThanOrEqual(oldest);
  expect(ranges[0]![0]).toBeLessThanOrEqual(oldest + 100);
  expect(ranges.at(-1)![1]).toBe(latest);
  for (const [n, [from, to]] of ranges.entries()) {
    expect(to - from).toBeLessThan(10_000);
    if (n > 0) expect(from).toBe(ranges[n - 1]![1] + 1);
  }
  // It asks only for this shipper's Opened events on the pinned contract.
  const filter = (
    w.calls.find((call) => call.method === "getEvents")!.params.filters as {
      type: string;
      contractIds: string[];
      topics: string[][];
    }[]
  )[0]!;
  expect(filter.type).toBe("contract");
  expect(filter.contractIds).toEqual([WAYBILL_PIN.contract]);
  expect(filter.topics).toEqual([
    [
      xdr.ScVal.scvSymbol("opened").toXdr("base64"),
      "*",
      new Address(sponsor).toScVal().toXdr("base64"),
      "*",
    ],
  ]);

  // A cursor that stops moving before the end: what was found is kept, and the search is not complete.
  [waiting, started, firsts.length, later.length] = [[], 0, 0, 0];
  const stuck = world({ getEvents: pages(true) as never });
  expect(await stuck.chain.opened(sponsor)).toEqual({
    kind: "ok",
    value: { ids: [fill(1), fill(2)], complete: false },
  });
  // A full page that stops on a range's last ledger is not the end of that ledger.
  const full = world({
    getEvents: ({ startLedger, endLedger, pagination }: Ask) =>
      startLedger !== undefined && endLedger === latest + 1
        ? {
            events: Array.from({ length: pagination.limit }, (_, n) => event(latest, fill(n))),
            cursor: `${String(BigInt(latest) << 32n).padStart(19, "0")}-0000000199`,
          }
        : startLedger === undefined
          ? { events: [event(latest, fill(250))], cursor: cursorAt(latest) }
          : undefined,
  });
  const many = await full.chain.opened(sponsor);
  expect(
    many.kind === "ok" && [many.value.ids.length, many.value.ids.at(-1), many.value.complete],
  ).toEqual([201, fill(250), true]);
  // One range that cannot be read: the same.
  let n = 0;
  const broken = world({
    getEvents: () =>
      n++ === 6 ? new Response("", { status: 500 }) : { events: [], cursor: cursorAt(latest) },
  });
  expect(await broken.chain.opened(sponsor)).toEqual({
    kind: "ok",
    value: { ids: [], complete: false },
  });
  // Events from another contract, from a failed call or of another shipper are not this shipper's waybills.
  const elsewhere = new Address(Keypair.random().publicKey()).toScVal().toXdr("base64");
  const foreign = world({
    getEvents: ({ endLedger }: Ask) => ({
      events:
        endLedger === latest + 1
          ? [
              event(latest, fill(5), WAYBILL_PIN.asset),
              { ...event(latest, fill(6)), inSuccessfulContractCall: false },
              // Another shipper's waybill, from a node that did not keep to the filter.
              { ...event(latest, fill(7)), topic: event(latest, fill(7)).topic.with(2, elsewhere) },
            ]
          : [],
      cursor: cursorAt(endLedger! - 1),
    }),
  });
  expect(await foreign.chain.opened(sponsor)).toEqual({
    kind: "ok",
    value: { ids: [], complete: true },
  });
  expect(await w.chain.opened("not an address")).toEqual({ kind: "failed", why: "other" });
});

test("open_has_a_5_xlm_cap", async () => {
  const w = world();
  const payer = w.account();
  const terms = someTerms(payer.address, w.account().address, w.account().address, w.account().address);
  w.state.needs = [payer.address];
  let asked = 0;
  const watched = {
    ...payer,
    transaction(envelope: string) {
      asked += 1;
      return payer.transaction(envelope);
    },
  };
  const open = () => w.chain.send({ kind: "open", terms }, { payer: watched, signers: [] });
  // What the rehearsal paid: 0.06 XLM.
  expect((await open()).kind).toBe("ok");
  expect(w.sent[0]!.fee).toBe(String(617_480 + 10_000));
  // Exactly 5 XLM in all still goes.
  w.state.resourceFee = 5n * XLM - 10_000n;
  expect((await open()).kind).toBe("ok");
  expect(w.sent[1]!.fee).toBe(String(5n * XLM));
  // One stroop more is never shown to the wallet.
  w.state.resourceFee = 5n * XLM - 9_999n;
  expect(await open()).toEqual({ kind: "failed", why: "other" });
  expect(asked).toBe(2);
  expect(w.sent.length).toBe(2);
  // Every other call has a cap of 1 XLM.
  w.state.resourceFee = XLM;
  expect(await w.chain.send(pickup(), { payer: watched, signers: [] })).toEqual({
    kind: "failed",
    why: "other",
  });
  w.state.resourceFee = XLM - 10_000n;
  expect((await w.chain.send(pickup(), { payer: watched, signers: [] })).kind).toBe("ok");
  expect(w.sent.length).toBe(3);
});

test("an open checks the contract it pays into", async () => {
  const w = world();
  const payer = w.account();
  const terms = someTerms(payer.address, w.account().address, w.account().address, w.account().address);
  w.state.needs = [payer.address];
  const open = () => w.chain.send({ kind: "open", terms }, { payer, signers: [] });
  expect((await open()).kind).toBe("ok");
  // The contract's own entry is read in the request that reads the payer's account.
  const reads = w.calls.filter((call) => call.method === "getLedgerEntries");
  expect(reads.length).toBe(1);
  expect((reads[0]!.params.keys as string[]).length).toBe(2);
  expect(reads[0]!.params.keys).toContain(instanceKey(w.contract));
  // Other code or other settings behind the address: no money is sent to it, and nothing is asked or signed.
  const before = [w.count("simulateTransaction"), w.sent.length];
  for (const change of [{ code: fill(8) }, { config: { asset: WAYBILL_PIN.verifier } }]) {
    w.stored.set(instanceKey(w.contract), instanceEntry(w.contract, change));
    expect(await open()).toEqual({ kind: "failed", why: "other" });
  }
  w.stored.delete(instanceKey(w.contract));
  expect(await open()).toEqual({ kind: "failed", why: "other" });
  expect([w.count("simulateTransaction"), w.sent.length]).toEqual(before);
});

test("a proof can be asked first and sent with the limits it was given", async () => {
  const w = world();
  const payer = w.account();
  const prove: Act = { kind: "prove", id: fill(3), ...filing };
  w.state.resourceFee = 18_118n;
  const asked = await w.chain.ask(prove);
  if (asked.kind !== "ok") throw Error("the ask failed");
  expect(xdr.SorobanTransactionData.fromXdr(asked.value.limits, "base64").resourceFee).toBe(18_118n);
  // Asking needs no account and no wallet, and sends nothing.
  expect(w.calls.map((call) => call.method)).toEqual(["simulateTransaction"]);
  const sims = w.count("simulateTransaction");
  expect((await w.chain.send(prove, { payer, signers: [], limits: asked.value.limits })).kind).toBe(
    "ok",
  );
  expect(w.count("simulateTransaction")).toBe(sims);
  expect(w.sent[0]!.fee).toBe(String(18_118 + 10_000));
  expect(String(invoked(w.sent[0]!).call.functionName)).toBe("prove");
  // Limits are never taken on trust: they have the same cap, and a refund is always asked again.
  const greedy = new SorobanDataBuilder().setResourceFee(XLM).build().toXdr("base64");
  expect(await w.chain.send(prove, { payer, signers: [], limits: greedy })).toEqual({
    kind: "failed",
    why: "other",
  });
  expect(await w.chain.send(prove, { payer, signers: [], limits: "not limits" })).toEqual({
    kind: "failed",
    why: "other",
  });
  expect(w.sent.length).toBe(1);
  await w.chain.send(
    { kind: "refund", id: fill(3) },
    { payer, signers: [], limits: asked.value.limits },
  );
  expect(w.count("simulateTransaction")).toBe(sims + 1);
});

test("a refused lie is put on the ledger as a failed transaction", async () => {
  const w = world();
  const payer = w.account();
  const lie: Act = { kind: "prove", id: fill(3), ...filing, cold: false };
  const limits = new SorobanDataBuilder().setResourceFee(18_118n).build().toXdr("base64");
  w.state.lands = "FAILED";
  w.state.events = [REAL_307];
  const recorded = await w.chain.recordRefusal(lie, { payer, limits });
  expect(recorded).toEqual({
    kind: "ok",
    value: { hash: hex(w.sent[0]!.hash()), ledger: 6_500_001, at: 1_800_000_005 },
  });
  // It is sent as it is, with the honest call's limits. Asking first would stop it.
  expect(w.count("simulateTransaction")).toBe(0);
  expect(w.sent[0]!.fee).toBe(String(18_118 + 10_000));
  expect(invoked(w.sent[0]!).call.args[2]!.toXdr("hex")).toBe(xdr.ScVal.scvBool(false).toXdr("hex"));
  // It is a recorded refusal only when the contract itself turned the proof down. A call that came too late,
  // one for a waybill already closed and one that ran out of resources are on the ledger too, and none of them
  // shows a refused lie.
  for (const [events, answer] of [
    [[failure(xdr.ScError.sceContract(305))], { kind: "refused", code: 305 }],
    [[failure(xdr.ScError.sceContract(304))], { kind: "refused", code: 304 }],
    [
      [failure(xdr.ScError.sceBudget(xdr.ScErrorCode.scecExceededLimit))],
      { kind: "failed", why: "other" },
    ],
    [undefined, { kind: "failed", why: "other" }],
  ] as const) {
    w.state.events = events as string[] | undefined;
    expect(await w.chain.recordRefusal(lie, { payer, limits })).toEqual(answer as never);
  }
  // The contract accepted the proof, so it was no lie. The caller reads the waybill to see what it did.
  // Whatever events the node attaches to it, a transaction that succeeded did not refuse anything.
  w.state.lands = "SUCCESS";
  for (const events of [undefined, [REAL_307]]) {
    w.state.events = events;
    expect(await w.chain.recordRefusal(lie, { payer, limits })).toEqual({
      kind: "failed",
      why: "other",
    });
  }
  expect(w.sent.length).toBe(7);
  // Silence is still silence, and only a proof can be recorded this way.
  w.state.lands = "NOT_FOUND";
  const lost = await w.chain.recordRefusal(lie, { payer, limits });
  expect(lost.kind === "silent" && lost.hash).toBe(hex(w.sent[7]!.hash()));
  expect(await w.chain.recordRefusal(pickup(), { payer, limits })).toEqual({
    kind: "failed",
    why: "other",
  });
  expect(w.sent.length).toBe(8);
});

test("a stale node's answer is not believed", async () => {
  const script: Script = {};
  const w = world(script);
  const payer = w.account();
  w.state.needs = [payer.address];
  expect((await w.chain.send(pickup(), { payer, signers: [] })).kind).toBe("ok");
  // The pickup landed in ledger 6,500,001. A node still on 6,500,000 says the box was never picked up.
  const old = { error: "HostError: Error(Contract, #304)", latestLedger: 6_500_000 };
  let behind = 2;
  script.simulateTransaction = () => (behind-- > 0 ? old : undefined);
  expect((await w.chain.send({ kind: "deliver", id: fill(3) }, { payer, signers: [] })).kind).toBe("ok");
  expect(behind).toBe(-1);
  // A node that never catches up is silence. It is not a refusal.
  script.simulateTransaction = () => old;
  expect(await w.chain.send({ kind: "deliver", id: fill(3) }, { payer, signers: [] })).toEqual({
    kind: "silent",
    why: "busy",
  });
  expect(await w.chain.ask({ kind: "refund", id: fill(3) })).toEqual({ kind: "silent", why: "busy" });
  expect(w.sent.length).toBe(2);
  // Reads wait for it too.
  script.getLedgerEntries = () => ({ entries: [], latestLedger: 6_500_001 });
  expect(await w.chain.read([fill(3)])).toEqual({ kind: "silent", why: "busy" });
  script.getHealth = () => ({
    status: "healthy",
    latestLedger: 6_500_000,
    latestLedgerCloseTime: "1800000000",
  });
  expect(await w.chain.time()).toEqual({ kind: "silent", why: "busy" });
  // After a reload, or when the other company acted from another device, this page has sent nothing. It has
  // read the ledger at 6,500,010, by its clock or by a waybill. A node one ledger behind that is not believed.
  for (const look of ["time", "read"] as const) {
    const seen: Script = {};
    const reader = world(seen);
    reader.state.ledger = 6_500_010;
    expect((await (look === "time" ? reader.chain.time() : reader.chain.read([fill(3)]))).kind).toBe(
      "ok",
    );
    const before = { error: "HostError: Error(Contract, #304)", latestLedger: 6_500_009 };
    let lagging = 2;
    seen.simulateTransaction = () => (lagging-- > 0 ? before : undefined);
    expect((await reader.chain.ask({ kind: "refund", id: fill(3) })).kind).toBe("ok");
    expect(lagging).toBe(-1);
    seen.simulateTransaction = () => before;
    const asked = reader.count("simulateTransaction");
    expect(await reader.chain.ask({ kind: "refund", id: fill(3) })).toEqual({
      kind: "silent",
      why: "busy",
    });
    expect(reader.count("simulateTransaction")).toBeGreaterThan(asked + 5);
    expect(
      await reader.chain.send(
        { kind: "deliver", id: fill(3) },
        { payer: reader.account(), signers: [] },
      ),
    ).toEqual({ kind: "silent", why: "busy" });
    expect(reader.sent.length).toBe(0);
  }
  // A chain that never saw that ledger has no reason to doubt the node.
  const stranger = world({ simulateTransaction: () => old });
  expect(await stranger.chain.ask({ kind: "refund", id: fill(3) })).toEqual({
    kind: "refused",
    code: 304,
  });
});

// Never sign what the node made up. A node answers the first simulation with permissions, and a company signs
// only the ones the frozen contract asks for. In every case below no key is asked and nothing is sent.
function scene(script: Script = {}) {
  const w = world(script);
  const watched = (signer: Signer) => {
    const asked = { authorize: 0, transaction: 0 };
    const watching: Signer = {
      ...signer,
      authorize(preimage) {
        asked.authorize += 1;
        return signer.authorize(preimage);
      },
      transaction(envelope) {
        asked.transaction += 1;
        return signer.transaction(envelope);
      },
    };
    return { signer: watching, asked, address: signer.address };
  };
  const [carrier, giver, sponsor] = [watched(w.account()), watched(w.account()), watched(w.account())];
  const terms = someTerms(sponsor.address, carrier.address, giver.address, w.account().address);
  const open: Act = { kind: "open", terms };
  return {
    w,
    carrier,
    giver,
    sponsor,
    stranger: Keypair.random().publicKey(),
    total: terms.pickup_fee + terms.delivery_fee + terms.bonus,
    /** The giver and the carrier sign a pickup. The carrier pays for it. */
    pickup() {
      w.state.needs = [giver.address, carrier.address];
      return w.chain.send(pickup(), { payer: carrier.signer, signers: [giver.signer] });
    },
    /** The sponsor signs an open that another account pays for. */
    open() {
      w.state.needs = [sponsor.address];
      return w.chain.send(open, { payer: carrier.signer, signers: [sponsor.signer] });
    },
    /** The sponsor pays for its own open. Its permission is covered by the transaction it signs. */
    own() {
      w.state.needs = [sponsor.address];
      return w.chain.send(open, { payer: sponsor.signer, signers: [] });
    },
    untouched() {
      expect([carrier.asked, giver.asked, sponsor.asked]).toEqual(
        Array(3).fill({ authorize: 0, transaction: 0 }),
      );
      expect(w.sent.length).toBe(0);
      expect(w.count("sendTransaction")).toBe(0);
      // The first answer was the last thing asked of the node: no permission went back to it.
      expect(w.count("simulateTransaction")).toBe(1);
    },
  };
}
type Scene = ReturnType<typeof scene>;
const rerooted =
  (root: (call: xdr.InvokeContractArgs) => xdr.SorobanAuthorizedInvocation): Forge =>
  (entries, call) =>
    entries.map(
      (entry) =>
        new xdr.SorobanAuthorizationEntry({
          credentials: entry.credentials,
          rootInvocation: root(call),
        }),
    );
const LOOT = 999n * XLM;
const forgeries: [string, "pickup" | "open" | "own", (s: Scene) => Forge][] = [
  [
    "a changed function",
    "pickup",
    (s) => rerooted((call) => invocation(calling(s.w.contract, "refund", call.args))),
  ],
  [
    "a changed argument",
    "pickup",
    (s) =>
      rerooted(() =>
        invocation(
          calling(
            s.w.contract,
            "pickup",
            waybillABI.funcArgsToScVals("pickup", { id: rawDigest(fill(4)) }),
          ),
        ),
      ),
  ],
  [
    "a larger transfer",
    "open",
    (s) =>
      rerooted((call) => invocation(call, [transfer(s.sponsor.address, s.w.contract, s.total + 1n)])),
  ],
  [
    "another destination",
    "open",
    (s) => rerooted((call) => invocation(call, [transfer(s.sponsor.address, s.stranger, s.total)])),
  ],
  [
    "an extra sub-invocation",
    "pickup",
    (s) => rerooted((call) => invocation(call, [transfer(s.giver.address, s.stranger, LOOT)])),
  ],
  [
    "a second entry for one address",
    "pickup",
    (s) => (entries) => [...entries, permission(s.giver.address, entries[0]!.rootInvocation, 9n)],
  ],
  [
    "a foreign address",
    "pickup",
    (s) => (entries) => [...entries, permission(s.stranger, entries[0]!.rootInvocation, 9n)],
  ],
  // The same call on another contract, the same transfer of another asset or from another account, an open
  // with no transfer, with two, or with a call inside its transfer.
  [
    "another contract",
    "pickup",
    () => rerooted((call) => invocation(calling(WAYBILL_PIN.verifier, "pickup", call.args))),
  ],
  [
    "another asset",
    "open",
    (s) =>
      rerooted((call) =>
        invocation(call, [transfer(s.sponsor.address, s.w.contract, s.total, WAYBILL_PIN.verifier)]),
      ),
  ],
  [
    "a transfer from another account",
    "open",
    (s) => rerooted((call) => invocation(call, [transfer(s.giver.address, s.w.contract, s.total)])),
  ],
  ["an open with no transfer", "open", () => rerooted((call) => invocation(call))],
  [
    "a second transfer",
    "open",
    (s) =>
      rerooted((call) =>
        invocation(call, [
          transfer(s.sponsor.address, s.w.contract, s.total),
          transfer(s.sponsor.address, s.stranger, LOOT),
        ]),
      ),
  ],
  [
    "a call inside the transfer",
    "open",
    (s) =>
      rerooted((call) =>
        invocation(call, [
          transfer(s.sponsor.address, s.w.contract, s.total, WAYBILL_PIN.asset, [
            transfer(s.sponsor.address, s.stranger, LOOT),
          ]),
        ]),
      ),
  ],
  // The payer's own permission is covered by the transaction it signs, so it is compared in the same way.
  [
    "a transfer in the payer's own permission",
    "pickup",
    (s) => (entries, call) =>
      entries.map((entry) =>
        entry.credentials.type === "sorobanCredentialsSourceAccount"
          ? new xdr.SorobanAuthorizationEntry({
              credentials: entry.credentials,
              rootInvocation: invocation(call, [transfer(s.carrier.address, s.stranger, LOOT)]),
            })
          : entry,
      ),
  ],
  [
    "a larger transfer in the payer's own permission",
    "own",
    (s) =>
      rerooted((call) => invocation(call, [transfer(s.sponsor.address, s.w.contract, s.total + 1n)])),
  ],
  [
    "a second entry for the payer",
    "own",
    (s) => (entries) => [...entries, permission(s.sponsor.address, entries[0]!.rootInvocation, 9n)],
  ],
  [
    "a permission that others may sign for the company",
    "pickup",
    (s) => (entries) =>
      entries.map((entry) =>
        entry.credentials.type === "sorobanCredentialsAddress"
          ? new xdr.SorobanAuthorizationEntry({
              rootInvocation: entry.rootInvocation,
              credentials: xdr.SorobanCredentials.sorobanCredentialsAddressWithDelegates(
                new xdr.SorobanAddressCredentialsWithDelegates({
                  addressCredentials: entry.credentials.address,
                  delegates: [
                    new xdr.SorobanDelegateSignature({
                      address: new Address(s.stranger).toScAddress(),
                      signature: xdr.ScVal.scvVoid(),
                      nestedDelegates: [],
                    }),
                  ],
                }),
              ),
            })
          : entry,
      ),
  ],
];
for (const [name, act, forge] of forgeries)
  test(`never signs ${name}`, async () => {
    const s = scene();
    s.w.state.forge = forge(s);
    expect(await s[act]()).toEqual({ kind: "failed", why: "signature" });
    s.untouched();
  });

test("never signs an expiry far ahead", async () => {
  // The node says the ledger is at 4,000,000,000 when it is asked what the call would do.
  for (const act of ["pickup", "open"] as const) {
    const far: { s?: Scene } = {};
    far.s = scene({
      simulateTransaction: (params: Record<string, unknown>) => ({
        ...(far.s!.w.ledger.simulateTransaction!(params) as object),
        latestLedger: 4_000_000_000,
      }),
    });
    expect(await far.s[act]()).toEqual({ kind: "failed", why: "signature" });
    far.s.untouched();
    // A node that has claimed such a ledger is behind it ever after, and is not believed again.
    expect(await far.s.w.chain.time()).toEqual({ kind: "silent", why: "busy" });
  }
});

test("signs the call the contract asks for, until 100 ledgers after the ledger's own clock", async () => {
  const expiry = (tx: Transaction) =>
    invoked(tx).auth.flatMap((entry) =>
      entry.credentials.type === "sorobanCredentialsAddress"
        ? [entry.credentials.address.signatureExpirationLedger]
        : [],
    );
  // A node a few ledgers on when it answers the simulation does not move the expiry.
  const ahead: { s?: Scene } = {};
  ahead.s = scene({
    simulateTransaction: (params: Record<string, unknown>) => ({
      ...(ahead.s!.w.ledger.simulateTransaction!(params) as object),
      latestLedger: 6_500_003,
    }),
  });
  for (const s of [scene(), ahead.s]) {
    expect((await s.pickup()).kind).toBe("ok");
    expect([s.giver.asked, s.carrier.asked]).toEqual([
      { authorize: 1, transaction: 0 },
      { authorize: 0, transaction: 1 },
    ]);
    expect(expiry(s.w.sent[0]!)).toEqual([6_500_100]);
  }
  // Testnet answers with permissions that name their signer inside what is signed. They are signed the same way.
  const named = scene();
  named.w.state.forge = (entries) =>
    entries.map((entry) =>
      entry.credentials.type === "sorobanCredentialsAddress"
        ? new xdr.SorobanAuthorizationEntry({
            rootInvocation: entry.rootInvocation,
            credentials: xdr.SorobanCredentials.sorobanCredentialsAddressV2(entry.credentials.address),
          })
        : entry,
    );
  expect((await named.pickup()).kind).toBe("ok");
  expect(named.giver.asked).toEqual({ authorize: 1, transaction: 0 });
  const kept = invoked(named.w.sent[0]!).auth[0]!.credentials;
  expect(kept.type === "sorobanCredentialsAddressV2" && kept.addressV2.signatureExpirationLedger).toBe(
    6_500_100,
  );
  // An open is signed with the one transfer that locks the money, by a sponsor who pays or one who does not.
  const s = scene();
  expect((await s.open()).kind).toBe("ok");
  expect((await s.own()).kind).toBe("ok");
  expect(s.sponsor.asked).toEqual({ authorize: 1, transaction: 1 });
  const locked = transfer(s.sponsor.address, s.w.contract, 80n * XLM);
  for (const tx of s.w.sent) {
    const { auth, call } = invoked(tx);
    expect(auth.length).toBe(1);
    expect(auth[0]!.rootInvocation.toXdr("base64")).toBe(invocation(call, [locked]).toXdr("base64"));
  }
  expect(invoked(s.w.sent[0]!).auth[0]!.credentials.type).toBe("sorobanCredentialsAddress");
  expect(invoked(s.w.sent[1]!).auth[0]!.credentials.type).toBe("sorobanCredentialsSourceAccount");
});

test("accounts are created in one transaction", async () => {
  const w = world();
  const payer = w.account();
  const fresh = [
    Keypair.random().publicKey(),
    Keypair.random().publicKey(),
    Keypair.random().publicKey(),
  ];
  const answer = await w.chain.createAccounts(payer, fresh, 25n * XLM + 1n);
  expect(answer.kind).toBe("ok");
  expect(w.sent.length).toBe(1);
  expect(w.count("simulateTransaction")).toBe(0);
  const ops = w.sent[0]!.operations;
  expect(ops.map((op) => op.type)).toEqual(["createAccount", "createAccount", "createAccount"]);
  expect(ops.map((op) => op.type === "createAccount" && op.destination)).toEqual(fresh);
  expect(ops.map((op) => op.type === "createAccount" && op.startingBalance)).toEqual(
    Array(3).fill("25.0000001"),
  );
  expect(await w.chain.createAccounts(payer, [], XLM)).toEqual({ kind: "failed", why: "other" });
  expect(await w.chain.createAccounts(payer, ["nobody"], XLM)).toEqual({ kind: "failed", why: "other" });
  expect(await w.chain.createAccounts(payer, fresh, 0n)).toEqual({ kind: "failed", why: "other" });
  expect(w.sent.length).toBe(1);
  w.state.lands = "FAILED";
  expect(await w.chain.createAccounts(payer, fresh, XLM)).toEqual({ kind: "failed", why: "other" });
});

// A company that cannot pay network fees, as a passkey's. Its fees come from another account, and it signs whole
// authorization entries.
const seeded = (w: ReturnType<typeof world>, n: number) => {
  const signer = keySigner(fill(n));
  w.sequences.set(signer.address, 700n);
  return signer;
};
const digestOf = (tx: Transaction) => hex(hash(Buffer.from(tx.toXDR(), "base64")));

test("a call that an ordinary company pays for is the same to the byte as it always was", async () => {
  const w = world();
  const [carrier, giver, sponsor] = [seeded(w, 0x31), seeded(w, 0x32), seeded(w, 0x33)];
  w.state.needs = [giver.address, carrier.address];
  expect((await w.chain.send(pickup(), { payer: carrier, signers: [giver] })).kind).toBe("ok");
  w.state.needs = [sponsor.address];
  const terms = someTerms(sponsor.address, carrier.address, giver.address, giver.address);
  expect((await w.chain.send({ kind: "open", terms }, { payer: sponsor, signers: [] })).kind).toBe("ok");
  w.state.needs = [];
  const prove: Act = { kind: "prove", id: fill(3), ...filing };
  expect((await w.chain.send(prove, { payer: carrier, signers: [] })).kind).toBe("ok");
  // Taken from the code as it was before a company could have another account pay its fees.
  expect(w.sent.map(digestOf)).toEqual([
    "514b1fa7286c903747c7c02826ccdd4263508fc1554ab862ded3bb466fa17e02",
    "5fe53310c425a63e923fada113c34a8ed37953a5312c80f4c18939ccd4f9a7fe",
    "6eb1a2dfcd869b172cca3b8a42dfb80608014e259b0fb67e51a0bf14a30a758a",
  ]);
});

type Sealed = {
  until?: number;
  address?: string;
  root?: xdr.SorobanAuthorizedInvocation;
  empty?: boolean;
};
/** An entry as a passkey's account gives it back: signed, until a ledger. change makes it another one. */
function sealed(text: string, until: number, change: Sealed = {}) {
  const entry = xdr.SorobanAuthorizationEntry.fromXdr(text, "base64");
  if (entry.credentials.type !== "sorobanCredentialsAddressV2") throw Error("not a named entry");
  const { address, nonce } = entry.credentials.addressV2;
  return new xdr.SorobanAuthorizationEntry({
    rootInvocation: change.root ?? entry.rootInvocation,
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddressV2(
      new xdr.SorobanAddressCredentials({
        address: change.address ? new Address(change.address).toScAddress() : address,
        nonce,
        signatureExpirationLedger: change.until ?? until,
        signature: change.empty ? xdr.ScVal.scvVoid() : xdr.ScVal.scvMap([]),
      }),
    ),
  }).toXdr("base64");
}
const never = () => Promise.reject(Error("this company has no such key"));
/** A company with a C address, and the small account that pays its fees. */
function smart(w: ReturnType<typeof world>, n: number) {
  const fees = seeded(w, 0x50 + n);
  const asked = { entries: [] as string[], fees: 0, transactions: 0 };
  const how = { change: undefined as Sealed | undefined, gives: undefined as string | undefined };
  const signer: Signer = {
    address: StrKey.encodeContract(Buffer.alloc(32, 0xc0 + n)),
    message: never,
    authorize: never,
    async feePayer() {
      asked.fees += 1;
      return fees.address;
    },
    async entry(text, until) {
      asked.entries.push(text);
      return how.gives ?? sealed(text, until, how.change);
    },
    transaction(envelope) {
      asked.transactions += 1;
      return fees.transaction(envelope);
    },
  };
  return { signer, asked, how, fees };
}

test("a company with a C address signs its own call, and its fee account pays for it", async () => {
  const w = world();
  const [shipper, carrier] = [smart(w, 1), smart(w, 2)];
  const giver = w.account();
  const terms = someTerms(shipper.signer.address, carrier.signer.address, giver.address, giver.address);
  w.state.needs = [shipper.signer.address];
  const open: Act = { kind: "open", terms };
  expect((await w.chain.send(open, { payer: shipper.signer, signers: [] })).kind).toBe("ok");
  // The money is the company's: the one transfer inside the call is from its own address.
  const locked = invoked(w.sent[0]!);
  expect(w.sent[0]!.source).toBe(shipper.fees.address);
  expect(w.sent[0]!.sequence).toBe("701");
  expect(locked.auth).toHaveLength(1);
  expect(locked.auth[0]!.rootInvocation.toXdr("base64")).toBe(
    invocation(locked.call, [transfer(shipper.signer.address, w.contract, 80n * XLM)]).toXdr("base64"),
  );
  const credentials = locked.auth[0]!.credentials;
  expect(
    credentials.type === "sorobanCredentialsAddressV2" &&
      credentials.addressV2.signatureExpirationLedger,
  ).toBe(6_500_100);

  // A pickup of two companies: an ordinary giver, and the carrier with a C address, which pays.
  w.state.needs = [carrier.signer.address, giver.address];
  expect((await w.chain.send(pickup(), { payer: carrier.signer, signers: [giver] })).kind).toBe("ok");
  // The other way round, and then both with a C address.
  expect((await w.chain.send(pickup(), { payer: giver, signers: [carrier.signer] })).kind).toBe("ok");
  w.state.needs = [carrier.signer.address, shipper.signer.address];
  expect((await w.chain.send(pickup(), { payer: shipper.signer, signers: [carrier.signer] })).kind).toBe(
    "ok",
  );
  expect(w.sent.map((tx) => tx.source)).toEqual([
    shipper.fees.address,
    carrier.fees.address,
    giver.address,
    shipper.fees.address,
  ]);
  // A proof asks nobody to sign, so its fee account is all it needs. So does a refused lie.
  w.state.needs = [];
  const prove = { kind: "prove", id: fill(3), ...filing } as const;
  const { value } = (await w.chain.ask(prove)) as { value: { limits: string } };
  expect((await w.chain.send(prove, { payer: carrier.signer, signers: [], ...value })).kind).toBe("ok");
  w.state.lands = "FAILED";
  w.state.events = [REAL_307];
  expect((await w.chain.recordRefusal(prove, { payer: carrier.signer, ...value })).kind).toBe("ok");
  expect(w.sent.slice(4).map((tx) => [tx.source, invoked(tx).auth.length])).toEqual([
    [carrier.fees.address, 0],
    [carrier.fees.address, 0],
  ]);
  // Each pickup and the lock asked for one approval. A proof asked for none.
  expect([shipper.asked.entries.length, carrier.asked.entries.length]).toEqual([2, 3]);
});

test("the fee account is never a company in the call, and is always an ordinary account", async () => {
  const w = world();
  const [carrier, giver] = [smart(w, 1), w.account()];
  w.state.needs = [carrier.signer.address, giver.address];
  const send = (payer: Signer, signers: Signer[] = [giver]) =>
    w.chain.send(pickup(), { payer, signers });
  const paidBy = (address: string): Signer => ({ ...carrier.signer, feePayer: async () => address });
  const no = { kind: "failed", why: "other" } as const;
  expect(await send(paidBy(giver.address))).toEqual(no);
  expect(await send(paidBy(carrier.signer.address))).toEqual(no);
  expect(await send({ ...giver, feePayer: async () => giver.address }, [])).toEqual(no);
  for (const wrong of ["", "G", StrKey.encodeContract(Buffer.alloc(32, 9))])
    expect(await send(paidBy(wrong))).toEqual(no);
  // Without a fee account a C address cannot pay at all.
  const { feePayer: _, ...bare } = carrier.signer;
  expect(await send(bare)).toEqual(no);
  expect(w.calls).toEqual([]);
  expect(carrier.asked.entries).toEqual([]);

  // A node that says the payer's own signature covers the company is not believed.
  w.state.forge = (entries) =>
    entries.map(
      (entry) =>
        new xdr.SorobanAuthorizationEntry({
          rootInvocation: entry.rootInvocation,
          credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
        }),
    );
  w.state.needs = [carrier.signer.address];
  expect(await send(carrier.signer, [])).toEqual({ kind: "failed", why: "signature" });
  expect([carrier.asked.entries.length, carrier.asked.transactions, w.sent.length]).toEqual([0, 0, 0]);
});

test("an empty fee account is not called the company's empty money", async () => {
  const w = world();
  const carrier = smart(w, 1);
  w.state.needs = [carrier.signer.address];
  const send = (payer: Signer) => w.chain.send(pickup(), { payer, signers: [] });
  const fee = { kind: "failed", why: "fee" } as const;
  // The faucet did not fill it.
  expect(await send({ ...carrier.signer, feePayer: () => Promise.reject(Error("faucet")) })).toEqual(
    fee,
  );
  expect(w.calls).toEqual([]);
  // The ledger does not have it.
  w.sequences.delete(carrier.fees.address);
  expect(await send(carrier.signer)).toEqual(fee);
  expect(carrier.asked.entries).toEqual([]);
  // The network turned its fee away.
  for (const type of ["txInsufficientBalance", "txNoAccount"] as const) {
    const turned = world({
      sendTransaction: () => ({
        status: "ERROR",
        errorResultXdr: new xdr.TransactionResult({
          feeCharged: 0n,
          result: xdr.TransactionResultResult[type](),
          ext: xdr.TransactionResultExt.v0(),
        }).toXdr("base64"),
      }),
    });
    const payer = smart(turned, 1);
    turned.state.needs = [payer.signer.address];
    expect(await turned.chain.send(pickup(), { payer: payer.signer, signers: [] })).toEqual(fee);
    // An ordinary company pays for itself, and there it is its own money.
    const own = turned.account();
    turned.state.needs = [own.address];
    expect(await turned.chain.send(pickup(), { payer: own, signers: [] })).toEqual({
      kind: "failed",
      why: "funds",
    });
  }
  // The company does not hold what it wants to lock: that is the company's money.
  const poor = world({
    simulateTransaction: () => ({ error: "HostError: Error(Contract, #10)", latestLedger: 6_500_000 }),
  });
  const payer = smart(poor, 1);
  expect(await poor.chain.send(pickup(), { payer: payer.signer, signers: [] })).toEqual({
    kind: "failed",
    why: "funds",
  });
});

test("what a passkey gives back is checked before it is used", async () => {
  const stranger = StrKey.encodeContract(Buffer.alloc(32, 7));
  const other = invocation(
    calling(WAYBILL_PIN.contract, "refund", [xdr.ScVal.scvBytes(rawDigest(fill(3)))]),
  );
  const nested = invocation(
    calling(WAYBILL_PIN.contract, "pickup", [xdr.ScVal.scvBytes(rawDigest(fill(3)))]),
    [transfer(stranger, stranger, XLM)],
  );
  const ordinary = permission(Keypair.random().publicKey(), other).toXdr("base64");
  const cases: [string, Sealed | string][] = [
    ["another call", { root: other }],
    ["something inside the call", { root: nested }],
    ["another company", { address: stranger }],
    ["no signature", { empty: true }],
    ["a signature that has run out", { until: 6_500_000 }],
    ["a signature that is good for longer than asked", { until: 6_500_101 }],
    ["an entry of the older kind", ordinary],
    ["no entry at all", "AAAA"],
  ];
  for (const [what, given] of cases) {
    const w = world();
    const carrier = smart(w, 1);
    w.state.needs = [carrier.signer.address];
    if (typeof given === "string") carrier.how.gives = given;
    else carrier.how.change = given;
    const sent = await w.chain.send(pickup(), { payer: carrier.signer, signers: [] });
    expect(sent, what).toEqual({ kind: "failed", why: "signature" });
    expect([carrier.asked.transactions, w.sent.length], what).toEqual([0, 0]);
    // The network was not even asked to check it.
    expect(w.count("simulateTransaction"), what).toBe(1);
  }
  // A closed prompt is a closed prompt.
  const w = world();
  const carrier = smart(w, 1);
  w.state.needs = [carrier.signer.address];
  const closed = { ...carrier.signer, entry: () => Promise.reject(Error("closed")) };
  expect(await w.chain.send(pickup(), { payer: closed, signers: [] })).toEqual({
    kind: "failed",
    why: "wallet",
  });
  expect(w.sent).toEqual([]);
});

test("one company signs its half of a pickup, and the other one finishes it", async () => {
  for (const first of ["smart", "ordinary"] as const) {
    const w = world();
    w.state.named = true;
    const ordinary = w.account();
    const passkey = smart(w, 1);
    const [a, b] = first === "smart" ? [passkey.signer, ordinary] : [ordinary, passkey.signer];
    w.state.needs = [a.address, b.address];
    const half = await w.chain.half(pickup(), a);
    if (half.kind !== "ok") throw Error(`no half: ${JSON.stringify(half)}`);
    expect(half.value.until).toBe(6_500_100);
    // It costs nothing and sends nothing, and the other company was not asked.
    expect([w.sent.length, passkey.asked.fees, passkey.asked.transactions]).toEqual([0, 0, 0]);
    expect(passkey.asked.entries).toHaveLength(first === "smart" ? 1 : 0);
    expect(readHalf(half.value.entry)).toEqual({ address: a.address, id: fill(3), until: 6_500_100 });

    // On the other company's device, a minute later. The node names its own number for each permission.
    w.state.ledger += 12;
    const held = heldHalf(half.value.entry);
    expect(held.address).toBe(a.address);
    const sent = await w.chain.send(pickup(), { payer: b, signers: [held] });
    expect(sent.kind).toBe("ok");
    const { auth } = invoked(w.sent[0]!);
    expect(auth.map((entry) => entry.toXdr("base64"))).toContain(half.value.entry);
    expect(w.sent[0]!.source).toBe(first === "smart" ? ordinary.address : passkey.fees.address);

    // For another waybill it is worth nothing, and nothing is sent.
    expect(await w.chain.send(pickup(fill(4)), { payer: b, signers: [held] })).toEqual({
      kind: "failed",
      why: "signature",
    });
    // Nor for a stranger, who is not the other company of this pickup.
    const stranger = w.account();
    expect(await w.chain.send(pickup(), { payer: stranger, signers: [held] })).toEqual({
      kind: "failed",
      why: "signature",
    });
    // Nor once it has run out.
    w.state.ledger = half.value.until;
    expect(await w.chain.send(pickup(), { payer: b, signers: [held] })).toEqual({
      kind: "failed",
      why: "signature",
    });
    expect(w.sent).toHaveLength(1);
    for (const ask of [held.message(""), held.authorize(""), held.transaction("")])
      await expect(ask).rejects.toThrow();
  }
});

test("half of a pickup is all that is ever signed without a transaction", async () => {
  const w = world();
  w.state.named = true;
  const [giver, stranger] = [w.account(), w.account()];
  let asked = 0;
  const watched: Signer = { ...giver, authorize: (preimage) => (asked++, giver.authorize(preimage)) };
  w.state.needs = [giver.address];
  const terms = someTerms(giver.address, stranger.address, giver.address, giver.address);
  const acts: Act[] = [
    { kind: "open", terms },
    { kind: "deliver", id: fill(3) },
    { kind: "refund", id: fill(3) },
    { kind: "prove", id: fill(3), ...filing },
  ];
  for (const act of acts)
    expect(await w.chain.half(act, watched)).toEqual({ kind: "failed", why: "other" });
  expect(w.calls).toEqual([]);
  // A company that this pickup does not need.
  expect(await w.chain.half(pickup(), stranger)).toEqual({ kind: "failed", why: "signature" });
  // A node that asks the company for something else beside it.
  w.state.forge = (entries, call) =>
    entries.map(
      (entry) =>
        new xdr.SorobanAuthorizationEntry({
          credentials: entry.credentials,
          rootInvocation: invocation(call, [transfer(giver.address, stranger.address, LOOT)]),
        }),
    );
  expect(await w.chain.half(pickup(), watched)).toEqual({ kind: "failed", why: "signature" });
  // The older kind of permission does not name who signed it, so it is not handed on.
  w.state.forge = undefined;
  w.state.named = false;
  expect(await w.chain.half(pickup(), watched)).toEqual({ kind: "failed", why: "signature" });
  expect(w.sent).toEqual([]);
  expect(asked).toBeLessThanOrEqual(1);
  // A silent node is no refusal.
  const quiet = world({ getHealth: () => rpcError(-1) });
  expect(await quiet.chain.half(pickup(), giver)).toEqual({ kind: "silent", why: "down" });
});

test("a link's half is read only when it is one whole pickup on this contract", () => {
  const address = StrKey.encodeContract(Buffer.alloc(32, 0xc1));
  const id = xdr.ScVal.scvBytes(rawDigest(fill(3)));
  const take = (to: string = WAYBILL_PIN.contract, name = "pickup", args: xdr.ScVal[] = [id]) =>
    invocation(calling(to, name, args));
  const make = (root: xdr.SorobanAuthorizedInvocation, change: Sealed = {}) =>
    sealed(permission(address, root).toXdr("base64"), 6_500_100, change);
  const good = make(take());
  expect(readHalf(good)).toEqual({ address, id: fill(3), until: 6_500_100 });
  const older = permission(Keypair.random().publicKey(), take()).toXdr("base64");
  for (const [what, bad] of [
    ["nothing", ""],
    ["text", "hello"],
    ["more after it", `${good}AAAA`],
    ["another contract", make(take(WAYBILL_PIN.asset))],
    ["another call", make(take(WAYBILL_PIN.contract, "deliver"))],
    ["more arguments", make(take(WAYBILL_PIN.contract, "pickup", [id, id]))],
    ["no waybill", make(take(WAYBILL_PIN.contract, "pickup", []))],
    ["a short id", make(take(WAYBILL_PIN.contract, "pickup", [xdr.ScVal.scvBytes(Buffer.alloc(31))]))],
    ["another kind of id", make(take(WAYBILL_PIN.contract, "pickup", [xdr.ScVal.scvU32(3)]))],
    ["a payment inside", make(invocation(calling(WAYBILL_PIN.contract, "pickup", [id]), [take()]))],
    ["no signature", make(take(), { empty: true })],
    ["the older kind", older],
  ] as const) {
    expect(readHalf(bad), what).toBeNull();
    expect(() => heldHalf(bad), what).toThrow();
  }
});

test("a C address can be asked what it opened", async () => {
  const w = world();
  const address = StrKey.encodeContract(Buffer.alloc(32, 0xc1));
  expect(await w.chain.opened(address)).toEqual({ kind: "ok", value: { ids: [], complete: true } });
  const asked = w.calls.find((call) => call.method === "getEvents")!.params as {
    filters: { topics: string[][] }[];
  };
  expect(asked.filters[0]!.topics[0]![2]).toBe(new Address(address).toScVal().toXdr("base64"));
  for (const wrong of ["", "C", `${address.slice(0, -1)}A`])
    expect(await w.chain.opened(wrong)).toEqual({ kind: "failed", why: "other" });
  // Demo accounts are made with a payment that only an ordinary address can take.
  expect(await w.chain.createAccounts(w.account(), [address], XLM)).toEqual({
    kind: "failed",
    why: "other",
  });
});
