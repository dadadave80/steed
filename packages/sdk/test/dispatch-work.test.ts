// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { asHex, type ChainJob, coreABI, planValue, termsHash, word } from "@steed/chain";
import { claimContext, rawDigest, statement, TERMS, TESTNET, XLM } from "@steed/schema";
import {
  budgetWork,
  DispatchPending,
  jobId,
  type PreparedWork,
  paymentTicket,
  type WorkAction,
  type WorkServer,
} from "@steed/sdk/dispatch-work";
import {
  Account,
  Address,
  Keypair,
  nativeToScVal,
  rpc,
  SorobanDataBuilder,
  StrKey,
  Transaction,
  xdr,
} from "@stellar/stellar-sdk";
import { bytes, dataKey, jobKey, rowKey, symbol, typeDef } from "../src/storage";
import { balance, data, entry, event, fixture, mockSuccess, pin, releaseEntries } from "./fixture";

// All accounts and RPC responses are synthetic. A simulated claim checks the
// browser/ledger protocol, not the mathematical validity of the fixture proof.
const worker = Keypair.random();
const payer = Keypair.random();
const signer = worker.publicKey();
const budget = StrKey.encodeContract(new Uint8Array(32).fill(45));
const to = Keypair.random().publicKey();
const salt = "ab".repeat(32);
const sign = (review: PreparedWork, key = worker, network: string = TESTNET) => {
  const tx = new Transaction(review.xdr, network);
  tx.sign(key);
  return tx.toXdr();
};
beforeEach(() => setSystemTime(300_000));
afterEach(() => setSystemTime());

function setup(kind: "pay" | "claim" | "final" = "pay") {
  const claim = kind !== "pay";
  const f = fixture({ source: "contract", prior: kind === "final" });
  const id = jobId(pin.core, budget, f.plan.nonce);
  const plan = {
    ...f.plan,
    sponsor: budget,
    owner: budget,
    worker: signer,
    tickets: [to, pin.sponsor, pin.payee, pin.worker].map((recipient, i) =>
      paymentTicket(id, i, recipient, i === 0 ? salt : String(i).repeat(64)),
    ),
  };
  const terms = termsHash(id, plan);
  const before: ChainJob = {
    ...f.before,
    plan: planValue(plan),
    terms: rawDigest(terms),
    ...(!claim
      ? {
          count: 0,
          mask: 0,
          observed: 0n,
          root: word(0n),
          attestation: word(0n),
        }
      : {
          attestation: rawDigest(
            statement(
              "book",
              { id, termsHash: terms },
              { root: "123", count: f.before.count, observedAt: 200 },
            ),
          ),
        }),
  };
  const context = claimContext({ ...f.bundle.agreement, id, termsHash: terms }, before.revision, {
    count: before.count,
    root: "123",
    attestation: asHex(before.attestation),
    observedAt: 200,
  });
  const bundle = f.bundle.proof!;
  bundle.publicSignals[4] = BigInt(`0x${context.slice(0, 32)}`).toString();
  bundle.publicSignals[5] = BigInt(`0x${context.slice(32)}`).toString();
  const payment = { method: "pay_once", id, index: 0, to, salt } as const;
  const action: WorkAction = claim ? { method: "claim", id, prior: before.revision, bundle } : payment;
  const controls = {
    head: before,
    ledger: 49,
    clock: 300,
    sequence: 5,
    network: String(TESTNET),
    simulations: 0,
    fee: 510n,
    broadcasts: 0,
    drop: false,
    extraAuth: false,
    badCredit: false,
    badRecord: false,
    badCode: false,
    wrongResult: false,
  };
  const row = { ...f.row, context: rawDigest(context), at: 301n };
  const result = claim
    ? coreABI.nativeToScVal(row, typeDef("ResultRow"))
    : xdr.ScVal.scvBytes(word(123n));
  const after: ChainJob = claim
    ? { ...before, paid: row.paid, revision: row.revision, closed: row.closed }
    : {
        ...before,
        mask: 1,
        count: 1,
        observed: 301n,
        root: word(123n),
        attestation: rawDigest(
          statement("book", { id, termsHash: terms }, { root: "123", count: 1, observedAt: 301 }),
        ),
      };
  const slot = jobKey(id);
  const job = (value: ChainJob) => data(pin.core, slot, coreABI.nativeToScVal(value, typeDef("Job")));
  let transaction = f.transaction;
  const server: WorkServer = {
    async getNetwork() {
      return { passphrase: controls.network, protocolVersion: "30" };
    },
    async getLatestLedger() {
      return {
        sequence: controls.ledger,
        closeTime: String(controls.clock),
      } as rpc.Api.GetLatestLedgerResponse;
    },
    async getLedgerEntries() {
      return {
        entries: [
          ...releaseEntries(pin, controls.badCode ? "code" : undefined),
          { key: dataKey(pin.core, slot), val: job(controls.head), lastModifiedLedgerSeq: 48 },
        ],
        latestLedger: controls.ledger,
      };
    },
    async getAccount(address) {
      return new Account(address, String(controls.sequence));
    },
    async simulateTransaction(tx, _, mode) {
      controls.simulations++;
      expect(mode).toBe("enforce");
      expect(tx.signatures).toHaveLength(0);
      return {
        id: "fixture",
        _parsed: true,
        latestLedger: controls.ledger,
        events: [],
        transactionData: new SorobanDataBuilder().setResourceFee(controls.fee),
        minResourceFee: String(controls.fee),
        result: {
          auth: controls.extraAuth ? [0, 1].map(() => ({}) as xdr.SorobanAuthorizationEntry) : [],
          retval: controls.wrongResult ? xdr.ScVal.scvVoid() : result,
        },
      };
    },
    async sendTransaction(tx) {
      controls.broadcasts++;
      const debit = claim ? row.delta : TERMS.beneficiary;
      const recipient = claim ? plan.operator : to;
      const {
        ledgerEntryState: state,
        ledgerEntryUpdated: updated,
        ledgerEntryCreated: created,
      } = xdr.LedgerEntryChange;
      const changes = [
        state(entry(job(before))),
        updated(entry(job(controls.badRecord ? { ...after, revision: 99 } : after))),
        ...(claim ? [created(entry(data(pin.core, rowKey(id, row.revision), result)))] : []),
        state(entry(balance(pin.core, 44n * XLM))),
        updated(entry(balance(pin.core, 44n * XLM - debit))),
        state(entry(balance(recipient, 22n))),
        updated(entry(balance(recipient, 22n + debit + (controls.badCredit ? 1n : 0n)))),
      ];
      const transfer = event(
        pin.asset,
        [
          symbol("transfer"),
          new Address(pin.core).toScVal(),
          new Address(recipient).toScVal(),
          xdr.ScVal.scvString("native"),
        ],
        nativeToScVal(debit, { type: "i128" }),
      );
      const recorded = event(
        pin.core,
        [symbol("recorded"), bytes(id)],
        xdr.ScVal.scvMap([
          new xdr.ScMapEntry({ key: symbol("count"), val: xdr.ScVal.scvU32(1) }),
          new xdr.ScMapEntry({ key: symbol("root"), val: result }),
        ]),
      );
      const settled = event(
        pin.core,
        [symbol("settled"), bytes(id), xdr.ScVal.scvU32(row.revision)],
        xdr.ScVal.scvMap([new xdr.ScMapEntry({ key: symbol("row"), val: result })]),
      );
      const hash = asHex(tx.hash());
      transaction = {
        ...f.transaction,
        ...mockSuccess(claim ? [transfer, settled] : [recorded, transfer], changes, result),
        txHash: hash,
        envelopeXdr: tx.toEnvelope(),
        createdAt: 301,
      };
      Object.assign(controls, { head: after, clock: 301, sequence: 6, ledger: 50 });
      if (controls.drop) throw Error("provider details");
      return { status: "PENDING", hash, latestLedger: 50, latestLedgerCloseTime: 301 };
    },
    async getTransaction() {
      return transaction;
    },
  };
  return {
    id,
    plan,
    controls,
    action,
    payment,
    context,
    server,
    client: budgetWork(pin, budget, server),
  };
}

test("a worker signs exactly one source authorization, with no extra invocations, for the funded ticket", async () => {
  const { client, id, action, controls, plan } = setup();
  expect(await client.read(id)).toMatchObject({ id, plan, count: 0, mask: 0, root: "0", context: null });
  const prepared = await client.prepare(signer, action);
  expect(prepared).toMatchObject({ signer, id, method: "pay_once", feeStroops: "610", expiresAt: 420 });
  expect(prepared.summary).toContain(to);
  expect(prepared.summary).toContain("10 XLM");
  const tx = new Transaction(prepared.xdr, TESTNET);
  expect(tx.operations).toHaveLength(1);
  const op = tx.operations[0]!;
  if (op.type !== "invokeHostFunction" || op.func.type !== "hostFunctionTypeInvokeContract")
    throw Error();
  expect(op.auth).toHaveLength(1);
  const entry = op.auth![0]!;
  expect(entry.credentials.type).toBe("sorobanCredentialsSourceAccount");
  expect(entry.rootInvocation.subInvocations).toHaveLength(0);
  expect(
    entry.rootInvocation.function.equals(
      xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(op.func.invokeContract),
    ),
  ).toBeTrue();
  const signed = sign(prepared);
  expect(client.checkSigned(prepared, signed)).toBe(prepared.hash);
  expect(await client.submit(prepared, signed)).toBe(prepared.hash);
  expect(await client.read(id)).toMatchObject({
    count: 1,
    mask: 1,
    root: "123",
    revision: 0,
    paid: "0",
    closed: false,
  });
  await expect(client.submit(prepared, signed)).rejects.toMatchObject({ code: "USED" });
  await expect(client.prepare(signer, action)).rejects.toMatchObject({ code: "ALREADY_APPLIED" });
  expect(controls.broadcasts).toBe(1);
});

test("a separate fee payer can claim only the earned difference for the immutable operator", async () => {
  for (const kind of ["claim", "final"] as const) {
    const { client, id, plan, context, action, controls } = setup(kind);
    const status = await client.read(id);
    expect(status.context).toBe(context);
    expect(status.count).toBe(kind === "claim" ? 3 : 4);
    const prepared = await client.prepare(payer.publicKey(), action);
    expect(prepared.summary).toContain(kind === "claim" ? "3 XLM" : "1 XLM");
    expect(prepared.summary).toContain(plan.operator);
    const tx = new Transaction(prepared.xdr, TESTNET);
    const op = tx.operations[0]!;
    if (op.type !== "invokeHostFunction") throw Error();
    expect(op.auth).toHaveLength(0);
    expect(await client.submit(prepared, sign(prepared, payer))).toBe(prepared.hash);
    expect(await client.read(id)).toMatchObject({
      paid: kind === "claim" ? "30000000" : "40000000",
      closed: kind === "final",
      revision: status.revision + 1,
    });
    expect(controls.broadcasts).toBe(1);
  }
});

test("wrong release, owner, signer, evidence, target or deadline never reach a signing prompt", async () => {
  const { client, id, server, controls, payment } = setup();
  expect(() => budgetWork({ ...pin, network: "local" }, budget, server)).toThrow();
  expect(() => budgetWork(pin, pin.core, server)).toThrow();
  await expect(
    budgetWork(pin, StrKey.encodeContract(new Uint8Array(32)), server).read(id),
  ).rejects.toThrow();
  await expect(client.prepare(payer.publicKey(), payment)).rejects.toMatchObject({ code: "NOT_WORKER" });
  await expect(client.prepare(signer, { ...payment, to: pin.payee })).rejects.toMatchObject({
    code: "UNTRUSTED_EVIDENCE",
  });
  await expect(client.prepare(signer, { ...payment, index: 1 })).rejects.toThrow();
  await expect(client.prepare(signer, { ...payment, salt: "cd".repeat(32) })).rejects.toThrow();
  const extra = { ...payment, amount: 1 };
  await expect(client.prepare(signer, extra)).rejects.toThrow();
  controls.network = "not-testnet";
  await expect(client.read(id)).rejects.toMatchObject({ code: "WRONG_NETWORK" });
  controls.network = TESTNET;
  controls.badCode = true;
  await expect(client.read(id)).rejects.toMatchObject({ code: "ARTIFACT_MISMATCH" });
  controls.badCode = false;
  controls.clock = 700;
  await expect(client.prepare(signer, payment)).rejects.toMatchObject({ code: "EXPIRED" });
  controls.clock = 300;
  controls.head.plan.owner = signer;
  await expect(client.read(id)).rejects.toThrow();
  controls.head.plan.owner = budget;
  controls.head.plan.source = 3;
  await expect(client.read(id)).rejects.toThrow();
  expect(controls.simulations).toBe(0);
  expect(controls.broadcasts).toBe(0);
});

test("revocation stops another stipend while the original earned proof can still be claimed", async () => {
  const payment = setup();
  const claim = setup("claim");
  for (const { controls } of [payment, claim]) {
    controls.head.revoked = true;
    controls.head.revoked_at = 250n;
  }
  await expect(payment.client.prepare(signer, payment.action)).rejects.toMatchObject({
    code: "REVOKED",
  });
  const { action, client, controls } = claim;
  if (action.method !== "claim") throw Error();
  await expect(client.prepare(signer, { ...action, prior: 1 })).rejects.toMatchObject({
    code: "STALE_REVISION",
  });
  const changed = structuredClone(action);
  changed.bundle.publicSignals[2] = "888";
  await expect(client.prepare(signer, changed)).rejects.toMatchObject({ code: "UNTRUSTED_EVIDENCE" });
  changed.bundle.publicSignals[4] = "0";
  await expect(client.prepare(signer, changed)).rejects.toMatchObject({ code: "STALE_REVISION" });
  expect(controls.simulations).toBe(0);
  expect((await client.prepare(signer, action)).method).toBe("claim");
  controls.clock = 1000;
  await expect(client.prepare(signer, action)).rejects.toMatchObject({ code: "EXPIRED" });
});

test("simulation bounds fees and rejects added authorization or an unexpected result", async () => {
  for (const kind of ["pay", "claim"] as const) {
    const { controls, client, action } = setup(kind);
    controls.fee = XLM;
    await expect(client.prepare(signer, action)).rejects.toMatchObject({ code: "FEE_LIMIT" });
    controls.fee = 500n;
    controls.extraAuth = true;
    await expect(client.prepare(signer, action)).rejects.toMatchObject({ code: "SIMULATION" });
    controls.extraAuth = false;
    controls.wrongResult = true;
    await expect(client.prepare(signer, action)).rejects.toThrow();
    expect(controls.broadcasts).toBe(0);
  }
});

test("a copied, expired, wrong-network or wrong-account signature cannot submit", async () => {
  const { client, server, action, controls } = setup();
  const prepared = await client.prepare(signer, action);
  const signed = sign(prepared);
  expect(() => client.checkSigned({ ...prepared }, signed)).toThrow();
  expect(() => budgetWork(pin, budget, server).checkSigned(prepared, signed)).toThrow();
  for (const invalid of [prepared.xdr, sign(prepared, payer), sign(prepared, worker, "other"), "bad"]) {
    await expect(client.submit(prepared, invalid)).rejects.toMatchObject({ code: "SIGNATURE" });
  }
  setSystemTime(420_000);
  await expect(client.submit(prepared, signed)).rejects.toMatchObject({ code: "EXPIRED" });
  expect(controls.broadcasts).toBe(0);
});

test("the original ledger state, clock, network and account sequence are rechecked after wallet review", async () => {
  for (const issue of ["sequence", "network", "ledger", "clock", "job"]) {
    const { client, controls, action } = setup();
    const prepared = await client.prepare(signer, action);
    if (issue === "sequence") controls.sequence++;
    if (issue === "network") controls.network = "other";
    if (issue === "ledger") controls.ledger--;
    if (issue === "clock") controls.clock = prepared.expiresAt;
    if (issue === "job") Object.assign(controls.head, { revoked: true, revoked_at: 300n });
    await expect(client.submit(prepared, sign(prepared))).rejects.toThrow();
    expect(controls.broadcasts).toBe(0);
  }
});

test("a dropped reply preserves the original hash and a concurrent retry cannot send again", async () => {
  const { client, action, controls } = setup();
  const prepared = await client.prepare(signer, action);
  const signed = sign(prepared);
  controls.drop = true;
  const [first, second] = await Promise.allSettled([
    client.submit(prepared, signed),
    client.submit(prepared, signed),
  ]);
  if (first.status !== "rejected" || second.status !== "rejected") throw Error();
  expect(first.reason).toBeInstanceOf(DispatchPending);
  expect(first.reason.hash).toBe(prepared.hash);
  expect(second.reason.code).toBe("USED");
  expect(controls.broadcasts).toBe(1);
  expect((await client.read(prepared.id)).count).toBe(1);
});

test("a successful envelope alone cannot substitute for the exact transfer and job transition", async () => {
  for (const kind of ["pay", "claim"] as const) {
    for (const issue of ["badCredit", "badRecord"] as const) {
      const { client, action, controls } = setup(kind);
      const prepared = await client.prepare(signer, action);
      controls[issue] = true;
      await expect(client.submit(prepared, sign(prepared))).rejects.toMatchObject({
        code: "SETTLEMENT_MISMATCH",
      });
      expect(controls.broadcasts).toBe(1);
    }
  }
});

test("a delayed RPC index waits for the original transaction without submitting again", async () => {
  const { server, client, action, controls } = setup();
  const read = server.getTransaction;
  let attempts = 0;
  server.getTransaction = async (hash) => {
    if (++attempts === 1) {
      return {
        txHash: "",
        status: rpc.Api.GetTransactionStatus.NOT_FOUND,
        latestLedger: 49,
        latestLedgerCloseTime: 300,
        oldestLedger: 1,
        oldestLedgerCloseTime: 2,
      };
    }
    return read(hash);
  };
  const prepared = await client.prepare(signer, action);
  expect(await client.submit(prepared, sign(prepared))).toBe(prepared.hash);
  expect(attempts).toBe(2);
  expect(controls.broadcasts).toBe(1);
});

test("the public budget work module builds for browsers without backend, wallet or prover dependencies", async () => {
  const result = await Bun.build({
    entrypoints: [fileURLToPath(import.meta.resolve("@steed/sdk/dispatch-work"))],
    target: "browser",
    format: "esm",
    minify: true,
    metafile: true,
  });
  expect(result.success).toBeTrue();
  expect(Object.keys(result.metafile!.inputs).join("\n")).not.toMatch(
    /apps\/|packages\/(?:accounts|prover|engine|testnet|db)|snarkjs|ffjavascript|poseidon-lite|varial-sdk/,
  );
});
