import { expect, test } from "bun:test";
import { type Attempt, type Effect, openStore, ServiceError } from "@steed/db";
import { createEngine, releaseDir, type SavedState } from "@steed/engine";
import { checkScope, runAgent } from "@steed/payment-agent";
import { prove } from "@steed/prover/engine";
import { feeCap, proofBundle, type Receipt, TERMS } from "@steed/schema";
import { testDatabase } from "../../../packages/db/test/database";
import { externalRefund, scenario } from "../../../packages/testnet/test/fixture";
import { createWorker } from "../src/index";

const reason = "EXPIRED_UNUSED_SEQUENCE";

for (const outcome of ["interrupted", "txFailed", "wrong revision", "wrong command", "mixed"] as const) {
  test(`T20 · only a single, durable expired-claim rejection bypasses execution (${outcome})`, async () => {
    let now = 1_800_000_000;
    const store = await openStore({
      ...testDatabase(),
      network: "testnet",
      epoch: crypto.randomUUID(),
      encryptionKey: crypto.getRandomValues(new Uint8Array(32)),
      clock: () => now,
    });
    try {
      const { actor } = await store.createSession();
      const start = await store.enqueue(actor, {
        kind: "start",
        key: "fund-once",
        input: { kind: "payments" },
      });
      const { runId } = start;
      const first = (await store.take(start.operationId))!;
      await store.complete(first.lease, { state: { funded: true }, closeAt: now + 35 });
      const op = await store.enqueue(
        actor,
        outcome === "wrong command"
          ? { kind: "finish", key: "issue-report", runId, input: {} }
          : {
              kind: "claims",
              key: "issue-claim",
              runId,
              input: {
                revision: 0,
                publicSignals: [],
                proof: { pi_a: [], pi_b: [], pi_c: [], protocol: "groth16", curve: "bn128" },
              },
            },
      );
      const active = (await store.take(op.operationId))!;
      const journal = active.context.effects;
      const core = "a".repeat(64);
      const name = `core.${core}.claim.${outcome === "wrong revision" ? 1 : 0}`;
      const effect = { name, source: "relay", fingerprint: "fixed" };
      const hash = "b".repeat(64);
      const send = async (item: Effect, reference: string) => {
        await journal.reserve(item);
        await journal.prepare(item, { reference, material: "test-only", validUntil: now + 20 });
        expect(await journal.beginBroadcast(item)).toBeTrue();
      };
      await send(effect, hash);
      if (outcome === "mixed") {
        await send(
          { name: `core.${core}.approve`, source: "owner", fingerprint: "grant" },
          "d".repeat(64),
        );
      }
      if (outcome === "txFailed") {
        // A rejection from an actual transaction can arrive while the claim is still valid.
        await journal.settle(effect, "rejected", { hash, reason: "txFailed" });
      } else {
        now += 36;
        const result = { hash, reason, ledger: 500, createdAt: now };
        if (outcome === "wrong revision" || outcome === "wrong command") {
          await expect(journal.settle(effect, "rejected", result)).rejects.toMatchObject({
            code: "PENDING_CHAIN",
          });
          expect((await journal.reserve(effect)).phase).toBe("broadcast");
          expect((await store.fail(active.lease, "PROCESSING_FAILED")).status).toBe("pending");
          return;
        }
        await journal.settle(effect, "rejected", result);
      }
      // Simulate process death before store.fail could acknowledge the rejection.
      let executions = 0;
      const fresh = createWorker({
        store,
        async execute() {
          executions++;
          throw new ServiceError("PROCESSING_FAILED");
        },
      });
      expect(await fresh.runOnce(op.operationId)).toBeFalse();
      now = active.lease.expiresAt + 1;
      expect(await fresh.runOnce(op.operationId)).toBeTrue();
      expect(executions).toBe(outcome === "interrupted" ? 0 : 1);
      const status = await store.getOperation(actor, op.operationId);
      if (outcome === "mixed") {
        expect(status).toMatchObject({ status: "pending", error: { code: "PENDING_CHAIN" } });
        expect(await store.take()).toBeNull();
        return;
      }
      expect(status).toMatchObject({ status: "failed", error: { code: "PROCESSING_FAILED" } });
      expect(await fresh.runOnce(op.operationId)).toBeFalse();
      const close = (await store.take())!;
      expect(close.context.kind).toBe("close");
      expect(await close.context.effects.progress!()).toEqual([]);
      const tombstone = await close.context.effects.reserve(effect);
      expect(tombstone).toMatchObject({
        operationId: op.operationId,
        phase: "rejected",
        result: { hash, reason: outcome === "txFailed" ? "txFailed" : reason },
      });
      expect(tombstone.attempt).toBeUndefined();
      expect(await close.context.effects.beginBroadcast(effect)).toBeFalse();
    } finally {
      await store.close();
    }
  });
}

test(
  "T20 · an expired, unused fee claim unblocks the exact external refund after three payments",
  () =>
    scenario(async (f) => {
      const { clock, server, deployment, keys } = f.options;
      const store = await openStore({
        ...testDatabase(),
        network: "testnet",
        epoch: deployment.epoch,
        encryptionKey: crypto.getRandomValues(new Uint8Array(32)),
        clock,
      });
      try {
        const { actor } = await store.createSession();
        const { execute } = createEngine(f.ledger, {
          clock,
          payments: {
            rails: ["x402"],
            deny: checkScope,
            run: runAgent,
            buy: async () => ({
              status: "confirmed",
              rail: "x402",
              provider: "Steed Reconciliation",
              asset: "XLM",
              chargedStroops: String(TERMS.maxTool),
              priceStroops: String(TERMS.maxTool),
              hash: "c".repeat(64),
              ledger: 640,
            }),
          },
        });
        const worker = createWorker({ store, execute });
        const start = await store.enqueue(actor, {
          kind: "start",
          key: "fund-four",
          input: { kind: "payments" },
        });
        const { runId } = start;
        const current = async () => (await store.getRun<SavedState>(actor, runId)).state!;
        await worker.runOnce(start.operationId);
        f.controls.now++;
        await worker.runOnce();
        const before = await current();
        const {
          request,
          agreement: { id, claimEnd },
        } = before;
        expect(before.payment?.transfers).toHaveLength(3);
        if (!request) throw Error("No payment proof request");
        const proof = proofBundle.parse(
          await prove(request, {
            vk: keys.payments,
            wasm: await Bun.file(`${releaseDir}/payments.wasm`).bytes(),
            zkey: await Bun.file(`${releaseDir}/payments.zkey`).bytes(),
          }),
        );
        const claim = {
          kind: "claims" as const,
          key: "settle-three",
          runId,
          input: { revision: 0, proof: proof.proof, publicSignals: proof.publicSignals },
        };
        const { operationId } = await store.enqueue(actor, claim);

        // The signed claim is journaled, but the mock transport never includes it.
        const original = server.sendTransaction;
        const captured: { effect: Effect; attempt: Attempt }[] = [];
        let submissions = 0;
        server.sendTransaction = async () => {
          submissions++;
          throw Error("Disconnected");
        };
        const sending = createWorker<SavedState, Receipt>({
          store,
          execute: (ctx) =>
            execute({
              ...ctx,
              effects: {
                ...ctx.effects,
                prepare(effect, attempt) {
                  captured.push({ effect, attempt });
                  return ctx.effects.prepare(effect, attempt);
                },
              },
            }),
        });
        await sending.runOnce(operationId);
        server.sendTransaction = original;
        expect(submissions).toBe(1);
        expect(captured).toHaveLength(1);
        const { effect, attempt } = captured[0]!;
        expect(effect.name).toBe(`core.${id}.claim.0`);
        expect(attempt.validUntil).toBeLessThan(claimEnd);
        expect(await store.getOperation(actor, operationId)).toMatchObject({
          status: "pending",
          error: { code: "PENDING_CHAIN" },
        });
        f.controls.now = claimEnd + 1;
        const unresolved = (await store.take(operationId))!;
        const resolution = {
          hash: attempt.reference,
          ledger: ++f.controls.ledger,
          createdAt: clock(),
          reason,
        };
        for (const invalid of [
          { hash: "0".repeat(64) },
          { createdAt: attempt.validUntil },
          { createdAt: claimEnd - 1 },
          { createdAt: clock() + 1 },
          { ledger: 0 },
          { ledger: 0x1_0000_0000 },
        ]) {
          await expect(
            unresolved.context.effects.settle(effect, "rejected", { ...resolution, ...invalid }),
          ).rejects.toMatchObject({ code: "PENDING_CHAIN" });
        }
        expect((await unresolved.context.effects.reserve(effect)).attempt?.reference).toBe(
          attempt.reference,
        );
        expect((await store.fail(unresolved.lease, "PROCESSING_FAILED")).status).toBe("pending");
        expect(await store.take()).toBeNull();
        await expect(
          unresolved.context.effects.settle(effect, "rejected", resolution),
        ).rejects.toMatchObject({ code: "STALE_REVISION" });

        // Only the relay's verified non-inclusion result crosses this boundary.
        f.controls.now += 5;
        const resolving = createWorker({
          store,
          async execute({ effects }) {
            await effects.settle(effect, "rejected", resolution);
            throw new ServiceError("PROCESSING_FAILED");
          },
        });
        await resolving.runOnce(operationId);
        const failed = await store.getOperation(actor, operationId);
        expect(failed).toMatchObject({
          status: "failed",
          error: { code: "PROCESSING_FAILED", retryable: false },
        });
        expect(await store.enqueue(actor, claim)).toEqual(failed);
        expect(await worker.runOnce(operationId)).toBeFalse();
        expect(await current()).toEqual(before);
        expect(f.jobs.get(id)).toMatchObject({ paid: 0n, count: 3, revision: 0, closed: false });

        const refund = await externalRefund(f, id);
        const sends = f.signed.length;
        const simulations = f.controls.simulated;
        const close = (await store.readyOperation(actor, runId))!;
        expect(close).not.toBe(operationId);
        expect((await Promise.all([worker.runOnce(close), worker.runOnce(close)])).sort()).toEqual([
          false,
          true,
        ]);
        const after = await current();
        expect(after.stage).toBe("returned");
        expect(after.receipts).toHaveLength(1);
        expect(await store.getReceipt(after.receipts[0]!.publicId)).toMatchObject({
          action: "close",
          previous: null,
          revision: 1,
          proof: null,
          confirmed: { hash: refund.hash },
          fees: { paid: "0", refunded: String(feeCap("payments")) },
          principal: { paid: String(3n * TERMS.beneficiary), refunded: String(TERMS.beneficiary) },
        });
        expect(await store.enqueue(actor, claim)).toEqual(failed);
        expect(await store.take()).toBeNull();
        expect(f.signed).toHaveLength(sends);
        expect(f.controls.simulated).toBe(simulations);
        expect(refund.requests).toHaveLength(1);

        // A new job can lease the same signer but cannot reuse the failed transaction,
        // even after the original run's private material has expired.
        f.controls.now += 86_401;
        expect(await store.purge()).toBe(1);
        const other = await store.enqueue((await store.createSession()).actor, {
          kind: "start",
          key: "next-case",
          input: { kind: "payments" },
        });
        const next = (await store.take(other.operationId))!;
        const journal = next.context.effects;
        expect((await journal.reserve(effect)).phase).toBe("reserved");
        await expect(
          journal.prepare(effect, { ...attempt, validUntil: clock() + 60 }),
        ).rejects.toMatchObject({ code: "ALREADY_APPLIED" });
        await store.fail(next.lease, "PROCESSING_FAILED");
      } finally {
        await store.close();
      }
    }),
  30000,
);
