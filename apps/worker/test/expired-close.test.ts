import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Attempt, type Effect, openStore, ServiceError } from "@steed/db";
import { createEngine, type SavedState } from "@steed/engine";
import { type Receipt, XLM } from "@steed/schema";
import { createTestnetLedger } from "@steed/testnet";
import { Account } from "@stellar/stellar-sdk";
import { testDatabase } from "../../../packages/db/test/database";
import { balance } from "../../../packages/sdk/test/fixture";
import { externalRefund, scenario } from "../../../packages/testnet/test/fixture";
import { createWorker } from "../src/index";

const reason = "EXPIRED_UNUSED_SEQUENCE";
const funding = { kind: "start", key: "fund-once", input: { kind: "mission" } } as const;

test("T20 · one expired refund can be replaced once and a later independent close adopted without signing", () =>
  scenario(async (f) => {
    const { clock, server } = f.options;
    const dir = mkdtempSync(join(tmpdir(), "steed-expired-close-"));
    const deployment = { ...f.options.deployment, epoch: crypto.randomUUID() };
    const ledger = createTestnetLedger({ ...f.options, deployment });
    const options = {
      ...testDatabase(join(dir, "state.sqlite")),
      network: "testnet" as const,
      epoch: deployment.epoch,
      clock,
      encryptionKey: crypto.getRandomValues(new Uint8Array(32)),
    };
    let store = await openStore(options);
    try {
      const { actor } = await store.createSession();
      const { execute } = createEngine(ledger, { clock });
      let worker = createWorker({ store, execute });
      const { runId, operationId } = await store.enqueue(actor, funding);
      await worker.runOnce(operationId);
      const run = async () => (await store.getRun<SavedState>(actor, runId)).state!;
      const before = await run();
      const { id, claimEnd } = before.agreement;
      f.controls.now = claimEnd;

      const original = server.sendTransaction;
      const entries = server.getLedgerEntries;
      let accountVisible = false;
      let refund: Awaited<ReturnType<typeof externalRefund>> | undefined;
      // A disposable payer signs sequence six twice with distinct time bounds.
      // No transaction consumes its sequence. Missing ledger evidence must still block recovery.
      server.getAccount = async (id) => new Account(id, "5");
      server.getLedgerEntries = async (...keys) => {
        const key = keys[0];
        if (!accountVisible || keys.length !== 1 || key?.type !== "account") return entries(...keys);
        const val = balance(f.options.relayer.publicKey(), 100n * XLM);
        return {
          latestLedger: f.controls.ledger,
          entries: [{ key, val, lastModifiedLedgerSeq: f.controls.ledger - 1 }],
        };
      };
      let submissions = 0;
      server.sendTransaction = async () => {
        submissions++;
        throw Error("No response");
      };
      const sent: { effect: Effect; attempt: Attempt; op: string }[] = [];
      const sending = createWorker<SavedState, Receipt>({
        store,
        execute: (ctx) =>
          execute({
            ...ctx,
            effects: {
              ...ctx.effects,
              prepare(effect, attempt) {
                sent.push({ effect, attempt, op: ctx.operationId });
                return ctx.effects.prepare(effect, attempt);
              },
            },
          }),
      });
      for (const index of [0, 1]) {
        const op = (await store.readyOperation(actor, runId))!;
        expect(op).toBeString();
        expect(await sending.runOnce(op)).toBeTrue();
        expect(submissions).toBe(index + 1);
        const { effect, attempt } = sent[index]!;
        expect(effect.name).toBe(`core.${id}.close`);
        expect((await store.getOperation(actor, op)).status).toBe("pending");
        if (index === 1) {
          // A different payer closes before the second envelope expires.
          server.sendTransaction = original;
          refund = await externalRefund(f, id);
        }
        f.controls.now = attempt.validUntil + 1;
        f.controls.ledger++;
        if (!accountVisible) {
          expect(await worker.runOnce(op)).toBeTrue();
          expect((await store.getOperation(actor, op)).status).toBe("pending");
          f.controls.now += 5;
          accountVisible = true;
        }
        const resumed = (await store.take<SavedState>(op))!;
        const journal = resumed.context.effects;
        await expect(execute(resumed.context)).rejects.toMatchObject({ code: "PROCESSING_FAILED" });
        // No new attempt in this lease, even after its rejection has been persisted.
        expect(await journal.reserve(effect)).toMatchObject({
          phase: "rejected",
          result: { hash: attempt.reference, reason, ledger: f.controls.ledger, createdAt: clock() },
        });
        expect(await journal.beginBroadcast(effect)).toBeFalse();
        await expect(
          store.complete(resumed.lease, { state: before, terminal: true }),
        ).rejects.toMatchObject({ code: "PROCESSING_FAILED" });
        if (index === 0) {
          await store.fail(resumed.lease, "PROCESSING_FAILED");
        } else {
          // Lose the acknowledgement, then let a new worker reclaim the expired lease.
          await store.close();
          store = await openStore(options);
          worker = createWorker({ store, execute });
          let called = false;
          const recovery = createWorker({
            store,
            execute() {
              called = true;
              throw new ServiceError("SERVICE_UNAVAILABLE");
            },
          });
          expect(await recovery.runOnce(op)).toBeFalse();
          f.controls.now = resumed.lease.expiresAt + 1;
          expect(await recovery.runOnce(op)).toBeTrue();
          expect(called).toBeFalse();
        }
        expect(await store.getOperation(actor, op)).toMatchObject({
          status: "failed",
          error: { code: "PROCESSING_FAILED", retryable: false },
        });
        expect(await worker.runOnce(op)).toBeFalse();
        f.controls.now += 29;
        expect(await store.readyOperation(actor, runId)).toBeNull();
        expect(await worker.runOnce()).toBeFalse();
        f.controls.now++;
      }
      expect(sent[0]!.op).not.toBe(sent[1]!.op);
      expect(sent[0]!.attempt.reference).not.toBe(sent[1]!.attempt.reference);
      f.controls.now += 300;
      expect(await store.readyOperation(actor, runId)).toBeNull();
      expect(await store.take()).toBeNull();
      expect(submissions).toBe(2);
      expect(await run()).toEqual(before);

      if (!refund) throw Error("Missing independent refund");
      expect(refund.requests).toHaveLength(1);
      const signatures = f.signed.length;
      const simulations = f.controls.simulated;
      const explicit = { kind: "close", runId, key: "adopt-confirmed-close", input: {} } as const;
      const close = await store.enqueue(actor, explicit);
      const job = (await store.take<SavedState>(close.operationId))!;
      const { effects } = job.context;
      for (const { op, effect, attempt } of sent) {
        const archive = { ...effect, name: `${effect.name}.expired.${op}` };
        const saved = await effects.reserve(archive);
        expect(saved).toMatchObject({
          operationId: op,
          phase: "rejected",
          result: { hash: attempt.reference, reason },
        });
        expect(saved.attempt).toBeUndefined();
      }
      expect(await effects.progress!()).toEqual([]);
      await store.complete(job.lease, await execute(job.context));
      expect((await store.enqueue(actor, explicit)).status).toBe("succeeded");
      expect(await store.take()).toBeNull();
      expect(f.signed).toHaveLength(signatures);
      expect(f.controls.simulated).toBe(simulations);
      expect(refund.requests).toHaveLength(2);
      const state = await run();
      expect(state.stage).toBe("returned");
      expect(state.receipts).toHaveLength(1);
      expect(await store.getReceipt(state.receipts[0]!.publicId)).toMatchObject({
        action: "close",
        revision: 1,
        previous: null,
        confirmed: { hash: refund.hash },
      });

      f.controls.now += 86401;
      expect(await store.purge()).toBe(1);
      const next = await store.enqueue((await store.createSession()).actor, funding);
      const other = (await store.take(next.operationId))!.context.effects;
      const intent = sent[0]!.effect;
      await other.reserve(intent);
      for (const { attempt } of sent)
        await expect(
          other.prepare(intent, { ...attempt, validUntil: clock() + 60 }),
        ).rejects.toMatchObject({ code: "ALREADY_APPLIED" });
    } finally {
      await store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }));
