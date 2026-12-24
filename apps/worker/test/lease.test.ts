import { expect, test } from "bun:test";
import { openStore, ServiceError } from "@steed/db";
import { testDatabase } from "../../../packages/db/test/database";
import { createDeliveryApp, createWorker, signDelivery } from "../src";

async function setup(leaseSeconds: number) {
  const clock = { now: 1_800_000_000 };
  const store = await openStore({
    ...testDatabase(),
    epoch: crypto.randomUUID(),
    encryptionKey: crypto.getRandomValues(new Uint8Array(32)),
    clock: () => clock.now,
    leaseSeconds,
  });
  const { actor } = await store.createSession();
  const { runId, operationId } = await store.enqueue(actor, {
    kind: "start",
    key: crypto.randomUUID(),
    input: { kind: "payments" },
  });
  return { store, actor, runId, operationId, clock };
}

test("T20 · a transient heartbeat failure does not discard a result after renewal", async () => {
  const { store, actor, operationId, clock } = await setup(3);
  const renewed = Promise.withResolvers<void>();
  let beats = 0;
  const worker = createWorker({
    store: {
      ...store,
      async heartbeat(lease) {
        clock.now++;
        if (++beats === 1) throw Error("temporarily disconnected");
        await store.heartbeat(lease);
        renewed.resolve();
      },
    },
    execute: async () => {
      await renewed.promise;
      clock.now++; // The original deadline has passed. The renewed lease is valid.
      return { state: { confirmed: true }, terminal: true };
    },
  });
  try {
    await worker.runOnce(operationId);
    expect(beats).toBe(2);
    expect((await store.getOperation(actor, operationId)).status).toBe("succeeded");
    expect(await worker.runOnce(operationId)).toBe(false);
  } finally {
    await store.close();
  }
});

test("T20 · a lost heartbeat lease cannot complete or fail another owner's operation", async () => {
  const { store, actor, operationId, clock } = await setup(1);
  const started = Promise.withResolvers<void>();
  const stale = Promise.withResolvers<void>();
  let writes = 0;
  const worker = createWorker({
    store: {
      ...store,
      async heartbeat(lease) {
        try {
          await store.heartbeat(lease);
        } catch (error) {
          stale.resolve();
          throw error;
        }
      },
      async complete(...args) {
        writes++;
        return store.complete(...args);
      },
      async fail(...args) {
        writes++;
        return store.fail(...args);
      },
    },
    execute: async () => {
      started.resolve();
      await stale.promise;
      await Bun.sleep(0);
      return { state: { owner: "old" } };
    },
  });
  try {
    const first = worker.runOnce(operationId);
    await started.promise;
    clock.now++;
    const replacement = (await store.take(operationId))!;
    await first;
    expect(writes).toBe(0);
    expect((await store.getOperation(actor, operationId)).status).toBe("running");
    await store.complete(replacement.lease, { state: { owner: "new" } });
    expect((await store.getRun(actor, replacement.lease.runId)).state).toEqual({ owner: "new" });
  } finally {
    await store.close();
  }
});

for (const committed of [false, true]) {
  test(`T20 · disconnect ${committed ? "after" : "before"} commit retries only the original write`, async () => {
    const { store, actor, operationId, runId } = await setup(45);
    const tokens: string[] = [];
    let failures = 0;
    let executions = 0;
    const worker = createWorker({
      store: {
        ...store,
        async complete(lease, output) {
          tokens.push(lease.token);
          if (tokens.length === 1) {
            if (committed) await store.complete(lease, output);
            throw Error("lost database response");
          }
          return store.complete(lease, output);
        },
        async fail(...args) {
          failures++;
          return store.fail(...args);
        },
      },
      execute: () => ({ state: { executions: ++executions }, events: [{ type: "confirmed" }] }),
    });
    try {
      await worker.runOnce(operationId);
      expect(tokens).toHaveLength(2);
      expect(tokens[0]).toBe(tokens[1]);
      expect(failures).toBe(0);
      expect(executions).toBe(1);
      expect((await store.getOperation(actor, operationId)).status).toBe("succeeded");
      expect(await store.getEvents(actor, runId, 0)).toHaveLength(1);
    } finally {
      await store.close();
    }
  });
}

test("T20 · a prolonged completion outage leaves one confirmed effect for the next lease", async () => {
  const { store, actor, clock, operationId } = await setup(45);
  const secret = crypto.getRandomValues(new Uint8Array(32));
  let writes = 0;
  let broadcasts = 0;
  const worker = createWorker({
    store: {
      ...store,
      async complete(...args) {
        if (++writes <= 2) throw Error("private driver details");
        return store.complete(...args);
      },
    },
    execute: async ({ effects }) => {
      const effect = { name: "pay", source: "channel", fingerprint: "agreement" };
      const prior = await effects.reserve(effect);
      if (prior.phase === "reserved") {
        await effects.prepare(effect, {
          reference: "tx",
          material: "fixture",
          validUntil: clock.now + 90,
        });
        if (await effects.beginBroadcast(effect)) broadcasts++;
        await effects.settle(effect, "confirmed", { hash: "tx" });
      } else if (prior.phase !== "confirmed") throw Error("expected the saved payment");
      return { state: { complete: true } };
    },
  });
  const app = createDeliveryApp({ store, worker, secret });
  const post = () => app.request("/jobs", signDelivery(operationId, store.epoch, secret, clock.now));
  try {
    const response = await post();
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "DELIVERY_UNAVAILABLE" });
    expect(writes).toBe(2);
    expect((await store.getOperation(actor, operationId)).status).toBe("running");
    expect(await (await post()).json()).toEqual({ processed: false });
    clock.now += 45;
    expect(await (await post()).json()).toEqual({ processed: true });
    expect((await store.getOperation(actor, operationId)).status).toBe("succeeded");
    expect(broadcasts).toBe(1);
  } finally {
    await store.close();
  }
});

test("T20 · a rejected output stays failed if the database loses its failure acknowledgement", async () => {
  const { store, actor, operationId } = await setup(45);
  let writes = 0;
  const worker = createWorker({
    store: {
      ...store,
      async fail(...args) {
        writes++;
        await store.fail(...args);
        throw new ServiceError("SERVICE_UNAVAILABLE");
      },
    },
    execute: () => ({ state: null }),
  });
  try {
    await worker.runOnce(operationId);
    expect(writes).toBe(2);
    expect(await store.getOperation(actor, operationId)).toMatchObject({
      status: "failed",
      error: { code: "PROCESSING_FAILED" },
    });
  } finally {
    await store.close();
  }
});
