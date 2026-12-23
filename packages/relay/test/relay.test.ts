import { expect, test } from "bun:test";
import { type Attempt, type EffectJournal, openStore } from "@steed/db";
import {
  Account,
  Keypair,
  Networks,
  nativeToScVal,
  Operation,
  rpc,
  SorobanDataBuilder,
  StrKey,
  Transaction,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import { createTestnetRelay, type RelayCall, type RelayRpc } from "../src/index.ts";

const contractId = StrKey.encodeContract(new Uint8Array(32).fill(5));
const now = 1_800_000_000;
const call: RelayCall = {
  contractId,
  name: "ticket.1",
  method: "dispatch",
  args: [nativeToScVal(1, { type: "u32" })],
  expiresAt: now + 90,
};
const expectedResult = nativeToScVal(10n, { type: "i128" });

function result(success: boolean) {
  const host = success
    ? xdr.InvokeHostFunctionResult.invokeHostFunctionSuccess(new Uint8Array(32))
    : xdr.InvokeHostFunctionResult.invokeHostFunctionTrapped();
  const operation = xdr.OperationResult.opInner(xdr.OperationResultTr.invokeHostFunction(host));
  return new xdr.TransactionResult({
    feeCharged: 600n,
    result: success
      ? xdr.TransactionResultResult.txSuccess([operation])
      : xdr.TransactionResultResult.txFailed([operation]),
    ext: xdr.TransactionResultExt.v0(),
  });
}

function fixture() {
  const payer = Keypair.random();
  const state = {
    now,
    sent: 0,
    simulated: 0,
    submitted: null as Transaction | null,
    ledger: 0,
    verified: true,
    authorized: true,
    success: true,
    passphrase: String(Networks.TESTNET),
    fee: 500n,
    mutate: false,
    timeout: false,
    mismatch: false,
    reject: false,
  };
  const server: RelayRpc = {
    getNetwork: async () => ({ passphrase: state.passphrase, protocolVersion: "30" }),
    getAccount: async (id) => new Account(id, "42"),
    prepareTransaction: async (tx) => {
      if (!(tx instanceof Transaction)) throw new Error("No fee bump");
      state.simulated++;
      const builder = TransactionBuilder.cloneFrom(tx, {
        networkPassphrase: Networks.TESTNET,
        fee: "100",
        sorobanData: new SorobanDataBuilder().setResourceFee(state.fee).build(),
      });
      if (state.mutate) {
        builder.clearOperations().addOperation(
          Operation.invokeContractFunction({
            contract: contractId,
            function: call.method,
            args: [nativeToScVal(4, { type: "u32" })],
          }),
        );
      }
      return builder.build();
    },
    sendTransaction: async (tx) => {
      if (!(tx instanceof Transaction)) throw new Error("No fee bump");
      state.sent++;
      state.submitted = tx;
      if (state.timeout) throw new Error("Sensitive RPC error");
      const hash = Buffer.from(tx.hash()).toString("hex");
      const base = { hash, latestLedger: 19, latestLedgerCloseTime: now };
      if (state.reject) return { ...base, status: "ERROR", errorResult: result(false) };
      return { ...base, status: "PENDING" };
    },
    getTransaction: async (hash) => {
      const base = {
        txHash: state.mismatch ? "0".repeat(64) : hash,
        latestLedger: 21,
        latestLedgerCloseTime: now + 5,
        oldestLedger: 1,
        oldestLedgerCloseTime: now - 100,
      };
      if (!state.ledger || !state.submitted)
        return { ...base, status: rpc.Api.GetTransactionStatus.NOT_FOUND };
      return {
        ...base,
        status: state.success
          ? rpc.Api.GetTransactionStatus.SUCCESS
          : rpc.Api.GetTransactionStatus.FAILED,
        ledger: state.ledger,
        // Public RPC returns decimal strings despite the generated number type.
        createdAt: String(now + 5) as unknown as number,
        applicationOrder: 1,
        feeBump: false,
        envelopeXdr: state.submitted.toEnvelope(),
        resultXdr: result(state.success),
        resultMetaXdr: xdr.TransactionMeta.operations([]),
        returnValue: expectedResult,
        events: { transactionEventsXdr: [], contractEventsXdr: [] },
      };
    },
  };
  const relay = createTestnetRelay({
    server,
    payer,
    allowed: { [contractId]: [call.method] },
    maxFeeStroops: 1000n,
    now: () => state.now,
    authorize: (intent, entries) =>
      state.authorized &&
      !entries.length &&
      intent.args[0]?.toXdr("base64") === call.args[0]?.toXdr("base64"),
    verify: (_, result) =>
      state.verified && result.returnValue?.toXdr("base64") === expectedResult.toXdr("base64"),
  });
  return { state, relay, payer, server };
}

async function exercise(
  action: (
    env: ReturnType<typeof fixture>,
    effects: EffectJournal,
    reclaim: () => Promise<EffectJournal>,
  ) => Promise<void>,
) {
  const env = fixture();
  const store = await openStore({ sqlitePath: ":memory:", clock: () => env.state.now });
  try {
    const { actor } = await store.createSession();
    const op = await store.enqueue(actor, {
      kind: "start",
      key: "payment-run",
      input: { kind: "payments" },
    });
    const claim = async () => {
      const job = await store.take(op.operationId);
      if (!job) throw new Error("Expected worker lease");
      return job.context.effects;
    };
    await action(env, await claim(), async () => {
      env.state.now += store.leaseSeconds + 1;
      return claim();
    });
  } finally {
    await store.close();
  }
}

test("T20 · a lost submit response and stale lease recover the original SDK transaction", async () => {
  await exercise(async ({ state, relay, payer }, effects, reclaim) => {
    state.timeout = true;
    await expect(relay.invoke(effects, call)).rejects.toMatchObject({ code: "PENDING_CHAIN" });
    expect(state.sent).toBe(1);
    const submitted = state.submitted;
    if (!submitted) throw new Error("Transaction not signed");
    const sig = submitted.signatures[0];
    expect(sig && payer.verify(submitted.hash(), sig.signature)).toBeTrue();
    const stillPending = await reclaim();
    await expect(relay.invoke(stillPending, call)).rejects.toMatchObject({ code: "PENDING_CHAIN" });
    const recovered = await reclaim(); // The signed attempt expired before the ledger became available.
    state.ledger = 20;
    const confirmation = await relay.invoke(recovered, call);
    expect(confirmation).toEqual({
      hash: Buffer.from(submitted.hash()).toString("hex"),
      ledger: 20,
      createdAt: now + 5,
    });
    expect(await relay.invoke(recovered, call)).toEqual(confirmation);
    await expect(relay.invoke(recovered, { ...call, args: [] })).rejects.toMatchObject({
      code: "IDEMPOTENCY_CONFLICT",
    });
    expect(state.sent).toBe(1);
    expect(state.simulated).toBe(1);
  });
});

for (const method of ["claim", "close"] as const)
  test(`an expired ${method} needs its original scoped signature, history, account and agreement`, async () => {
    const { payer, server, state } = fixture();
    const intent = {
      ...call,
      method,
      expiresAt: method === "claim" ? call.expiresAt : Number.MAX_SAFE_INTEGER,
    };
    const ledger = 22;
    const validUntil = method === "claim" ? call.expiresAt : now + 120;
    let sequence = 42n;
    let oldest = now - 1,
      credited = false;
    server.getLatestLedger = async () =>
      ({ sequence: ledger, closeTime: String(state.now) }) as rpc.Api.GetLatestLedgerResponse;
    server.getLedgerEntries = async (key) => ({
      latestLedger: ledger,
      entries: [
        {
          key,
          lastModifiedLedgerSeq: 19,
          val: xdr.LedgerEntryData.account(
            new xdr.AccountEntry({
              accountId: payer.xdrAccountId(),
              balance: 100_000_000n,
              seqNum: sequence,
              numSubEntries: 0,
              inflationDest: null,
              flags: 0,
              homeDomain: "",
              thresholds: new Uint8Array(4),
              signers: [],
              ext: xdr.AccountEntryExt.v0(),
            }),
          ),
        },
      ],
    });
    server.getTransaction = async (txHash) => ({
      txHash,
      status: rpc.Api.GetTransactionStatus.NOT_FOUND,
      latestLedger: ledger,
      latestLedgerCloseTime: state.now,
      oldestLedger: 1,
      oldestLedgerCloseTime: oldest,
    });
    let originalHash = "";
    const relay = createTestnetRelay({
      payer,
      server,
      now: () => state.now,
      allowed: { [contractId]: ["claim", "close", "pay_once"] },
      maxFeeStroops: 1000n,
      authorize: () => true,
      verify: () => false,
      uncreditedClaim: (minimum, start) =>
        method === "claim" && minimum === ledger && start <= now && !credited,
      uncreditedClose: (minimum, start, expiry, hash) =>
        method === "close" &&
        minimum === ledger &&
        start <= now &&
        expiry === validUntil &&
        hash === originalHash &&
        !credited,
    });
    let attempt: Attempt | undefined;
    const outcomes: unknown[] = [];
    const journal: EffectJournal = {
      reserve: async () =>
        attempt
          ? { phase: "broadcast", operationId: "job", attempt }
          : { phase: "reserved", operationId: "job" },
      prepare: async (_, a) => {
        attempt = a;
        return { phase: "prepared", operationId: "job", attempt };
      },
      beginBroadcast: async () => true,
      settle: async (_, phase, outcome) => {
        outcomes.push({ phase, outcome });
      },
    };
    const pending = async (request: RelayCall = intent) =>
      expect(relay.invoke(journal, request)).rejects.toMatchObject({ code: "PENDING_CHAIN" });
    await pending();
    if (!attempt || !state.submitted) throw Error("Missing initial attempt");
    const original = attempt;
    originalHash = attempt.reference;
    state.now = validUntil;
    await pending();
    state.now++;
    await pending({ ...intent, method: method === "claim" ? "close" : "claim" });
    await pending({ ...intent, method: "pay_once" });
    if (method === "close") await pending({ ...intent, expiresAt: validUntil });
    sequence = 43n;
    await pending();
    sequence = 41n;
    await pending();
    sequence = 42n;
    await pending({ ...intent, args: [] });
    credited = true;
    await pending();
    credited = false;
    oldest = now + 1;
    await pending();
    oldest = now - 1;
    attempt = { ...original, reference: "a".repeat(64) };
    await pending();
    attempt = { ...original, validUntil: validUntil - 1 };
    await pending();
    const extra = new Transaction(original.material, Networks.TESTNET);
    extra.sign(Keypair.random());
    attempt = { ...original, material: extra.toXdr() };
    await pending();
    attempt = original;
    expect(outcomes).toEqual([]);
    await expect(relay.invoke(journal, intent)).rejects.toMatchObject({ code: "PROCESSING_FAILED" });
    expect(outcomes).toEqual([
      {
        phase: "rejected",
        outcome: {
          reason: "EXPIRED_UNUSED_SEQUENCE",
          hash: attempt.reference,
          ledger,
          createdAt: state.now,
        },
      },
    ]);
    expect(state.sent).toBe(1);
    expect(state.simulated).toBe(1);
  });

test("T16 · refuse unsafe configuration, a mutated simulation, non-Testnet, oversized fee or unapproved call before broadcast", async () => {
  await exercise(async ({ state, relay }, effects) => {
    await expect(relay.invoke(effects, { ...call, method: "deploy" })).rejects.toMatchObject({
      code: "NOT_AUTHORIZED",
    });
    await expect(
      relay.invoke(effects, { ...call, contractId: StrKey.encodeContract(new Uint8Array(32)) }),
    ).rejects.toMatchObject({ code: "NOT_AUTHORIZED" });
    state.passphrase = Networks.PUBLIC;
    await expect(relay.invoke(effects, call)).rejects.toMatchObject({ code: "WRONG_NETWORK" });
    expect(state.simulated).toBe(0);
    state.passphrase = Networks.TESTNET;
    state.mutate = true;
    await expect(relay.invoke(effects, call)).rejects.toMatchObject({ code: "NOT_AUTHORIZED" });
    state.mutate = false;
    state.fee = 1100n;
    await expect(relay.invoke(effects, call)).rejects.toMatchObject({ code: "LIMIT_EXCEEDED" });
    state.fee = 500n;
    state.authorized = false;
    await expect(relay.invoke(effects, call)).rejects.toMatchObject({ code: "NOT_AUTHORIZED" });
    expect(state.sent).toBe(0);
  });
});

test("T20 · do not sign a prepared transaction with an expired grant", async () => {
  await exercise(async ({ state, relay }, effects) => {
    await expect(relay.invoke(effects, { ...call, expiresAt: now })).rejects.toMatchObject({
      code: "EXPIRED",
    });
    expect(state.sent).toBe(0);
  });
});

test("T20 · a successful RPC label alone cannot prove settlement or satisfy another hash", async () => {
  await exercise(async ({ state, relay }, effects) => {
    state.ledger = 20;
    state.mismatch = true;
    await expect(relay.invoke(effects, call)).rejects.toMatchObject({ code: "PENDING_CHAIN" });
    state.mismatch = false;
    state.verified = false;
    await expect(relay.invoke(effects, call)).rejects.toMatchObject({ code: "PENDING_CHAIN" });
    state.verified = true;
    expect((await relay.invoke(effects, call)).ledger).toBe(20);
    expect(state.sent).toBe(1);
  });
});

for (const rejected of [false, true]) {
  test(`T20 · a definitive ${rejected ? "submission" : "execution"} failure cannot trigger another debit`, async () => {
    await exercise(async ({ state, relay }, effects) => {
      state.reject = rejected;
      state.ledger = 20;
      state.success = false;
      await expect(relay.invoke(effects, call)).rejects.toMatchObject({ code: "PROCESSING_FAILED" });
      await expect(relay.invoke(effects, call)).rejects.toMatchObject({ code: "PROCESSING_FAILED" });
      expect(state.sent).toBe(1);
    });
  });
}
