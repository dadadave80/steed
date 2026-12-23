import { expect, test } from "bun:test";
import { openStore, ServiceError } from "@steed/db";
import { createDeliveryApp, createWorker, signDelivery } from "../src/index.ts";

const command = { kind: "start", input: { kind: "mission" }, key: "test-job-id" } as const;

test("T20 · signed HTTP job delivery is scoped to the epoch, age, exact body and operation", async () => {
  let now = 1_800_000_000;
  const store = await openStore({ sqlitePath: ":memory:", clock: () => now });
  try {
    const { actor } = await store.createSession();
    const operation = await store.enqueue(actor, command);
    const secret = crypto.getRandomValues(new Uint8Array(32));
    let executions = 0;
    const worker = createWorker({ store, execute: () => ({ state: { executions: ++executions } }) });
    const app = createDeliveryApp({ store, worker, secret });
    const post = (...params: Parameters<typeof signDelivery>) =>
      app.request("/jobs", signDelivery(...params));
    const signed = signDelivery(operation.operationId, store.epoch, secret, now);
    expect((await app.request("/jobs", { ...signed, body: signed.body + " " })).status).toBe(403);
    expect((await post(operation.operationId, "old-epoch", secret, now)).status).toBe(403);
    expect((await post(operation.operationId, store.epoch, secret, now - 90)).status).toBe(403);
    expect(executions).toBe(0);
    const deliveries = await Promise.all([app.request("/jobs", signed), app.request("/jobs", signed)]);
    expect(deliveries.every((response) => response.ok)).toBeTrue();
    expect(executions).toBe(1);
    now++;
    const repeat = await post(operation.operationId, store.epoch, secret, now);
    expect(await repeat.json()).toEqual({ processed: false });
    expect(executions).toBe(1);
  } finally {
    await store.close();
  }
});

test("T20 · the worker reconciles an indeterminate one-time effect before completing a run", async () => {
  let now = 1_800_000_000;
  const store = await openStore({ sqlitePath: ":memory:", clock: () => now });
  try {
    const { actor } = await store.createSession();
    const operation = await store.enqueue(actor, command);
    let sent = 0;
    const worker = createWorker({
      store,
      execute: async ({ effects }) => {
        const effect = { name: "pay-a", fingerprint: "mandate-a", source: "channel-a" };
        const prior = await effects.reserve(effect);
        if (prior.phase === "reserved") {
          await effects.prepare(effect, {
            reference: "op-a",
            material: "synthetic",
            validUntil: now + 120,
          });
          if (await effects.beginBroadcast(effect)) sent++;
          throw new Error("untrusted provider details");
        }
        expect(prior.phase).toBe("broadcast");
        expect(prior.attempt?.reference).toBe("op-a");
        await effects.settle(effect, "confirmed", { hash: "op-a" });
        return { state: { complete: true } };
      },
    });
    await worker.runOnce();
    const op = await store.getOperation(actor, operation.operationId);
    expect(op.status).toBe("pending");
    expect(JSON.stringify(op)).not.toContain("provider details");
    expect(await worker.runOnce()).toBeFalse();
    now += 3;
    expect(await worker.drain()).toBe(1);
    expect(sent).toBe(1);
    expect((await store.getOperation(actor, operation.operationId)).status).toBe("succeeded");
  } finally {
    await store.close();
  }
});

test("A domain failure exposes only an allowlisted error code", async () => {
  const store = await openStore({ sqlitePath: ":memory:" });
  try {
    const { actor } = await store.createSession();
    const operation = await store.enqueue(actor, command);
    const worker = createWorker({
      store,
      execute: () => {
        throw new ServiceError("INVALID_PROOF");
      },
    });
    expect(await worker.drain()).toBe(1);
    expect((await store.getOperation(actor, operation.operationId)).error?.code).toBe("INVALID_PROOF");
  } finally {
    await store.close();
  }
});
