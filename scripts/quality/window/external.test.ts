// SPDX-License-Identifier: GPL-3.0-only
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type EffectState, openStore, type Store } from "@steed/db";
import { createEngine, releaseDir, type SavedState } from "@steed/engine";
import { checkScope, runAgent } from "@steed/payment-agent";
import { validBundle } from "@steed/prover";
import { prove, verifyProof } from "@steed/prover/engine";
import type { TestnetRelease } from "@steed/provision";
import { proofBundle, type Receipt, XLM } from "@steed/schema";
import { archiveReceipt, checkArchive } from "@steed/sdk";
import { testnetRpc } from "@steed/sdk/rpc";
import { createTestnetLedger } from "@steed/testnet";
import { createWorker } from "@steed/worker";
import { Account, Contract, Keypair, StrKey, xdr } from "@stellar/stellar-sdk";
import { buildPlan, initial } from "../../../packages/engine/src/jobs";
import { balance } from "../../../packages/sdk/test/fixture";
import { type Fixture, scenario } from "../../../packages/testnet/test/fixture";
import { readOnlyAdoption, windows } from "./case";
import { checkDecision, claimReader, recoverClaim, type Unlanded } from "./claim";
import { independentJournal } from "./close-journal";
import { closeSeparately, externalRecord, watchAdoption } from "./external";
import { visits } from "./payments";

// Signed SDK transactions against the existing in-memory transport. No public RPC,
// provisioned identities, outside report seller or real time delays are involved.
async function ready(f: Fixture, store: Store) {
  const { actor } = await store.createSession();
  const input = { kind: "payments", rail: "x402" } as const;
  const { runId, operationId } = await store.enqueue(actor, {
    kind: "start",
    input,
    key: crypto.randomUUID(),
  });
  const { context, lease } = (await store.take(operationId))!;
  const { plan, id } = buildPlan(f.ledger, "a".repeat(64), f.options.deployment.sponsor, input, windows);
  const result = await f.ledger.perform({
    id,
    calls: [{ action: { method: "fund", plan } }],
    history: [],
    context,
  });
  const state = initial(f.ledger, id, plan, input, result);
  await store.complete(lease, { state, closeAt: state.agreement.claimEnd });
  const engine = createEngine(f.ledger, {
    clock: f.options.clock,
    payments: {
      rails: ["x402"],
      deny: checkScope,
      run: runAgent,
      async buy() {
        return {
          status: "confirmed",
          rail: "x402",
          provider: "fixture",
          asset: "XLM",
          priceStroops: "100000",
          chargedStroops: "100000",
          ledger: f.controls.ledger,
          hash: "b".repeat(64),
        };
      },
    },
  });
  const worker = createWorker({ store, execute: engine.execute });
  const read = async (db: Store) => (await db.getRun<SavedState>(actor, runId)).state!;
  const finish = await store.enqueue(actor, {
    runId,
    key: crypto.randomUUID(),
    kind: "finish",
    input: {},
  });
  await worker.runOnce(finish.operationId);
  const request = (await read(store)).request!;
  const proof = proofBundle.parse(
    await prove(request, {
      vk: f.options.keys.payments,
      wasm: await Bun.file(`${releaseDir}/payments.wasm`).bytes(),
      zkey: await Bun.file(`${releaseDir}/payments.zkey`).bytes(),
    }),
  );
  const query = {
    actor,
    runId,
    key: `${crypto.randomUUID()}.claim`,
    jobId: id,
    input: { revision: 0, proof: proof.proof, publicSignals: proof.publicSignals },
  };
  const claim = await store.enqueue(actor, {
    runId,
    key: query.key,
    kind: "claims",
    input: query.input,
  });
  return { read, worker, query, claim };
}
async function partial(f: Fixture, store: Store) {
  const {
    read,
    worker,
    claim,
    query: { runId },
  } = await ready(f, store);
  await worker.runOnce(claim.operationId);
  const saved = await read(store);
  expect(saved.stage).toBe("held");
  expect(saved.payment?.transfers).toHaveLength(3);
  const receipt = await store.getReceipt<Receipt>(saved.receipts[0]!.publicId);
  return { read, runId, receipt };
}

function externalTransport(f: Fixture, refund = 11n) {
  const { server, deployment, sponsor, worker, relayer, keys, authorities } = f.options;
  const payer = Keypair.random();
  const release: TestnetRelease = {
    deployment,
    keys,
    authorities,
    pin: "a".repeat(64),
    checkpoint: 1,
    accounts: {
      sponsor,
      worker,
      operator: Keypair.fromPublicKey(deployment.payee),
      relayPayer: relayer,
      mppPayer: payer,
      reportBuyer: Keypair.random(),
      reportSeller: Keypair.random(),
      passkeyPayer: Keypair.random(),
    },
  };
  let close = "";
  const controls = { hidden: true, wrongDebit: false, submissions: 0, signatures: 0, withhold: false };
  for (const key of Object.values(release.accounts)) {
    const sign = key.sign.bind(key);
    key.sign = (data) => {
      controls.signatures++;
      return sign(data);
    };
  }
  const { getLedgerEntries, getTransaction, sendTransaction } = server;
  server.getAccount = async (source) => new Account(source, "5");
  server.getLedgerEntries = async (...keys) => {
    if (keys.some((k) => k.type !== "account")) return getLedgerEntries(...keys);
    return {
      latestLedger: f.controls.ledger,
      entries: keys.map((key) => {
        if (key.type !== "account") throw Error();
        const id = StrKey.encodeEd25519PublicKey(key.account.accountId.ed25519.toXdr());
        const external = !!close && id === payer.publicKey();
        let funds = 1_000n * XLM;
        if (external) funds -= 100n;
        if (close && id === deployment.sponsor) funds += refund * XLM;
        if (controls.wrongDebit && id === relayer.publicKey()) funds--;
        const original = balance(id, funds);
        if (original.type !== "account") throw Error();
        const val = external
          ? xdr.LedgerEntryData.account(new xdr.AccountEntry({ ...original.account, seqNum: 6n }))
          : original;
        return { key, val, lastModifiedLedgerSeq: f.controls.ledger };
      }),
    };
  };
  server.sendTransaction = async (tx) => {
    controls.submissions++;
    if (controls.withhold)
      return {
        status: "PENDING",
        hash: Buffer.from(tx.hash()).toString("hex"),
        latestLedger: f.controls.ledger,
        latestLedgerCloseTime: f.controls.now,
      };
    const result = await sendTransaction(tx);
    close = result.hash;
    throw Error("Dropped the independent payer's response after commit");
  };
  server.getTransaction = async (hash) =>
    controls.hidden && hash === close
      ? { ...(await getTransaction("0".repeat(64))), txHash: hash }
      : getTransaction(hash);
  server.getEvents = async () => {
    const tx = f.transactions.get(close)!;
    const { topics, data } = tx.events.contractEventsXdr[0]![1]!.body.value;
    return {
      latestLedger: tx.ledger,
      oldestLedger: 1,
      cursor: "1",
      latestLedgerCloseTime: String(tx.createdAt),
      oldestLedgerCloseTime: "1",
      events: [
        {
          txHash: close,
          ledger: tx.ledger,
          contractId: new Contract(deployment.core),
          topic: topics,
          value: data,
          ledgerClosedAt: new Date(Number(tx.createdAt) * 1000).toISOString(),
          id: "1",
          transactionIndex: 0,
          operationIndex: 0,
          type: "contract",
        },
      ],
    };
  };
  return { release, server, controls };
}

test(
  "Independent close waits for the ledger, survives a lost response and reopens into one exact refund",
  () =>
    scenario(async (f) => {
      const dir = mkdtempSync(join(tmpdir(), "steed-window-"));
      const encryptionKey = crypto.getRandomValues(new Uint8Array(32));
      const open = () =>
        openStore({
          clock: f.options.clock,
          encryptionKey,
          sqlitePath: join(dir, "local.sqlite"),
          epoch: f.options.deployment.epoch,
          network: "testnet",
        });
      let store = await open();
      try {
        const { read, runId, receipt } = await partial(f, store);
        const { release, server, controls } = externalTransport(f);
        const close = () => closeSeparately(store, release, server, runId, receipt);
        expect(await close()).toBeNull();
        f.controls.now = receipt.agreement.claimEnd;
        f.controls.lag = 1;
        expect(await close()).toBeNull();
        expect(controls.submissions).toBe(0);
        f.controls.lag = 0;
        await expect(close()).rejects.toMatchObject({ code: "PENDING_CHAIN" });
        expect(controls.submissions).toBe(1);
        expect(await externalRecord(store).get("only")).toBeNull();
        const simulated = f.controls.simulated;
        await store.close();
        store = await open();
        await expect(close()).rejects.toMatchObject({ code: "PENDING_CHAIN" });
        await expect(closeSeparately(store, release, server, "other", receipt)).rejects.toThrow(
          "Different original claim",
        );
        controls.hidden = false;
        controls.wrongDebit = true;
        await expect(close()).rejects.toThrow("Unexpected project balance");
        controls.wrongDebit = false;
        const confirmed = await close();
        expect(confirmed?.feeStroops).toBe("100");
        expect(await close()).toEqual(confirmed);
        expect(controls.submissions).toBe(1);
        expect(f.controls.simulated).toBe(simulated);
        await store.close();
        store = await open();
        const record = (await externalRecord(store).get("only"))!;
        expect(record).toEqual(confirmed!);
        const verify = await watchAdoption(store, release, server, runId, record);
        const checkReadOnly = readOnlyAdoption(server);
        const engine = createEngine(createTestnetLedger(f.options), { clock: f.options.clock });
        const worker = createWorker({ store, execute: engine.execute });
        expect(await worker.runOnce()).toBeTrue();
        expect(await worker.runOnce()).toBeFalse();
        checkReadOnly();
        const state = await read(store);
        expect(state.stage).toBe("returned");
        const load = (id: string) => store.getReceipt<Receipt>(id);
        const archive = await archiveReceipt(await load(state.receipts[1]!.publicId), load);
        const checked = await checkArchive(archive, {
          pin: release.deployment,
          proof: async (kind, bundle) => validBundle(bundle) && verifyProof(bundle, release.keys[kind]),
          settlement: testnetRpc(server, release.deployment).settlement,
        });
        expect(checked).toMatchObject({ source: "pinned", economics: "valid", ledger: "confirmed" });
        expect(await verify(state, archive.history[0], archive.receipt)).toMatchObject({
          confirmed: record.confirmed,
          unchangedProjectAccounts: true,
          unchangedReportVisits: true,
        });
        await expect(verify(state, undefined, archive.receipt)).rejects.toThrow("Adopted receipt");
        await expect(
          verify(state, receipt, { ...archive.receipt, confirmed: receipt.confirmed }),
        ).rejects.toThrow("Adopted receipt");
        controls.wrongDebit = true;
        await expect(verify(state, receipt, archive.receipt)).rejects.toThrow("Additional service");
        controls.wrongDebit = false;
        expect(controls.signatures).toBe(1);
        await visits(store).put("http", []);
        await expect(verify(state, receipt, archive.receipt)).rejects.toThrow("Additional service");
        expect(controls.submissions).toBe(1);
        expect(f.controls.simulated).toBe(simulated);
      } finally {
        await store.close();
        rmSync(dir, { recursive: true, force: true });
      }
    }),
  30000,
);

// The transport accepts a disposable SDK envelope but never applies it.
// Exercise the real relay's time, ledger and unused account sequence checks.
async function interrupted(f: Fixture, store: Store) {
  const { read, worker, claim, query } = await ready(f, store);
  const state = await read(store);
  const { server, relayer } = f.options;
  let hash = "";
  let sequence = 0n;
  let submitted = 0;
  server.sendTransaction = async (tx) => {
    submitted++;
    const envelope = tx.toEnvelope();
    if (envelope.type !== "envelopeTypeTx") throw Error();
    sequence = envelope.value.tx.seqNum;
    hash = Buffer.from(tx.hash()).toString("hex");
    return {
      status: "PENDING",
      hash,
      latestLedger: f.controls.ledger,
      latestLedgerCloseTime: f.controls.now,
    };
  };
  await worker.runOnce(claim.operationId);
  expect(await store.getOperation(query.actor, claim.operationId)).toMatchObject({
    status: "pending",
    error: { code: "PENDING_CHAIN" },
  });
  expect(submitted).toBe(1);
  const simulated = f.controls.simulated;
  const entries = server.getLedgerEntries;
  server.getLedgerEntries = async (...keys) => {
    const key = keys[0];
    if (keys.length !== 1 || key?.type !== "account") return entries(...keys);
    const account = balance(relayer.publicKey(), 100n * XLM);
    if (account.type !== "account") throw Error();
    const val = xdr.LedgerEntryData.account(
      new xdr.AccountEntry({ ...account.account, seqNum: sequence - 1n }),
    );
    return {
      latestLedger: f.controls.ledger,
      entries: [{ key, val, lastModifiedLedgerSeq: f.controls.ledger - 1 }],
    };
  };
  f.controls.now = state.agreement.claimEnd + 66;
  const decision: Unlanded = {
    reason: "EXPIRED_UNUSED_SEQUENCE",
    hash,
    ledger: f.controls.ledger,
    createdAt: f.controls.now,
  };
  const resume = (db: Store) =>
    createWorker({
      store: db,
      execute: createEngine(createTestnetLedger(f.options), { clock: f.options.clock }).execute,
    });
  return { query, read, decision, resume, state, simulated };
}

async function diskCase(
  f: Fixture,
  body: (
    store: Store,
    reopen: () => Promise<Store>,
    inspect: ReturnType<typeof claimReader>,
  ) => Promise<void>,
) {
  const directory = mkdtempSync(join(tmpdir(), "steed-window-"));
  const encryptionKey = crypto.getRandomValues(new Uint8Array(32));
  const sqlitePath = join(directory, "journal.sqlite");
  const open = () =>
    openStore({
      clock: f.options.clock,
      sqlitePath,
      encryptionKey,
      epoch: f.options.deployment.epoch,
      network: "testnet",
    });
  let store = await open();
  try {
    await body(
      store,
      async () => {
        await store.close();
        store = await open();
        return store;
      },
      claimReader(sqlitePath, encryptionKey, f.options.relayer.publicKey()),
    );
  } finally {
    await store.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

test.each([false, true])(
  "Expired, unlanded claim returns 14 XLM exactly once without publishing a claim (first close expired=%s)",
  (expireClose) =>
    scenario(async (f) => {
      await diskCase(f, async (store, reopen, inspect) => {
        const send = f.options.server.sendTransaction;
        const { query, read, decision, resume, state, simulated } = await interrupted(f, store);
        const { runId } = query;
        const end = state.agreement.claimEnd;
        f.options.server.sendTransaction = send;
        store = await reopen();
        expect(await inspect(store, query)).toMatchObject({ phase: "broadcast", unlanded: null });
        await expect(inspect(store, { ...query, key: "other" })).rejects.toThrow(
          "Original claim differs",
        );
        const run = resume(store).runOnce;
        expect(await recoverClaim(inspect, store, query, run, end, true)).toBe("resuming");
        store = await reopen();
        const first = await recoverClaim(inspect, store, query, run, end, true);
        expect(first).toEqual(decision);
        expect(f.controls.simulated).toBe(simulated);
        await expect(recoverClaim(inspect, store, query, run, end, false)).rejects.toThrow(
          "confirmed claim",
        );
        const { release, server, controls } = externalTransport(f, 14n);
        const basis = { state: await read(store), unlanded: decision };
        const close = () => closeSeparately(store, release, server, runId, basis);
        await expect(close()).rejects.toThrow("Original x402 charge unavailable");
        await visits(store).put("http", [
          {
            authorized: true,
            dropped: true,
            status: 200,
            hash: state.payment!.report!.hash!,
            challenge: false,
            count: 3,
          },
        ]);
        let expiredClose: Unlanded | undefined;
        if (expireClose) {
          controls.withhold = true;
          await expect(close()).rejects.toMatchObject({ code: "PENDING_CHAIN" });
          store = await reopen();
          const slot = await store.cas<{ state: EffectState }>("window.external.attempt").get("only");
          const attempt = slot!.state.attempt!;
          f.controls.now = attempt.validUntil + 1;
          expiredClose = {
            reason: "EXPIRED_UNUSED_SEQUENCE",
            hash: attempt.reference,
            ledger: f.controls.ledger,
            createdAt: f.controls.now,
          };
          expect(await close()).toBeNull();
          expect(controls.signatures).toBe(1);
          store = await reopen();
          controls.withhold = false;
        }
        await expect(close()).rejects.toMatchObject({ code: "PENDING_CHAIN" });
        store = await reopen();
        expect(await recoverClaim(inspect, store, query, run, end, true)).toEqual(decision);
        controls.hidden = false;
        const result = await close();
        expect(result?.unlanded).toEqual(decision);
        expect(result?.expiredClose).toEqual(expiredClose);
        expect(result?.confirmed.hash).not.toBe(decision.hash);
        store = await reopen();
        const verify = await watchAdoption(store, release, server, runId, result!);
        const blocked = readOnlyAdoption(server);
        const worker = createWorker({
          store,
          execute: createEngine(createTestnetLedger(f.options), { clock: f.options.clock }).execute,
        });
        expect(await worker.runOnce()).toBeTrue();
        expect(await worker.runOnce()).toBeFalse();
        blocked();
        const settled = await read(store);
        expect(settled.stage).toBe("returned");
        expect(settled.receipts).toHaveLength(1);
        expect(settled.payment).toEqual(state.payment);
        const get = (id: string) => store.getReceipt<Receipt>(id);
        const archive = await archiveReceipt(await get(settled.receipts[0]!.publicId), get);
        expect(archive.history).toHaveLength(0);
        expect(archive.receipt).toMatchObject({
          revision: 1,
          action: "close",
          previous: null,
          proof: null,
          evidence: null,
          confirmed: result!.confirmed,
          fees: { paid: "0", refunded: String(4n * XLM) },
          principal: { paid: String(30n * XLM), refunded: String(10n * XLM) },
        });
        expect(JSON.stringify(archive)).not.toContain(decision.hash);
        if (expiredClose) expect(JSON.stringify(archive)).not.toContain(expiredClose.hash);
        expect(
          await checkArchive(archive, {
            pin: release.deployment,
            proof: async () => {
              throw Error("no claim");
            },
            settlement: testnetRpc(server, release.deployment).settlement,
          }),
        ).toMatchObject({ ledger: "confirmed", economics: "valid", proof: "not-required" });
        expect(await verify(settled, undefined, archive.receipt)).toMatchObject({
          unlandedClaim: decision,
          unchangedProjectAccounts: true,
        });
        await expect(
          verify(
            { ...settled, payment: { ...settled.payment!, report: null } },
            undefined,
            archive.receipt,
          ),
        ).rejects.toThrow("Adopted receipt");
        expect(controls.signatures).toBe(expireClose ? 2 : 1);
        expect(controls.submissions).toBe(expireClose ? 2 : 1);
      });
    }),
  30000,
);

test("An unrelated rejection, wrong hash or future ledger cannot authorize a zero-fee run", () => {
  const decision: Unlanded = {
    hash: "a".repeat(64),
    ledger: 735,
    createdAt: 300,
    reason: "EXPIRED_UNUSED_SEQUENCE",
  };
  expect(() => checkDecision(decision, "0".repeat(64), 300)).toThrow("Unverified claim expiry");
  expect(() => checkDecision({ ...decision, reason: "txFailed" }, decision.hash, 300)).toThrow(
    "Unverified claim expiry",
  );
  expect(() => checkDecision(decision, decision.hash, 299)).toThrow("Unverified claim expiry");
});

test(
  "A crash between relay rejection and worker failure reopens only the rejected claim",
  () =>
    scenario(async (f) => {
      await diskCase(f, async (store, reopen, inspect) => {
        const { query, decision, resume, state, simulated } = await interrupted(f, store);
        const pending = (await inspect(store, query))!;
        const lease = (await store.take<SavedState>(pending.op.operationId))!;
        const engine = createEngine(createTestnetLedger(f.options), { clock: f.options.clock });
        await expect(engine.execute(lease.context)).rejects.toMatchObject({ code: "PROCESSING_FAILED" });
        // Simulate an exit before the worker's store.fail call.
        store = await reopen();
        expect(await inspect(store, query)).toMatchObject({ phase: "rejected", unlanded: null });
        f.controls.now = lease.lease.expiresAt + 1;
        const run = resume(store).runOnce;
        const end = state.agreement.claimEnd;
        expect(await recoverClaim(inspect, store, query, run, end, true)).toBe("resuming");
        expect(await recoverClaim(inspect, store, query, run, end, true)).toEqual(decision);
        expect(f.controls.simulated).toBe(simulated);
        expect(f.jobs.get(query.jobId)).toMatchObject({
          closed: false,
          revision: 0,
          count: 3,
          paid: 0n,
        });
      });
    }),
  30000,
);

// The actual relay checks the original signed envelope, unused payer sequence,
// available history and on-chain job against the in-memory SDK transport.
test.each([false, true])(
  "An expired close permits only one independently signed replacement (second expired=%s)",
  (secondExpires) =>
    scenario(async (f) => {
      await diskCase(f, async (store, reopen) => {
        const { read, runId, receipt } = await partial(f, store);
        const { server, release, controls } = externalTransport(f);
        const { claimEnd, id } = receipt.agreement;
        f.controls.now = claimEnd;
        controls.withhold = true;
        const close = () => closeSeparately(store, release, server, runId, receipt);
        const journal = () =>
          independentJournal(store, id, release.accounts.mppPayer.publicKey(), claimEnd);
        const row = async () =>
          (await store
            .cas<{
              state: EffectState;
              previous?: { decision: Unlanded; validUntil: number };
            }>("window.external.attempt")
            .get("only"))!;
        const expire = async () => {
          const { state, previous } = await row();
          expect(state.phase).toBe("broadcast");
          const attempt = state.attempt!;
          f.controls.now = attempt.validUntil + 1;
          const decision: Unlanded = {
            reason: "EXPIRED_UNUSED_SEQUENCE",
            hash: attempt.reference,
            ledger: f.controls.ledger,
            createdAt: f.controls.now,
          };
          if (previous) await expect(close()).rejects.toMatchObject({ code: "PROCESSING_FAILED" });
          else expect(await close()).toBeNull();
          expect((await row()).state).toEqual({
            operationId: id,
            phase: "rejected",
            result: decision,
          });
          return { decision, validUntil: attempt.validUntil };
        };
        await expect(close()).rejects.toMatchObject({ code: "PENDING_CHAIN" });
        store = await reopen();
        await expect(close()).rejects.toMatchObject({ code: "PENDING_CHAIN" });
        expect(controls.signatures).toBe(1);
        const previous = await expire();
        expect(await journal().eligible()).toBeTrue();
        store = await reopen();
        controls.wrongDebit = true;
        await expect(close()).rejects.toThrow("balances changed");
        expect(controls.submissions).toBe(1);
        controls.wrongDebit = false;
        controls.withhold = secondExpires;
        controls.hidden = false;
        if (secondExpires) {
          await expect(close()).rejects.toMatchObject({ code: "PENDING_CHAIN" });
          const last = await expire();
          expect(last.decision.hash).not.toBe(previous.decision.hash);
          expect(await journal().eligible()).toBeFalse();
          store = await reopen();
          await expect(close()).rejects.toMatchObject({ code: "PROCESSING_FAILED" });
          expect((await row()).state.result).toEqual(last.decision);
          expect(await externalRecord(store).get("only")).toBeNull();
        } else {
          const result = await close();
          expect(result?.expiredClose).toEqual(previous.decision);
          expect(result?.confirmed.hash).not.toBe(previous.decision.hash);
          expect((await row()).state.phase).toBe("confirmed");
          store = await reopen();
          expect(await close()).toEqual(result);
          const verify = await watchAdoption(store, release, server, runId, result!);
          const checkReadOnly = readOnlyAdoption(server);
          const worker = createWorker({
            store,
            execute: createEngine(createTestnetLedger(f.options), { clock: f.options.clock }).execute,
          });
          expect(await worker.runOnce()).toBeTrue();
          expect(await worker.runOnce()).toBeFalse();
          checkReadOnly();
          const s = await read(store);
          const refund = await store.getReceipt<Receipt>(s.receipts[1]!.publicId);
          const summary = await verify(s, receipt, refund);
          expect(summary.expiredClose).toEqual(previous.decision);
          expect(JSON.stringify(summary)).not.toMatch(/attempt|material|validUntil/i);
          expect(JSON.stringify(refund)).not.toContain(previous.decision.hash);
        }
        expect((await row()).previous).toEqual(previous);
        expect(controls.signatures).toBe(2);
        expect(controls.submissions).toBe(2);
      });
    }),
  30000,
);
