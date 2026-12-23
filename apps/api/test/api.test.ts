import { expect, test } from "bun:test";
import { type Execute, openStore, type PublicSession, ServiceError, type Store } from "@steed/db";
import { SQL } from "bun";
import { Hono } from "hono";
import { testDatabase } from "../../../packages/db/test/database.ts";
import { ClientError, createServiceClient } from "../src/client.ts";
import { createApi, type ServiceEnv } from "../src/index.ts";

const origin = "http://localhost:4310";
const base = "/api/v1";
const privateValue = "synthetic-private-location";
const fakeProof = {
  protocol: "groth16" as const,
  curve: "bn128" as const,
  pi_a: ["1", "2", "1"],
  pi_b: [
    ["1", "2"],
    ["3", "4"],
    ["1", "0"],
  ],
  pi_c: ["1", "2", "1"],
};
const claim = { revision: 0, proof: fakeProof, publicSignals: ["1", "2", "3", "4", "5", "6"] };
const execute: Execute = ({ kind, runId }) => ({
  state: { privateValue, action: kind },
  events: [{ type: kind, payload: privateValue }],
  ...(kind === "claims" ? { receipt: { publicId: runId, bundle: { sample: true } } } : {}),
});

function browser(app: { request: (url: string, init?: RequestInit) => Response | Promise<Response> }) {
  let cookie = "";
  let csrf = "";
  const fetch = async (url: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    if (!headers.has("origin")) headers.set("origin", origin);
    if (cookie) headers.set("cookie", cookie);
    const response = await app.request(url, { ...init, headers });
    const incoming = response.headers.get("set-cookie");
    if (incoming) cookie = incoming.split(";")[0] ?? "";
    return response;
  };
  const post = (
    path: string,
    data: object,
    key = "request-key-1",
    custom: Record<string, string> = {},
  ) =>
    fetch(base + path, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "idempotency-key": key,
        "x-csrf-token": csrf,
        ...custom,
      },
      body: JSON.stringify(data),
    });
  async function guest() {
    const response = await post("/guest-sessions", {});
    const session = (await response.json()) as PublicSession;
    csrf = session.csrfToken;
    return session;
  }
  return { fetch, post, guest, cookie: () => cookie, client: createServiceClient({ fetch }) };
}

// Hold the test epoch row from a sixth connection until PostgreSQL confirms all
// five application connections are waiting. This fixture only runs on the private socket.
async function saturate(url: string, store: Store, exercise: () => Promise<void>) {
  const holder = new SQL(url, { max: 1 });
  let blockers: Promise<void>[] = [];
  try {
    await holder.begin(async (q) => {
      await q`SELECT epoch FROM steed_epoch WHERE epoch=${store.epoch} FOR UPDATE`;
      blockers = Array.from({ length: 5 }, () => store.setPaused(true));
      let waiting = 0;
      for (let i = 0; i < 150 && waiting < blockers.length; i++) {
        const [locks] = await q`SELECT COUNT(*) AS waiting FROM pg_locks WHERE NOT granted`;
        waiting = Number(locks.waiting);
        if (waiting < blockers.length) await Bun.sleep(10);
      }
      expect(waiting).toBe(5);
      expect(store.saturated()).toBeTrue();
      // Fail the test and release the held connections if admission ever starts waiting.
      const timeout = Promise.withResolvers<never>();
      const timer = setTimeout(() => timeout.reject(Error("Admission queued under pressure")), 1500);
      try {
        await Promise.race([exercise(), timeout.promise]);
      } finally {
        clearTimeout(timer);
      }
    });
  } finally {
    await Promise.all(blockers);
    await holder.close();
  }
}

const connection = testDatabase();
test(`T20 / T21 · ${connection.postgresUrl ? "PostgreSQL pool saturation" : "simulated pressure"} limits admission but preserves confirmation, claims and refunds`, async () => {
  let now = 1_800_000_000;
  const store = await openStore({
    ...connection,
    clock: () => now,
    epoch: crypto.randomUUID(),
    network: "testnet",
    encryptionKey: crypto.getRandomValues(new Uint8Array(32)),
    limits: { activeGlobal: 3 },
  });
  try {
    let simulated = false;
    let broadcasts = 0;
    const app = createApi({
      store: { ...store, saturated: () => simulated || store.saturated() },
      execute: async (ctx) => {
        if (ctx.kind === "start" && ctx.input.kind === "payments") {
          const effect = { name: "funding", source: "test-sponsor", fingerprint: ctx.runId };
          const prior = await ctx.effects.reserve(effect);
          if (prior.phase === "reserved") {
            await ctx.effects.prepare(effect, {
              reference: "original-id",
              material: "fixture",
              validUntil: now + 30,
            });
            if (await ctx.effects.beginBroadcast(effect)) broadcasts++;
            throw new ServiceError("PENDING_CHAIN");
          }
          if (prior.phase !== "broadcast" || prior.attempt?.reference !== "original-id")
            throw Error("Wrong attempt");
          await ctx.effects.settle(effect, "confirmed", { hash: prior.attempt.reference });
        }
        return {
          state: { action: ctx.kind },
          terminal: ctx.kind === "claims" || ctx.kind === "close",
          closeAt: ctx.kind === "start" && ctx.input.deviation ? now + 2 : undefined,
        };
      },
    });
    const user = browser(app);
    const session = await user.guest();
    const client = user.client;
    const funded = await client.start({ kind: "mission" });
    const held = await client.start({ kind: "mission", deviation: true });
    const broadcast = await client.start({ kind: "payments" }, "find-broadcast");
    expect(broadcast.status).toBe("pending");
    await store.setPaused(true);
    now += 3;
    const restore = () =>
      Promise.all([
        client.findStart("find-broadcast"),
        client.resume(broadcast.runId),
        client.claim(funded.runId, claim),
        client.resume(held.runId),
        user.guest(),
      ]);
    let recovered!: ReturnType<typeof restore>;
    async function exercise() {
      for (const res of await Promise.all([
        user.post("/runs", { kind: "mission" }, "must-never-enqueue"),
        user.post("/draft", { kind: "mission" }),
        browser(app).post("/guest-sessions", {}),
      ])) {
        expect(res.status).toBe(429);
        expect(res.headers.get("Retry-After")).toBe("1");
        expect(res.headers.get("Cache-Control")).toContain("no-store");
        expect(await res.json()).toMatchObject({ error: { code: "LIMIT_EXCEEDED", retryable: true } });
      }
      // Start the recovery requests while the pool is full, then release it before awaiting.
      recovered = restore();
    }
    if (connection.postgresUrl) await saturate(connection.postgresUrl, store, exercise);
    else {
      simulated = true;
      await exercise();
      simulated = false;
    }
    const [lookup, confirmed, paid, refund, restored] = await recovered;
    expect(lookup.operation?.operationId).toBe(broadcast.operationId);
    expect(confirmed.operation?.status).toBe("succeeded");
    expect(paid.status).toBe("succeeded");
    expect(refund.operation?.status).toBe("succeeded");
    expect(restored.workspaceId).toBe(session.workspaceId);
    expect((await client.run(held.runId)).state).toEqual({ action: "close" });
    expect(broadcasts).toBe(1);
    expect(store.saturated()).toBeFalse();
    expect((await client.findStart("must-never-enqueue")).operation).toBeNull();
    expect((await client.start({ kind: "payments" }, "find-broadcast")).operationId).toBe(
      broadcast.operationId,
    );
    await store.setPaused(false);
    expect((await client.start({ kind: "mission" })).status).toBe("succeeded");
  } finally {
    await store.close();
  }
});

test("T12 / T22 · a private run can be resumed, while a public link reads only its explicit bundle", async () => {
  const store = await openStore({ sqlitePath: ":memory:" });
  try {
    const app = createApi({ store, execute });
    const first = browser(app);
    const second = browser(app);
    const actor = await first.client.guest();
    expect((await first.client.session()).workspaceId).toBe(actor.workspaceId);
    expect((await second.client.guest()).workspaceId).not.toBe(actor.workspaceId);
    const start = await first.client.start({ kind: "mission" }, "first-request");
    expect(start.status).toBe("succeeded");
    expect(await first.client.start({ kind: "mission" }, "first-request")).toEqual(start);
    const fresh = createServiceClient({ fetch: first.fetch });
    expect((await fresh.runs()).length).toBe(1);
    expect((await fresh.run(start.runId)).state).toEqual({ privateValue, action: "start" });
    expect((await second.client.runs()).length).toBe(0);
    for (const route of [
      "/runs/" + start.runId,
      "/runs/" + start.runId + "/events",
      "/operations/" + start.operationId,
    ]) {
      const response = await second.fetch(base + route);
      expect(response.status).toBe(404);
      expect(response.headers.get("cache-control")).toContain("no-store");
      expect(await response.text()).not.toContain(privateValue);
    }
    const completed = await fresh.claim(start.runId, claim);
    expect(completed.status).toBe("succeeded");
    expect((await fresh.events(start.runId, 1)).cursor).toBe(2);
    await expect(fresh.revoke(start.runId, { func: "YQ==", auth: ["YQ=="] })).rejects.toBeInstanceOf(
      ClientError,
    );
    expect((await fresh.revoke(start.runId)).status).toBe("succeeded");
    const guest = browser(app);
    expect(await guest.client.receipt(start.runId)).toEqual({ sample: true });
    const link = await app.request(base + "/public/receipts/" + start.runId);
    expect(await link.json()).toEqual({ sample: true });
    await first.client.logout();
    await expect(first.client.session()).rejects.toBeInstanceOf(ClientError);
  } finally {
    await store.close();
  }
});

test("T16 · reject cross-origin, missing CSRF, untyped extra fields, claim witnesses and irrelevant options", async () => {
  const store = await openStore({ sqlitePath: ":memory:" });
  try {
    const app = createApi({ store, execute });
    const user = browser(app);
    expect(
      (await user.post("/guest-sessions", {}, "guest-session", { origin: "https://untrusted.invalid" }))
        .status,
    ).toBe(403);
    await user.guest();
    const start = { kind: "payments" };
    const badHeaders: Record<string, string>[] = [
      { origin: "null" },
      { "x-csrf-token": "no" },
      { "sec-fetch-site": "cross-site" },
    ];
    for (const bad of badHeaders) {
      expect((await user.post("/runs", start, "guest-start", bad)).status).toBe(403);
    }
    for (const body of [
      { kind: "other" },
      { ...start, deviation: true },
      { ...start, payee: "bad" },
      { kind: "mission", rail: "x402" },
      { ...start, fee: -1 },
    ]) {
      expect((await user.post("/runs", body)).status).toBe(400);
    }
    expect((await user.post("/runs", start, "")).status).toBe(400);
    const valid = await user.post("/runs", start);
    expect(valid.status).toBe(200);
    expect((await user.post("/runs", { kind: "mission" })).status).toBe(409);
    const op = (await valid.json()) as { runId: string };
    const path = "/runs/" + op.runId;
    expect((await user.post(path + "/deviation", {}, "invalid-action")).status).toBe(400);
    for (const body of [
      { ...claim, witness: [1, 2] },
      { ...claim, publicSignals: ["1"] },
      { ...claim, proof: { ...fakeProof, privateValue } },
    ]) {
      expect((await user.post(path + "/claims", body, "invalid-claim")).status).toBe(400);
    }
    expect((await user.post(path + "/finish", {}, "stale-request", { "if-match": "0" })).status).toBe(
      409,
    );
  } finally {
    await store.close();
  }
});

test("T22 · private run list and detail both strip worker-only fields", async () => {
  const store = await openStore({ sqlitePath: ":memory:" });
  try {
    const app = createApi({
      store,
      execute: () => ({ state: { action: "start", replay: privateValue } }),
      projectState: (state) => ({ action: state.action }),
    });
    const { client } = browser(app);
    await client.guest();
    const { runId } = await client.start({ kind: "mission" });
    expect((await client.run(runId)).state).toEqual({ action: "start" });
    expect((await client.runs())[0]?.state).toEqual({ action: "start" });
  } finally {
    await store.close();
  }
});

test("T13 · authenticated draft, principal-bound sponsorship and session revocation", async () => {
  const store = await openStore({ sqlitePath: ":memory:" });
  try {
    const owner = "G" + "A".repeat(55);
    const auth = new Hono<ServiceEnv>();
    auth.post("/verify", async (c) => c.json(await c.get("upgradeSession")(owner)));
    auth.post("/revoke", async (c) => {
      await c.get("revokeSessions")(owner);
      return c.json({ ok: true });
    });
    const app = createApi({
      store,
      auth,
      execute,
      draft: (actor, input) => ({ user: actor.principalId, kind: input.kind }),
    });
    const user = browser(app);
    await user.guest();
    const oldCookie = user.cookie();
    const login = await user.post("/auth/verify", {});
    expect(login.headers.get("x-csrf-token")).toBeTruthy();
    expect(user.cookie()).not.toBe(oldCookie);
    const fresh = await user.guest();
    expect(fresh.principalId).toBe(owner);
    const draft = await user.post("/draft", { kind: "mission" });
    expect(await draft.json()).toEqual({ kind: "mission", user: owner });
    expect(await user.client.runs()).toEqual([]);
    const approval = {
      nonce: "c".repeat(64),
      owner,
      expires: store.now() + 30,
      func: "YQ==",
      auth: ["YQ=="],
    };
    expect((await user.post("/runs", { kind: "mission" })).status).toBe(403);
    const launch = await user.post("/runs", { kind: "mission", approval });
    expect(launch.status).toBe(200);
    const { runId } = (await launch.json()) as { runId: string };
    expect((await user.post(`/runs/${runId}/revoke`, {}, "missing-signature")).status).toBe(403);
    expect((await user.post(`/runs/${runId}/revoke`, approval, "extra-fields")).status).toBe(400);
    expect((await user.client.revoke(runId, { func: "YQ==", auth: ["YQ=="] })).status).toBe("succeeded");
    expect((await user.post("/runs", { kind: "mission", approval }, "replayed-approval")).status).toBe(
      409,
    );
    expect((await user.post("/auth/revoke", {})).status).toBe(200);
    expect((await user.fetch(base + "/guest-sessions")).status).toBe(401);
  } finally {
    await store.close();
  }
});

test("T20 · a failed queue notification preserves the original operation and never leaks internal errors", async () => {
  const store = await openStore({ sqlitePath: ":memory:" });
  try {
    const app = createApi({
      store,
      onEnqueued: async () => {
        throw new Error(privateValue);
      },
      networkStatus: () => {
        throw new Error(privateValue);
      },
    });
    const b = browser(app);
    await b.guest();
    const first = await b.post("/runs", { kind: "mission" });
    const repeat = await b.post("/runs", { kind: "mission" });
    expect(first.status).toBe(202);
    expect(await repeat.json()).toEqual(await first.json());
    expect(await store.take()).toBeTruthy();
    expect(await store.take()).toBeNull();
    const status = await app.request(base + "/network");
    expect(status.status).toBe(503);
    expect(await status.text()).not.toContain(privateValue);
  } finally {
    await store.close();
  }
});

test("HTTPS uses host-only Secure session cookies", async () => {
  const store = await openStore({ sqlitePath: ":memory:" });
  try {
    expect(() => createApi({ store, origins: ["http://demo.invalid"] })).toThrow();
    const app = createApi({ store, origins: ["https://demo.invalid"] });
    const response = await app.request(base + "/guest-sessions", {
      method: "POST",
      headers: { origin: "https://demo.invalid", "content-type": "application/json" },
      body: "{}",
    });
    const cookie = response.headers.get("set-cookie")!;
    for (const part of ["__Host-steed=", "Path=/", "Secure", "HttpOnly", "SameSite=Strict"])
      expect(cookie).toContain(part);
    expect(cookie).not.toContain("Domain=");
  } finally {
    await store.close();
  }
});

test("A new tab can locate its interrupted funding by request key and wake only its own due work", async () => {
  let time = 1800000000;
  const store = await openStore({ sqlitePath: ":memory:", clock: () => time });
  const runs: string[] = [];
  const scheduled: Execute = ({ kind }) => {
    runs.push(kind);
    if (kind === "start") return { state: { kind }, finishAt: time + 5, closeAt: time + 50 };
    if (kind === "finish") return { state: { kind }, finishAt: null };
    if (kind !== "close") throw Error("Unexpected work");
    return { state: { kind }, terminal: true };
  };
  try {
    const app = createApi({ store, execute: scheduled });
    const first = browser(app),
      other = browser(app);
    await first.client.guest();
    await other.client.guest();
    const key = crypto.randomUUID();
    const op = await first.client.start({ kind: "mission" }, key);
    const tab = createServiceClient({ fetch: first.fetch });
    expect((await tab.findStart(key)).operation).toEqual(op);
    expect((await other.client.findStart(key)).operation).toBeNull();
    expect((await tab.run(op.runId)).kind).toBe("mission");
    expect((await tab.resume(op.runId)).operation).toBeNull();
    const next = await other.client.start({ kind: "payments" });
    time += 5;
    await expect(other.client.resume(op.runId)).rejects.toMatchObject({ status: 404 });
    const concurrent = await Promise.all([tab.resume(op.runId), first.client.resume(op.runId)]);
    expect(concurrent.some((r) => r.operation?.status === "succeeded")).toBe(true);
    expect((await other.client.run(next.runId)).state).toEqual({ kind: "start" });
    expect((await tab.resume(op.runId)).operation).toBeNull();
    time += 45;
    expect((await tab.resume(op.runId)).operation?.status).toBe("succeeded");
    expect((await tab.run(op.runId)).terminal).toBe(true);
    expect((await tab.resume(op.runId)).operation).toBeNull();
    expect(runs).toEqual(["start", "start", "finish", "close"]);
  } finally {
    await store.close();
  }
});
test("T20 / T21 · concurrent retries do not flood hosted delivery or strand a suspended notification", async () => {
  let now = 1_800_000_000;
  const store = await openStore({ sqlitePath: ":memory:", clock: () => now, leaseSeconds: 5 });
  const first = Promise.withResolvers<void>();
  const second = Promise.withResolvers<void>();
  const stalled = Promise.withResolvers<void>();
  const retry = Promise.withResolvers<void>();
  const notices: string[] = [];
  let executions = 0;
  const app = createApi({
    store,
    async onEnqueued(id) {
      notices.push(id);
      if (notices.length === 1) {
        first.resolve();
        return stalled.promise;
      }
      if (notices.length === 2) {
        second.resolve();
        return retry.promise;
      }
      const job = await store.take(id);
      if (!job) throw Error("Expected a single active operation");
      await store.complete(job.lease, { state: { count: ++executions } });
    },
  });
  try {
    const { client } = browser(app);
    await client.guest();
    const start = () => client.start({ kind: "payments" }, "one-start");
    const original = start();
    await first.promise;
    const op = (await client.findStart("one-start")).operation!;
    const resume = () => client.resume(op.runId).then(({ operation }) => operation);
    const responses = await Promise.all(
      Array.from({ length: 10 }, (_, i) => (i % 2 ? start() : resume())),
    );
    expect(responses.every((item) => item?.operationId === op.operationId)).toBeTrue();
    expect(notices).toEqual([op.operationId]);
    now += store.leaseSeconds;
    const replacement = resume();
    await second.promise;
    stalled.resolve();
    expect(await original).toEqual(op);
    // The first callback must not clear its newer replacement's in-flight marker.
    expect(await resume()).toEqual(op);
    expect(notices).toHaveLength(2);
    retry.reject(Error("Queue temporarily unavailable"));
    expect(await replacement).toEqual(op);
    expect(await resume()).toMatchObject({ operationId: op.operationId, status: "succeeded" });
    expect(await resume()).toBeNull();
    expect(notices).toEqual(Array(3).fill(op.operationId));
    expect(executions).toBe(1);
  } finally {
    stalled.resolve();
    retry.resolve();
    await store.close();
  }
});

test("A suspended delivery can be re-sent without initiating another funding intent", async () => {
  const store = await openStore({
    sqlitePath: ":memory:",
    network: "testnet",
    epoch: "testnet-test",
    encryptionKey: new Uint8Array(32).fill(33),
  });
  const sent: string[] = [];
  const app = createApi({
    store,
    onEnqueued: async (operation) => {
      sent.push(operation);
    },
  });
  const a = browser(app);
  try {
    await a.client.guest();
    expect(a.cookie()).toStartWith("steed_testnet=");
    const intent = await a.client.start({ kind: "payments", rail: "mpp" });
    expect(intent.status).toBe("queued");
    const resumed = await a.client.resume(intent.runId);
    expect(resumed.operation).toEqual(intent);
    expect(sent).toEqual([intent.operationId, intent.operationId]);
    const pending = await store.take(intent.operationId);
    expect(pending?.context.kind).toBe("start");
    expect(await a.client.resume(intent.runId)).toEqual({ operation: null });
    expect((await a.client.runs()).length).toBe(1);
  } finally {
    await store.close();
  }
});

test("T12 / T19 · live progress stays scoped to the active private payment detail", async () => {
  const store = await openStore({
    sqlitePath: ":memory:",
    network: "testnet",
    epoch: crypto.randomUUID(),
    encryptionKey: crypto.getRandomValues(new Uint8Array(32)),
  });
  try {
    const app = createApi<{ count: number; workerOnly: string }>({
      store,
      projectState: (state) => ({ count: state.count }),
    });
    const owner = browser(app);
    const other = browser(app);
    await owner.guest();
    await other.guest();
    const { runId, operationId } = await owner.client.start({ kind: "payments" });
    const initial = await store.take(operationId);
    if (!initial) throw new Error("Missing initial lease");
    const secret = "signed-credential-never-projected";
    await store.complete(initial.lease, {
      state: { count: 0, workerOnly: secret },
      receipt: { publicId: runId, bundle: { public: true } },
    });
    const path = `/runs/${runId}`;
    expect((await owner.post(`${path}/finish`, { progress: { transfers: [3] } })).status).toBe(400);
    const command = await owner.client.command(runId, "finish");
    const job = await store.take(command.operationId);
    if (!job) throw new Error("Missing payment lease");
    const id = "7".repeat(64);
    const transfer = {
      name: `core.${id}.pay_once.0`,
      source: "private-payer",
      fingerprint: "wallet-key",
    };
    const attempt = { reference: "opaque-transaction", material: secret, validUntil: store.now() + 120 };
    const journal = job.context.effects;
    await journal.reserve(transfer);
    await journal.prepare(transfer, attempt);
    await journal.beginBroadcast(transfer);
    expect((await owner.client.run(runId)).progress?.transfers).toEqual([]);
    await journal.settle(transfer, "confirmed", { privateValue });
    const live = await owner.fetch(`${base}${path}?transfers=3&report=confirmed`);
    expect(live.headers.get("cache-control")).toBe("private, no-store");
    const text = await live.text();
    expect(JSON.parse(text)).toMatchObject({
      revision: 1,
      state: { count: 0 },
      progress: { action: "finish", status: "running", transfers: [0], report: "awaiting" },
    });
    for (const field of [
      secret,
      id,
      command.operationId,
      transfer.source,
      transfer.fingerprint,
      attempt.reference,
      privateValue,
      job.lease.token,
    ])
      expect(text).not.toContain(field);
    expect((await owner.client.runs())[0]).not.toHaveProperty("progress");
    expect(await owner.client.operation(command.operationId)).not.toHaveProperty("progress");
    expect(await owner.client.events(runId)).toEqual({ events: [], cursor: 0 });
    expect(await other.client.receipt(runId)).toEqual({ public: true });
    expect(await other.client.latestReceipt(runId)).toEqual({ public: true });
    expect((await other.fetch(base + path)).status).toBe(404);
    expect((await app.request(base + path)).status).toBe(401);
    expect(
      (await owner.fetch(base + path, { headers: { "sec-fetch-site": "cross-site" } })).status,
    ).toBe(403);
    const stale = new AbortController();
    const poll = createServiceClient({
      fetch: async (url, init) => {
        const response = await owner.fetch(url, init);
        await store.complete(job.lease, { state: { count: 1, workerOnly: secret } });
        stale.abort();
        return response;
      },
    });
    await expect(poll.run(runId, stale.signal)).rejects.toMatchObject({ name: "AbortError" });
    const result = await owner.client.run(runId);
    expect(result).toMatchObject({ state: { count: 1 }, revision: 2 });
    expect(result).not.toHaveProperty("progress");
    await owner.client.logout();
    expect((await owner.fetch(base + path)).status).toBe(401);
  } finally {
    await store.close();
  }
});

for (const kind of ["mission", "payments"] as const) {
  test(`T12 / T20 · ${kind} approval, settlement and replay stay scoped to the original actor`, async () => {
    let now = 1_800_000_000;
    const store = await openStore({
      ...testDatabase(),
      network: "testnet",
      epoch: crypto.randomUUID(),
      clock: () => now,
      encryptionKey: crypto.getRandomValues(new Uint8Array(32)),
    });
    try {
      const principal = `G${"A".repeat(55)}`;
      const auth = new Hono<ServiceEnv>();
      auth.post("/verify", async (c) => c.json(await c.get("upgradeSession")(principal)));
      let checks = 0;
      let duringCheck: (() => Promise<unknown>) | undefined;
      const app = createApi<{ visible: number; privateValue: string }, unknown, ServiceEnv>({
        store,
        auth,
        projectState: (s) => ({ visible: s.visible }),
        async checkRepeat(_, publicId) {
          checks++;
          await duringCheck?.();
          return {
            publicId,
            network: "testnet",
            revision: 1,
            ledger: 12,
            reason: "STALE_REVISION",
            additionalStroops: "0",
          };
        },
      });
      const owner = browser(app),
        other = browser(app);
      await other.guest();
      await owner.guest();
      await owner.post("/auth/verify", {});
      expect((await owner.guest()).principalId).toBe(principal);
      const approval = {
        nonce: "a".repeat(64),
        expires: now + 120,
        owner: principal,
        func: "YQ==",
        auth: ["YQ=="] as [string],
      };
      const api = owner.client;
      const start = () => api.start({ kind, approval }, "signed-start");
      const { operationId, runId } = await start();
      const initial = await store.take(operationId);
      if (!initial) throw Error("Missing approval lease");
      const opening = await api.run(runId);
      expect(opening).not.toHaveProperty("settling");
      expect(opening.state).toBeNull();
      expect((await start()).operationId).toBe(operationId);
      await expect(api.start({ kind, approval })).rejects.toMatchObject({
        detail: { code: "ALREADY_APPLIED" },
      });
      await store.complete(initial.lease, {
        state: { visible: 1, privateValue },
        receipt: { publicId: runId, bundle: { public: true } },
      });
      const path = `/runs/${runId}`;
      expect((await owner.post(`${path}/claims`, { ...claim, settling: "refund" })).status).toBe(400);
      const rejectedClaim = { ...claim, proof: { ...fakeProof, pi_a: ["0", "0", "1"] } };
      const invalid = await api.claim(runId, rejectedClaim, "invalid-proof");
      const rejected = await store.take(invalid.operationId);
      if (!rejected) throw Error("Missing claim lease");
      expect((await api.run(runId)).settling).toBe("claim");
      await store.fail(rejected.lease, "INVALID_PROOF");
      expect((await api.claim(runId, rejectedClaim, "invalid-proof")).status).toBe("failed");
      expect(await api.run(runId)).not.toHaveProperty("settling");
      const repeat = () => api.checkRepeat(runId, runId);
      for (const settling of ["claim", "refund"] as const) {
        const before = await api.run(runId);
        expect(before).not.toHaveProperty("settling");
        const submit = () =>
          settling === "claim"
            ? api.claim(runId, claim, "claim-key")
            : api.command(runId, "close", "refund-key");
        if (kind === "payments") {
          // Queue a write during the read-only simulation without changing the committed revision.
          duringCheck = submit;
          await expect(repeat()).rejects.toMatchObject({ detail: { code: "STALE_REVISION" } });
        }
        const op = await submit();
        expect(await submit()).toEqual(op);
        const request = await owner.fetch(`${base}${path}?settling=handoff`);
        expect(request.headers.get("cache-control")).toBe("private, no-store");
        expect(await request.json()).toEqual({ ...before, settling });
        expect(before.state).toEqual({ visible: before.revision });
        expect(await api.runs()).toEqual([before]);
        expect(await api.operation(op.operationId)).toEqual(op);
        expect((await other.fetch(base + path)).status).toBe(404);
        expect((await app.request(base + path)).status).toBe(401);
        expect(await other.client.receipt(runId)).toEqual({ public: true });
        expect(await other.client.latestReceipt(runId)).toEqual({ public: true });
        await expect(other.client.checkRepeat(runId, runId)).rejects.toMatchObject({ status: 404 });
        const job = await store.take(op.operationId);
        if (!job) throw Error("Missing settlement lease");
        await store.fail(job.lease, "PENDING_CHAIN");
        expect(await api.run(runId)).toEqual({ ...before, settling });
        await expect(repeat()).rejects.toMatchObject({
          detail: { code: kind === "payments" ? "OPERATION_PENDING" : "NOT_FOUND" },
        });
        now += 3;
        const recovered = await store.take(op.operationId);
        if (!recovered) throw Error("Missing retry lease");
        await store.complete(recovered.lease, {
          state: { visible: before.revision + 1, privateValue },
          terminal: settling === "refund",
        });
        expect(await api.run(runId)).not.toHaveProperty("settling");
        expect((await submit()).operationId).toBe(op.operationId);
      }
      expect(checks).toBe(kind === "payments" ? 2 : 0);
    } finally {
      await store.close();
    }
  });
}

test("repeat checks need an explicit same-session click, accept no invocation and never queue work", async () => {
  let now = 1_800_000_000;
  const store = await openStore({ sqlitePath: ":memory:", clock: () => now });
  const started = Promise.withResolvers<void>();
  const complete = Promise.withResolvers<void>();
  let duringCheck: (() => Promise<unknown>) | undefined;
  let checks = 0;
  try {
    const app = createApi({
      store,
      execute,
      async checkRepeat(_state, publicId) {
        checks++;
        started.resolve();
        await complete.promise;
        await duringCheck?.();
        return {
          publicId,
          network: "local",
          revision: 1,
          ledger: null,
          reason: "STALE_REVISION",
          additionalStroops: "0",
        };
      },
    });
    const first = browser(app);
    const second = browser(app);
    await first.guest();
    await second.client.guest();
    const { runId } = await first.client.start({ kind: "payments" });
    const ref = "payment-claim-01";
    const path = `/runs/${runId}/claim-replay/${ref}`;
    const run = await first.client.run(runId);
    const stream = await first.client.events(runId);
    expect((await first.fetch(base + path)).status).toBe(404);
    expect((await browser(app).post(path, {})).status).toBe(401);
    await expect(second.client.checkRepeat(runId, ref)).rejects.toMatchObject({ status: 404 });
    expect((await first.post(path, { proof: fakeProof })).status).toBe(400);
    expect((await first.post(path, {}, "check-repeat", { "x-csrf-token": "wrong" })).status).toBe(403);
    const other = await first.client.start({ kind: "mission" });
    await expect(first.client.checkRepeat(other.runId, ref)).rejects.toMatchObject({ status: 404 });
    expect(checks).toBe(0);

    const check = () => first.client.checkRepeat(runId, ref);
    const pending = check();
    await started.promise;
    await expect(check()).rejects.toMatchObject({ status: 429 });
    complete.resolve();
    expect(await pending).toEqual({
      publicId: ref,
      network: "local",
      revision: 1,
      ledger: null,
      reason: "STALE_REVISION",
      additionalStroops: "0",
    });
    for (let i = 0; i < 3; i++) await check();
    await expect(check()).rejects.toMatchObject({ status: 429 });
    expect(checks).toBe(4);
    now += 60;
    await check();
    expect(checks).toBe(5);
    expect(await first.client.run(runId)).toEqual(run);
    expect(await first.client.events(runId)).toEqual(stream);

    duringCheck = () => first.client.command(runId, "check-scope");
    await expect(check()).rejects.toMatchObject({ detail: { code: "STALE_REVISION" } });
  } finally {
    complete.resolve();
    await store.close();
  }
});
