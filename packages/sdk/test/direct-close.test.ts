// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { asHex, coreABI, jobId, planValue, termsHash } from "@steed/chain";
import { claimContext, noEvidence, rawDigest, statement, TESTNET } from "@steed/schema";
import {
  Account,
  Contract,
  Keypair,
  rpc,
  SorobanDataBuilder,
  StrKey,
  Transaction,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import {
  ClosePending,
  type DirectCloseServer,
  directClose,
  directCloseForBudget,
  type PreparedClose,
} from "../src/direct-close";
import { dataKey, jobKey, rowKey, typeDef } from "../src/storage";
import { data, type FixtureOptions, fixture, pin } from "./fixture";

// Synthetic fee payer and local RPC only. No account access or public network calls.
const payer = Keypair.random();
const signer = payer.publicKey();
const signed = (review: PreparedClose, key = payer) => {
  const tx = new Transaction(review.xdr, TESTNET);
  tx.sign(key);
  return tx.toXdr();
};

beforeEach(() => setSystemTime(1_000_000));
afterEach(() => setSystemTime());

function setup(options: FixtureOptions = {}) {
  const f = fixture({ source: "contract", prior: true, ...options, close: true });
  const controls = {
    id: f.action.id,
    head: f.before,
    clock: 1000,
    sequence: 5,
    ledger: 49,
    fee: 500n,
    closed: false,
    broadcasts: 0,
    simulations: 0,
    extraAuth: false,
    drop: false,
    alteredRow: false,
  };
  let tx = f.transaction;
  const server: DirectCloseServer = {
    ...f.reader,
    async getLatestLedger() {
      return {
        sequence: controls.ledger,
        closeTime: String(controls.clock),
      } as rpc.Api.GetLatestLedgerResponse;
    },
    async getAccount(address) {
      return new Account(address, String(controls.sequence));
    },
    async getLedgerEntries(...keys) {
      const result = await f.reader.getLedgerEntries(...keys);
      if (controls.closed) {
        for (const entry of result.entries) {
          if (entry.key.equals(dataKey(pin.core, rowKey(controls.id, f.row.revision))))
            entry.lastModifiedLedgerSeq = tx.ledger;
        }
        return result;
      }
      const key = jobKey(controls.id);
      const match = dataKey(pin.core, key);
      const filtered = result.entries.filter((entry) => !entry.key.equals(match));
      if (keys.some((k) => k.equals(match)))
        filtered.push({
          key: match,
          val: data(pin.core, key, coreABI.nativeToScVal(controls.head, typeDef("Job"))),
          lastModifiedLedgerSeq: 48,
        });
      return { entries: filtered, latestLedger: 49 };
    },
    async simulateTransaction(raw, _, mode) {
      controls.simulations++;
      expect(mode).toBe("enforce");
      expect(raw.signatures).toHaveLength(0);
      const row = controls.alteredRow ? { ...f.row, refunded: 0n } : f.row;
      return {
        id: "simulation",
        _parsed: true,
        latestLedger: 49,
        events: [],
        minResourceFee: String(controls.fee),
        transactionData: new SorobanDataBuilder().setResourceFee(controls.fee),
        result: {
          auth: controls.extraAuth ? [{} as xdr.SorobanAuthorizationEntry] : [],
          retval: coreABI.nativeToScVal(row, typeDef("ResultRow")),
        },
      };
    },
    async sendTransaction(value) {
      controls.broadcasts++;
      const hash = asHex(value.hash());
      tx = { ...f.transaction, txHash: hash, envelopeXdr: value.toEnvelope() };
      controls.closed = true;
      controls.ledger = 50;
      if (controls.drop) throw new Error("private provider error");
      return { status: "PENDING", hash, latestLedger: 50, latestLedgerCloseTime: 1000 };
    },
    async getTransaction(hash) {
      return controls.closed && hash === tx.txHash
        ? tx
        : {
            txHash: hash,
            status: rpc.Api.GetTransactionStatus.NOT_FOUND,
            latestLedger: 49,
            latestLedgerCloseTime: 1000,
            oldestLedger: 1,
            oldestLedgerCloseTime: 2,
          };
    },
    async getEvents() {
      const { topics, data: value } = tx.events.contractEventsXdr[0]![1]!.body.value;
      return {
        cursor: "1",
        latestLedger: 55,
        oldestLedger: 1,
        latestLedgerCloseTime: "1000",
        oldestLedgerCloseTime: "2",
        events: [
          {
            id: "1",
            type: "contract",
            ledger: tx.ledger,
            ledgerClosedAt: new Date(1000000).toISOString(),
            transactionIndex: 0,
            operationIndex: 0,
            txHash: tx.txHash,
            contractId: new Contract(pin.core),
            topic: topics,
            value,
          },
        ],
      };
    },
  };
  return { f, server, controls, id: controls.id, client: directClose(pin, server) };
}

test("one exact fee-payer signature closes directly and verifies the immutable recipient and both credits", async () => {
  const { client, id, controls } = setup();
  const review = await client.prepare(signer, id);
  expect(review).toMatchObject({
    sponsor: pin.sponsor,
    feeRefund: "10000000",
    principalRefund: "100000000",
    totalRefund: "110000000",
    ready: true,
    closed: false,
    expiresAt: 1120,
    feeStroops: "600",
    revision: 1,
  });
  const tx = new Transaction(review.xdr, TESTNET);
  expect(tx.source).toBe(signer);
  expect(tx.operations).toHaveLength(1);
  const op = tx.operations[0]!;
  if (op.type !== "invokeHostFunction" || op.func.type !== "hostFunctionTypeInvokeContract")
    throw Error();
  expect(op.auth).toEqual([]);
  expect(op.func.invokeContract.functionName.toString()).toBe("close");
  expect(op.func.invokeContract.args).toHaveLength(1);
  expect(op.func.invokeContract.args[0]!.equals(xdr.ScVal.scvBytes(rawDigest(id)))).toBe(true);
  const signature = signed(review);
  expect(client.checkSigned(review, signature)).toBe(review.hash);
  const result = await client.submit(review, signature);
  expect(result.confirmed.hash).toBe(review.hash);
  expect(result.row.refunded + result.row.principal_back).toBe(110000000n);
  expect((await client.confirm(id, review.hash)).confirmed).toEqual(result.confirmed);
  expect((await client.confirm(id)).confirmed).toEqual(result.confirmed);
  await expect(client.submit(review, signature)).rejects.toMatchObject({ code: "USED" });
  await expect(client.prepare(signer, id)).rejects.toMatchObject({ code: "ALREADY_CLOSED" });
  expect(controls.broadcasts).toBe(1);
});

test("mission, recorded and observed jobs report only their remaining Testnet reserves", async () => {
  for (const [source, total] of [
    ["simulator", "250000000"],
    ["contract", "110000000"],
    ["observer", "10000000"],
  ] as const) {
    const { client, id, controls } = setup({ source });
    controls.clock = 999;
    expect(await client.read(id)).toMatchObject({ totalRefund: total, ready: false, closed: false });
    await expect(client.prepare(signer, id)).rejects.toMatchObject({ code: "TOO_EARLY" });
    expect(controls.simulations).toBe(0);
    controls.clock = 1000;
    expect(await client.prepare(signer, id)).toMatchObject({ ready: true, totalRefund: total });
    controls.closed = true;
    expect(await client.read(id)).toMatchObject({ ready: false, closed: true, totalRefund: total });
    expect(controls.broadcasts).toBe(0);
  }
});

test("a mission with no handoff can return the full reserve after the deadline", async () => {
  const { client, id, f, controls } = setup({ source: "simulator", prior: false });
  const zero = new Uint8Array(32);
  controls.head = { ...f.before, root: zero, attestation: zero, observed: 0n, count: 0 };
  f.row.root = zero;
  f.row.count = 0;
  f.row.context = rawDigest(claimContext(f.bundle.agreement, 0, noEvidence));
  expect(await client.prepare(signer, id)).toMatchObject({
    totalRefund: "1000000000",
    feeRefund: "1000000000",
    principalRefund: "0",
  });
  expect(controls.broadcasts).toBe(0);
});

test("a budget job must belong to the selected contract as both sponsor and owner", async () => {
  const { controls, server, f, client } = setup();
  const budget = StrKey.encodeContract(new Uint8Array(32).fill(43));
  const other = StrKey.encodeContract(new Uint8Array(32).fill(44));
  const id = jobId(pin.core, budget, f.plan.nonce);
  const plan = { ...f.plan, owner: budget, sponsor: budget, worker: signer, operator: other };
  const terms = termsHash(id, plan);
  const attestation = statement(
    "book",
    { id, termsHash: terms },
    { root: "123", count: 3, observedAt: 200 },
  );
  controls.id = id;
  controls.head = {
    ...f.before,
    plan: planValue(plan),
    terms: rawDigest(terms),
    attestation: rawDigest(attestation),
  };
  const scoped = directCloseForBudget(pin, budget, server);
  expect(await scoped.read(id)).toMatchObject({ sponsor: budget, ready: true });
  await expect(client.read(id)).rejects.toThrow();
  await expect(directCloseForBudget(pin, other, server).read(id)).rejects.toMatchObject({
    code: "UNVERIFIED",
  });
  expect(() => directCloseForBudget(pin, pin.core, server)).toThrow();
  controls.head.plan = planValue({ ...plan, owner: pin.sponsor });
  await expect(scoped.prepare(signer, id)).rejects.toMatchObject({ code: "UNVERIFIED" });
  expect(controls.simulations).toBe(0);
});

test("release, network, terms, current ledger and simulation are checked before displaying XDR", async () => {
  for (const mutation of ["network", "authority", "code", "key"] as const) {
    const { client, id, controls } = setup({ mutation });
    await expect(client.prepare(signer, id)).rejects.toThrow();
    expect(controls.simulations).toBe(0);
  }
  const { client, id, controls } = setup();
  await expect(client.prepare(signer, "invalid")).rejects.toMatchObject({ code: "INVALID_INPUT" });
  await expect(client.prepare(pin.core, id)).rejects.toMatchObject({ code: "INVALID_INPUT" });
  expect(() => directClose({ ...pin, network: "local" })).toThrow();
  controls.ledger = 51;
  await expect(client.prepare(signer, id)).rejects.toMatchObject({ code: "STALE" });
  controls.ledger = 49;
  controls.extraAuth = true;
  await expect(client.prepare(signer, id)).rejects.toMatchObject({ code: "UNVERIFIED" });
  controls.extraAuth = false;
  controls.alteredRow = true;
  await expect(client.prepare(signer, id)).rejects.toMatchObject({ code: "UNVERIFIED" });
  controls.alteredRow = false;
  controls.fee = 999901n;
  await expect(client.prepare(signer, id)).rejects.toMatchObject({ code: "FEE_LIMIT" });
  controls.fee = 999900n;
  expect((await client.prepare(signer, id)).feeStroops).toBe("1000000");
  controls.head.terms = new Uint8Array(32);
  await expect(client.prepare(signer, id)).rejects.toThrow();
  expect(controls.broadcasts).toBe(0);
});

test("the reviewed wallet, complete transaction body and fee cannot change", async () => {
  const { client, id, controls } = setup();
  const review = await client.prepare(signer, id);
  const wrong = Keypair.random();
  const original = new Transaction(review.xdr, TESTNET);
  const changedFee = TransactionBuilder.cloneFrom(original, { fee: "300" }).build();
  changedFee.sign(payer);
  const redirected = TransactionBuilder.cloneFrom(original)
    .clearOperations()
    .addOperation(new Contract(pin.payments.verifier).call("close", xdr.ScVal.scvBytes(rawDigest(id))))
    .build();
  redirected.sign(payer);
  original.sign(payer, wrong);
  for (const invalid of [
    review.xdr,
    signed(review, wrong),
    original.toXdr(),
    changedFee.toXdr(),
    redirected.toXdr(),
    "bad XDR",
  ]) {
    await expect(client.submit(review, invalid)).rejects.toMatchObject({ code: "SIGNATURE" });
  }
  expect(() => client.checkSigned({ ...review }, signed(review))).toThrow();
  setSystemTime(1120_000);
  await expect(client.submit(review, signed(review))).rejects.toMatchObject({ code: "EXPIRED" });
  expect(controls.broadcasts).toBe(0);
});

test("the last pre-broadcast check catches a changed source sequence or job", async () => {
  for (const field of ["account", "job", "time"] as const) {
    const { client, id, controls } = setup();
    const review = await client.prepare(signer, id);
    if (field === "account") controls.sequence++;
    if (field === "job") controls.head = { ...controls.head, revoked: true, revoked_at: 999n };
    if (field === "time") controls.clock = 1120;
    await expect(client.submit(review, signed(review))).rejects.toMatchObject({
      code: field === "time" ? "EXPIRED" : "STALE",
    });
    expect(controls.broadcasts).toBe(0);
  }
});

test("a competing close is independently verified without sending, and a lost response is recoverable by hash", async () => {
  const race = setup();
  const review = await race.client.prepare(signer, race.id);
  race.controls.closed = true;
  const competing = await race.client.submit(review, signed(review));
  expect(competing.confirmed.hash).toBe(race.f.confirmed.hash);
  expect(competing.confirmed.hash).not.toBe(review.hash);
  expect(race.controls.broadcasts).toBe(0);
  const { client, id, controls } = setup();
  const quote = await client.prepare(signer, id);
  controls.drop = true;
  await expect(client.submit(quote, signed(quote))).rejects.toEqual(new ClosePending(quote.hash));
  await expect(client.submit(quote, signed(quote))).rejects.toMatchObject({ code: "USED" });
  expect((await client.confirm(id, quote.hash)).confirmed.hash).toBe(quote.hash);
  expect(controls.broadcasts).toBe(1);
});

test("a successful RPC status with incorrect refund destination or balance cannot confirm a close", async () => {
  for (const mutation of ["recipient", "credit", "debit"] as const) {
    const { client, id } = setup({ mutation });
    const quote = await client.prepare(signer, id);
    await expect(client.submit(quote, signed(quote))).rejects.toMatchObject({
      code: "SETTLEMENT_MISMATCH",
    });
  }
});
