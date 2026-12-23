import { expect, test } from "bun:test";
import { type FundingRoute, type Operation, openStore, ServiceError, type Store } from "@steed/db";
import type { Ledger, SavedState } from "@steed/engine";
import { createDeliveryApp, signDelivery } from "@steed/worker";
import { type Fixture, scenario } from "../../../packages/testnet/test/fixture";
import { admission, gateway, upgraded } from "../../../packages/testnet/test/gateway";
import { assemble } from "../src/index";

function service(task: (f: Fixture, store: Store) => Promise<void>) {
  return scenario(async (f) => {
    const store = await openStore({
      sqlitePath: ":memory:",
      network: "testnet",
      epoch: f.options.deployment.epoch,
      clock: f.options.clock,
      encryptionKey: crypto.getRandomValues(new Uint8Array(32)),
    });
    try {
      await task(f, store);
    } finally {
      await store.close();
    }
  });
}

async function guest(store: Store) {
  const { actor, token, view } = await store.createSession();
  const key = crypto.randomUUID();
  function post(target: ReturnType<typeof assemble>["app"], fields = {}) {
    return target.request("/api/v1/runs", {
      method: "POST",
      headers: {
        origin: "http://localhost:4310",
        cookie: `steed_testnet=${token}`,
        "x-csrf-token": view.csrfToken,
        "idempotency-key": key,
        "content-type": "application/json",
      },
      body: JSON.stringify({ kind: "mission", ...fields }),
    });
  }
  return { actor, post };
}

test("T20 · signed delivery and background polling both honor the API's original sponsor", () =>
  service(async (f, store) => {
    const selected = { ...gateway };
    const a = admission(f);
    const queue = async () => {};
    const { app } = assemble({ store, ledger: a.ledger, fundingRoute: selected, queue });
    selected.policyHash = upgraded.policyHash;
    const { actor, post } = await guest(store);
    expect((await post(app, { fundingRoute: null })).status).toBe(400);
    const response = await post(app);
    expect(response.status).toBe(202);
    const submitted = (await response.json()) as Operation;
    expect(JSON.stringify(submitted)).not.toContain(gateway.policyHash);
    const { operationId } = submitted;
    let checks = 0;
    function mismatched(fundingRoute?: FundingRoute) {
      const ledger = fundingRoute ? a.withPin(fundingRoute).ledger : f.ledger;
      return assemble({
        store,
        ledger,
        fundingRoute,
        queue,
        beforeExecute: async () => {
          checks++;
        },
      });
    }
    const old = mismatched();
    expect(await (await post(old.app)).json()).toEqual(submitted);
    const secret = crypto.getRandomValues(new Uint8Array(32));
    const server = createDeliveryApp({ store, worker: old.worker, secret });
    const signed = signDelivery(operationId, store.epoch, secret, store.now());
    expect(await (await server.request("/jobs", signed)).json()).toEqual({ processed: true });
    expect(await store.getOperation(actor, operationId)).toMatchObject({
      status: "pending",
      error: { code: "SERVICE_UNAVAILABLE" },
    });
    for (const [delay, pin] of [
      [2, upgraded],
      [4, { ...gateway, wasmHash: "a1".repeat(32) }],
      [8, { ...gateway, address: f.options.deployment.core }],
    ] as const) {
      f.controls.now += delay;
      expect(await mismatched(pin).worker.runOnce()).toBeTrue();
    }
    expect(checks).toBe(0);
    expect(f.controls.simulated).toBe(0);
    expect(f.signed).toHaveLength(0);
    f.controls.now += 16;
    const matching = assemble({ store, ledger: a.ledger, fundingRoute: gateway });
    expect(await matching.worker.runOnce()).toBeTrue();
    expect((await store.getOperation(actor, operationId)).status).toBe("succeeded");
    expect(f.signed).toHaveLength(1);
    expect(((await (await post(old.app)).json()) as Operation).operationId).toBe(operationId);
    expect(await old.worker.runOnce(operationId)).toBeFalse();
  }));

test("T20 · an unsent legacy start stays direct even after gateway opt-in", () =>
  service(async (f, store) => {
    const { actor } = await store.createSession();
    const start = await store.enqueue(actor, {
      key: crypto.randomUUID(),
      kind: "start",
      input: { kind: "mission" },
    });
    const a = admission(f);
    const pinned = assemble({ store, ledger: a.ledger, fundingRoute: gateway });
    expect(await pinned.worker.runOnce()).toBeTrue();
    expect((await store.getOperation(actor, start.operationId)).status).toBe("pending");
    expect(f.signed).toHaveLength(0);
    f.controls.now += 2;
    await assemble({ store, ledger: f.ledger }).worker.runOnce();
    expect((await store.getOperation(actor, start.operationId)).status).toBe("succeeded");
    expect(f.signed).toHaveLength(1);
  }));

test("T20 · after rotation, a sent start reconciles the original transaction and schedules a core refund", () =>
  service(async (f, store) => {
    const { actor } = await store.createSession();
    const a = admission(f);
    const { operationId, runId } = await store.enqueue(
      actor,
      { key: crypto.randomUUID(), kind: "start", input: { kind: "mission" } },
      gateway,
    );
    f.controls.hidden = true;
    await assemble({ store, ledger: a.ledger, fundingRoute: gateway }).worker.runOnce();
    expect((await store.getOperation(actor, operationId)).status).toBe("pending");
    expect(f.signed).toHaveLength(1);
    a.controls.upgraded = true;
    a.controls.offline = true;
    f.controls.hidden = false;
    f.controls.now += 2;
    const worker = assemble({
      store,
      ledger: a.withPin(upgraded).ledger,
      fundingRoute: upgraded,
    }).worker;
    await worker.runOnce();
    expect((await store.getOperation(actor, operationId)).status).toBe("succeeded");
    expect(f.signed).toHaveLength(1);
    const state = (await store.getRun<SavedState>(actor, runId)).state!;
    f.controls.now = state.agreement.claimEnd + 1;
    expect(await worker.runOnce()).toBeTrue();
    expect((await store.getRun(actor, runId)).terminal).toBeTrue();
    expect(f.signed).toHaveLength(2);
  }));

test("T21 · only pinned starts report a stale admission policy as paused sponsorship", () =>
  service(async (f, store) => {
    const { actor, post } = await guest(store);
    const a = admission(f);
    const job = () => ({ kind: "start", input: { kind: "mission" }, key: crypto.randomUUID() }) as const;
    a.controls.upgraded = true;
    const combined = assemble({ store, ledger: a.ledger, fundingRoute: gateway });
    const stale = await post(combined.app);
    expect(stale.status).toBe(200);
    expect(await stale.json()).toMatchObject({
      status: "failed",
      error: { code: "SPONSOR_PAUSED" },
    });
    expect(f.signed).toHaveLength(0);
    const mismatch: Ledger = {
      ...f.ledger,
      async perform() {
        throw new ServiceError("ARTIFACT_MISMATCH");
      },
    };
    const direct = await store.enqueue(actor, job());
    await assemble({ store, ledger: mismatch }).worker.runOnce();
    expect((await store.getOperation(actor, direct.operationId)).error?.code).toBe("ARTIFACT_MISMATCH");
    a.controls.upgraded = false;
    const active = await store.enqueue(actor, job(), gateway);
    await combined.worker.runOnce();
    const revoke = await store.enqueue(actor, {
      key: crypto.randomUUID(),
      kind: "revoke",
      runId: active.runId,
      input: {},
    });
    await assemble({ store, ledger: mismatch, fundingRoute: gateway }).worker.runOnce();
    expect((await store.getOperation(actor, revoke.operationId)).error?.code).toBe("ARTIFACT_MISMATCH");
  }));
