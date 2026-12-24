import { expect, test } from "bun:test";
import { createServiceClient } from "@steed/api/client";
import {
  type FundingRoute,
  type Operation,
  openStore,
  publicSponsorship,
  ServiceError,
  type Sponsorship,
  type Store,
} from "@steed/db";
import type { Ledger, SavedState } from "@steed/engine";
import type { DeskState, NetworkStatus } from "@steed/engine/desk";
import { createDeliveryApp, signDelivery } from "@steed/worker";
import { type Fixture, scenario } from "../../../packages/testnet/test/fixture";
import { admission, gateway, upgraded } from "../../../packages/testnet/test/gateway";
import { beginJourney, verifyJourneyFunding } from "../../../scripts/testnet-journey";
import { assemble, localPayments } from "../src/index";
import { guardedServer } from "../src/live";

function service(task: (f: Fixture, store: Store) => Promise<void>, sponsorship?: Sponsorship) {
  return scenario(async (f) => {
    const store = await openStore({
      sqlitePath: ":memory:",
      network: "testnet",
      epoch: f.options.deployment.epoch,
      clock: f.options.clock,
      sponsorship,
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

type Progress = Parameters<typeof beginJourney>[0]["state"];
const encode = (route: FundingRoute) => [route.address, route.wasmHash, route.policyHash].join(":");
function loopback(app: ReturnType<typeof assemble>["app"], state: Progress, drop = false) {
  const calls: string[] = [];
  const api = createServiceClient<DeskState>({
    fetch: async (path, init) => {
      calls.push(path);
      const headers = new Headers(init?.headers);
      headers.set("origin", "http://localhost:4310");
      if (state.cookie) headers.set("cookie", state.cookie);
      const res = await app.request(path, { ...init, headers });
      const cookie = res.headers.get("set-cookie")?.split(";")[0];
      if (cookie) state.cookie = cookie;
      if (drop && path === "/api/v1/runs") throw new Error("Lost start response");
      return res;
    },
  });
  return { api, calls };
}

test("Testnet admission · network reports only the current session's room for new work", () =>
  service(async (f, store) => {
    const { app } = assemble({ store, ledger: f.ledger, payments: localPayments() });
    const mine = await store.createSession();
    const other = await store.createSession();
    async function status(token?: string, suggested?: string) {
      const query = suggested ? `?workspaceId=${suggested}` : "";
      const response = await app.request(`/api/v1/network${query}`, {
        headers: token ? { cookie: `steed_testnet=${token}` } : {},
      });
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toContain("no-store");
      expect(response.headers.has("set-cookie")).toBeFalse();
      return response.json() as Promise<NetworkStatus>;
    }
    const both = { mission: true, payments: true };
    const neither = { mission: false, payments: false };
    const baseline = await status();
    expect(baseline.admission).toEqual(both);
    const intent = { key: crypto.randomUUID(), kind: "start", input: { kind: "mission" } } as const;
    const first = await store.enqueue(mine.actor, intent);
    expect(await status(mine.token, other.actor.workspaceId)).toEqual({
      ...baseline,
      admission: { mission: false, payments: true },
    });
    await store.enqueue(mine.actor, {
      key: crypto.randomUUID(),
      kind: "start",
      input: { kind: "payments" },
    });
    expect(await status(mine.token)).toEqual({ ...baseline, admission: neither });
    expect(await status(other.token, mine.actor.workspaceId)).toEqual(baseline);
    expect(await status(undefined, mine.actor.workspaceId)).toEqual(baseline);
    expect(await store.enqueue(mine.actor, intent)).toEqual(first);
    expect(
      (
        await app.request("/api/v1/network", {
          headers: { cookie: `steed_testnet=${mine.token}`, origin: "https://other.invalid" },
        })
      ).status,
    ).toBe(403);
    await store.logout(mine.actor);
    expect(await status(mine.token)).toEqual(baseline);
    expect(f.signed).toHaveLength(0);
  }, publicSponsorship));

test("Testnet admission · a global amount that funds payments need not fund a flight", () =>
  service(
    async (f, store) => {
      const { app } = assemble({ store, ledger: f.ledger, payments: localPayments() });
      const { api } = loopback(app, { keys: {} });
      const available = { mission: false, payments: true };
      expect(await api.network()).toMatchObject({ paused: false, admission: available });
      await api.guest();
      expect(await api.network()).toMatchObject({ paused: false, admission: available });
      await expect(api.start({ kind: "mission" })).rejects.toMatchObject({
        detail: { code: "LIMIT_EXCEEDED" },
      });
      expect(f.signed).toHaveLength(0);
      expect((await api.start({ kind: "payments" })).status).toBe("succeeded");
      expect(await api.network()).toMatchObject({
        paused: true,
        admissionPausedOnly: true,
        admission: { mission: false, payments: false },
      });
      expect(f.signed).toHaveLength(1);
    },
    { ...publicSponsorship, hourXlm: 70 },
  ));

test("public sponsorship · a capped session can restore its run, reconcile and refund without a second start", () =>
  service(
    async (f, store) => {
      const state: Progress = { keys: {} };
      const { app } = assemble({ store, ledger: f.ledger });
      const client = loopback(app, state).api;
      const guest = await client.guest();
      const key = crypto.randomUUID();
      const first = await client.start({ kind: "mission" }, key);
      const { agreement } = (await client.run(first.runId)).state!;
      const reopened = loopback(app, state).api;
      expect(await reopened.restore()).toEqual(guest);
      expect(await reopened.network()).toMatchObject({ paused: true, admissionPausedOnly: true });
      expect(await reopened.start({ kind: "mission" }, key)).toEqual(first);
      const other = loopback(app, { keys: {} }).api;
      await other.guest();
      await expect(other.start({ kind: "payments" })).rejects.toMatchObject({
        detail: { code: "LIMIT_EXCEEDED" },
      });
      expect(f.signed).toHaveLength(1);
      f.controls.now = agreement.claimEnd + 1;
      expect((await reopened.resume(first.runId)).operation?.status).toBe("succeeded");
      expect((await reopened.run(first.runId)).terminal).toBeTrue();
      expect(await reopened.network()).toMatchObject({ paused: true, admissionPausedOnly: true });
      expect(f.signed).toHaveLength(2);
    },
    { ...publicSponsorship, epochXlm: 100 },
  ));

test("T21 · only the public configured route reaches Testnet status, without reading mutable admission", () =>
  service(async (f, store) => {
    const a = admission(f);
    a.controls.offline = true;
    const route = { ...gateway, provider: "private-provider", metadata: "operator only" };
    const pinned = assemble({ store, ledger: a.ledger, fundingRoute: route });
    const direct = assemble({ store, ledger: f.ledger });
    const { api } = loopback(pinned.app, { keys: {} });
    const status = await api.network<NetworkStatus>();
    expect(status.fundingRoute).toEqual(gateway);
    expect(JSON.stringify(status)).not.toContain("private-provider");
    expect(await api.health()).toEqual({ network: "testnet", ok: true, paused: false });
    const plain = loopback(direct.app, { keys: {} });
    expect((await plain.api.network<NetworkStatus>()).fundingRoute).toBeNull();
    expect(a.controls.reads).toBe(0);
  }));

test("T20 / T21 · a returning guest wakes only an existing due refund during an admission pause", () =>
  service(async (f, store) => {
    const state: Progress = { keys: {} };
    const { app } = assemble({ store, ledger: f.ledger });
    const first = loopback(app, state).api;
    const session = await first.guest();
    const { runId } = await first.start({ kind: "mission", deviation: true });
    const { agreement } = (await first.run(runId)).state!;
    expect(f.signed).toHaveLength(1);
    await store.setPaused(true);
    await expect(first.start({ kind: "mission" })).rejects.toMatchObject({
      detail: { code: "SPONSOR_PAUSED" },
    });

    const reopened = loopback(app, state).api;
    expect(await reopened.restore()).toEqual(session);
    expect(await reopened.network()).toMatchObject({ paused: true, admissionPausedOnly: true });
    expect(await reopened.resume(runId)).toEqual({ operation: null });
    f.controls.now = agreement.claimEnd + 1;
    const other = loopback(app, { keys: {} }).api;
    await other.guest();
    await expect(other.resume(runId)).rejects.toMatchObject({ status: 404 });

    const stopped = guardedServer({ role: "api", writing: false }, async () => {}, false).route(
      "/",
      assemble({ store, ledger: f.ledger, enabled: false }).app,
    );
    const denied = await stopped.request(`/api/v1/runs/${runId}/resume`, {
      method: "POST",
      headers: {
        origin: "http://localhost:4310",
        cookie: state.cookie!,
        "x-csrf-token": session.csrfToken,
        "content-type": "application/json",
        "idempotency-key": crypto.randomUUID(),
      },
      body: "{}",
    });
    expect(denied.status).toBe(503);
    expect(f.signed).toHaveLength(1);
    expect((await reopened.resume(runId)).operation?.status).toBe("succeeded");
    expect((await reopened.run(runId)).terminal).toBeTrue();
    expect(await reopened.resume(runId)).toEqual({ operation: null });
    expect(await reopened.runs()).toHaveLength(1);
    expect(f.signed).toHaveLength(2);
  }));

test("T21 · a new journey requires the independently configured pin before session creation or funding", () =>
  service(async (f, store) => {
    const pin = f.options.deployment;
    const state: Progress = { keys: {} };
    const { api, calls } = loopback(assemble({ store, ledger: f.ledger }).app, state);
    const status = await api.network<NetworkStatus>();
    const args = { api, state, pin, input: { kind: "mission" } as const, save: () => {} };
    for (const [fundingRoute, configured] of [
      [undefined, undefined],
      [null, encode(gateway)],
      [gateway, undefined],
      [gateway, encode(upgraded)],
      [gateway, encode({ ...gateway, wasmHash: "42".repeat(32) })],
      [gateway, encode({ ...gateway, address: pin.core })],
    ] as const) {
      await expect(
        beginJourney({ ...args, status: { ...status, fundingRoute }, configured }),
      ).rejects.toThrow("STEED_FUNDING_GATEWAY");
    }
    await expect(beginJourney({ ...args, status: { ...status, paused: true } })).rejects.toThrow(
      "paused",
    );
    expect(calls).toEqual(["/api/v1/network"]);
    expect(state.keys.start).toBeUndefined();
    expect(f.signed).toHaveLength(0);
    await api.guest();
    state.fundingRoute = gateway;
    state.keys.start = crypto.randomUUID();
    await expect(beginJourney({ ...args, status })).rejects.toThrow("original sponsor policy");
    expect(calls).not.toContain("/api/v1/runs");
  }));

for (const pinned of [true, false]) {
  test(`T20 · a lost ${pinned ? "gateway" : "direct"} start response recovers its original funding under a changed service`, () =>
    service(async (f, store) => {
      const pin = f.options.deployment;
      const a = admission(f);
      const direct = assemble({ store, ledger: f.ledger });
      const gated = assemble({ store, ledger: a.ledger, fundingRoute: gateway });
      const state: Progress = { keys: {} };
      let checkpoint: Progress = { keys: {} };
      const first = loopback((pinned ? gated : direct).app, state, true);
      const input = { kind: "mission" } as const;
      await expect(
        beginJourney({
          pin,
          state,
          input,
          api: first.api,
          configured: pinned ? encode(gateway) : undefined,
          status: await first.api.network<NetworkStatus>(),
          save: () => {
            checkpoint = structuredClone(state);
          },
        }),
      ).rejects.toMatchObject({ status: 0 });
      expect(checkpoint.keys.start).toBeDefined();
      expect(checkpoint.runId).toBeUndefined();
      expect(checkpoint.fundingRoute).toEqual(pinned ? gateway : null);
      expect(f.signed).toHaveLength(1);
      await store.setPaused(true);
      a.controls.offline = true;
      const { api, calls } = loopback((pinned ? direct : gated).app, checkpoint);
      const restart = async () =>
        beginJourney({
          pin,
          input,
          api,
          state: checkpoint,
          save: () => {},
          configured: pinned ? undefined : encode(gateway),
          status: await api.network<NetworkStatus>(),
        });
      const { job, original } = await restart();
      expect(job.status).toBe("succeeded");
      expect(checkpoint.runId).toBe(job.runId);
      expect(original).toEqual(pinned ? gateway : null);
      expect(await restart()).toEqual({ job, original });
      expect(calls).not.toContain("/api/v1/runs");
      const run = (await api.run(job.runId)).state!;
      const id = run.agreement.id;
      const funding = run.history.find((item) => item.method === "fund")!.confirmed!;
      const tx = f.transactions.get(funding.hash)!;
      const snapshot = f.jobs.get(id)!;
      verifyJourneyFunding(pin, id, snapshot, tx, funding, original);
      expect(() =>
        verifyJourneyFunding(pin, id, snapshot, tx, funding, pinned ? upgraded : gateway),
      ).toThrow();
      expect(() =>
        verifyJourneyFunding(
          pin,
          id,
          snapshot,
          tx,
          { ...funding, ledger: funding.ledger + 1 },
          original,
        ),
      ).toThrow();
      expect(f.signed).toHaveLength(1);
    }));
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
