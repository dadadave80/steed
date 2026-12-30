import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import { createApi } from "@steed/api";
import type { SponsorRequest } from "@steed/auth-service";
import { openStore, publicSponsorship, ServiceError } from "@steed/db";
import { type Ledger, releaseDir, type SavedState } from "@steed/engine";
import { createGatewayPlanner, type PlannerView } from "@steed/payment-agent";
import { prove } from "@steed/prover/engine";
import { feeCap, proofBundle, TERMS, XLM } from "@steed/schema";
import { createDeliveryApp, createWorker, signDelivery } from "@steed/worker";
import { SQL } from "bun";
import { Hono } from "hono";
import { reserveXlm } from "../../../packages/db/src/sponsorship";
import { provision } from "../../../packages/provision/src/provision";
import { fixture } from "../../../packages/provision/test/fixture";
import { scenario } from "../../../packages/testnet/test/fixture";
import { decision, modelInput } from "../src/apple";
import { runtimeConfig } from "../src/config";
import {
  gatewayBudget,
  healthGuard,
  lastSent,
  selectPlanner,
  sendDelivery,
  serializedSponsor,
} from "../src/guard";
import { assemble, localPayments } from "../src/index";
import { guardedServer, testnetRuntime } from "../src/live";
import { localSettings } from "../src/loopback";

const config = {
  STEED_NETWORK: "testnet",
  STEED_ORIGIN: "http://localhost:4320",
  STEED_DATABASE_URL: "postgresql://test:nonpublic@localhost:5432/steed",
  STEED_DATABASE_KEY: "01".repeat(32),
  STEED_WORKER_SECRET: "02".repeat(32),
};

test("public sponsorship · opt-in caps match the funded protocol amounts across hosted roles", () => {
  expect(BigInt(reserveXlm.mission) * XLM).toBe(feeCap("mission"));
  expect(BigInt(reserveXlm.payments) * XLM).toBe(
    feeCap("payments") + BigInt(TERMS.count) * TERMS.beneficiary,
  );
  const hosted = {
    ...config,
    STEED_HOSTED: "1",
    STEED_ORIGIN: "https://steed.example",
    STEED_TESTNET_CONFIG: "test",
    STEED_TESTNET_PIN: "a".repeat(64),
    STEED_DATABASE_URL: "postgres://db.example/test?sslmode=require",
    STEED_SERVICE: "api",
    STEED_WORKER_URL: "http://worker.internal",
    STEED_PAID_URL: "http://paid.internal",
  };
  expect(runtimeConfig(config).sponsorship).toBeUndefined();
  expect(runtimeConfig(hosted).sponsorship).toBeUndefined();
  const settings = { ...hosted, STEED_SPONSORSHIP: "public" };
  for (const role of ["api", "worker", "paid"]) {
    const selected = runtimeConfig({ ...settings, STEED_SERVICE: role });
    expect(selected.writing).toBeFalse();
    expect(selected.sponsorship).toEqual({
      epochXlm: 2000,
      hourXlm: 500,
      workspaceEpochXlm: 288,
      workspaceHourXlm: 144,
      feesXlm: 100,
    });
  }
  const custom = runtimeConfig({
    ...settings,
    STEED_SPONSOR_EPOCH_XLM: "1000",
    STEED_SPONSOR_HOUR_XLM: "300",
    STEED_SPONSOR_WORKSPACE_EPOCH_XLM: "200",
    STEED_SPONSOR_WORKSPACE_HOUR_XLM: "100",
    STEED_SPONSOR_FEES_XLM: "30",
  });
  expect(custom.sponsorship).toEqual({
    epochXlm: 1000,
    hourXlm: 300,
    workspaceEpochXlm: 200,
    workspaceHourXlm: 100,
    feesXlm: 30,
  });
  expect(() => runtimeConfig({ ...hosted, STEED_SPONSOR_EPOCH_XLM: "100" })).toThrow(
    "STEED_SPONSORSHIP",
  );
  expect(() => runtimeConfig({ ...settings, STEED_SPONSORSHIP: "off" })).toThrow("STEED_SPONSORSHIP");
  expect(() => runtimeConfig({ ...settings, STEED_SPONSOR_HOURS_XLM: "100" })).toThrow("STEED_SPONSOR");
  for (const value of ["", "0", "-1", "44.0", "1e3", "1000000"])
    expect(() => runtimeConfig({ ...settings, STEED_SPONSOR_FEES_XLM: value })).toThrow(
      "STEED_SPONSOR_FEES_XLM",
    );
});

test("a disposable preview accepts only its own provider-generated HTTPS origin", () => {
  const domain = "site-test-4k6j9hae3-demo-team.vercel.app";
  const env = {
    ...config,
    STEED_ORIGIN: undefined,
    STEED_HOSTED: "1",
    STEED_PREVIEW_SCOPE: "site-test:demo-team",
    VERCEL_ENV: "preview",
    VERCEL_TARGET_ENV: "preview",
    VERCEL_URL: domain,
    STEED_TESTNET_CONFIG: "test",
    STEED_TESTNET_PIN: "a".repeat(64),
    STEED_DATABASE_URL: "postgres://db.example/test?sslmode=require",
    STEED_SERVICE: "api",
    STEED_WORKER_URL: "http://worker.internal",
    STEED_PAID_URL: "http://paid.internal",
  };
  expect(runtimeConfig(config).preview).toBeFalse();
  for (const role of ["api", "worker", "paid"]) {
    const parsed = runtimeConfig({ ...env, STEED_SERVICE: role });
    expect(parsed.preview).toBeTrue();
    expect(parsed.origin).toBe("https://" + domain);
    expect(parsed.writing).toBeFalse();
    const rehearsal = runtimeConfig({ ...env, STEED_SERVICE: role, STEED_TESTNET_WRITES: "enabled" });
    expect(rehearsal.preview).toBeTrue();
    expect(rehearsal.sponsorship).toBeUndefined();
  }
  for (const change of [
    { STEED_HOSTED: "0" },
    { VERCEL_ENV: undefined },
    { VERCEL_ENV: "production" },
    { VERCEL_TARGET_ENV: "production" },
    { STEED_ORIGIN: "https://" + domain },
    { STEED_PREVIEW_SCOPE: "" },
    { STEED_PREVIEW_SCOPE: "site-test:demo-team:" },
    { STEED_PREVIEW_SCOPE: "other:demo-team" },
    { STEED_PREVIEW_SCOPE: "site-test:other" },
    { VERCEL_URL: undefined },
    { VERCEL_URL: "site-test-git-main-demo-team.vercel.app" },
    { VERCEL_URL: "site-test.vercel.app" },
    { VERCEL_URL: domain + ".invalid" },
    { VERCEL_URL: "https://" + domain },
    { VERCEL_URL: domain.replace("4k6j9hae3", "a.b.c.d.e") },
    { VERCEL_URL: domain + "/path" },
  ])
    expect(() => runtimeConfig({ ...env, ...change })).toThrow("STEED_PREVIEW_SCOPE");
});

test("stable hosted writes require bounded public sponsorship on every service", () => {
  const env = {
    ...config,
    STEED_HOSTED: "1",
    STEED_ORIGIN: "https://steed.example",
    STEED_TESTNET_CONFIG: "test",
    STEED_TESTNET_PIN: "a".repeat(64),
    STEED_DATABASE_URL: "postgres://db.example/test?sslmode=require",
    STEED_WORKER_URL: "http://worker.internal",
    STEED_PAID_URL: "http://paid.internal",
    STEED_TESTNET_WRITES: "enabled",
  };
  expect(runtimeConfig({ ...config, STEED_TESTNET_WRITES: "enabled" }).sponsorship).toBeUndefined();
  for (const role of ["api", "worker", "paid"]) {
    const live = { ...env, STEED_SERVICE: role };
    expect(() => runtimeConfig(live)).toThrow("STEED_SPONSORSHIP");
    // Only a provider-bound, generated rehearsal origin qualifies for the preview exception.
    expect(() => runtimeConfig({ ...live, VERCEL_ENV: "preview" })).toThrow("STEED_SPONSORSHIP");
    const bounded = { ...live, STEED_SPONSORSHIP: "public" };
    expect(runtimeConfig(bounded).sponsorship).toEqual(publicSponsorship);
    for (const [field, key] of [
      ["STEED_SPONSOR_EPOCH_XLM", "epochXlm"],
      ["STEED_SPONSOR_HOUR_XLM", "hourXlm"],
      ["STEED_SPONSOR_WORKSPACE_EPOCH_XLM", "workspaceEpochXlm"],
      ["STEED_SPONSOR_WORKSPACE_HOUR_XLM", "workspaceHourXlm"],
      ["STEED_SPONSOR_FEES_XLM", "feesXlm"],
    ] as const) {
      const ceiling = publicSponsorship[key];
      expect(runtimeConfig({ ...bounded, [field]: String(ceiling - 1) }).sponsorship?.[key]).toBe(
        ceiling - 1,
      );
      expect(runtimeConfig({ ...bounded, [field]: String(ceiling) }).sponsorship?.[key]).toBe(ceiling);
      expect(() => runtimeConfig({ ...bounded, [field]: String(ceiling + 1) })).toThrow(field);
    }
  }
});

test("the optional sponsor pin cannot be partially set or confused with the model gateway", () => {
  const address = "CDEG76MOE44XJSM7TTW73JUEZG4MEPWFZBX3A4HPDPOWXUBS3J263CW2";
  const wasmHash = "0a".repeat(32);
  const policyHash = "ab".repeat(32);
  const pin = [address, wasmHash, policyHash].join(":");
  expect(runtimeConfig(config).fundingGateway).toBeUndefined();
  const selected = runtimeConfig({ ...config, STEED_FUNDING_GATEWAY: pin });
  expect(selected.fundingGateway).toEqual({ address, wasmHash, policyHash });
  expect(selected.gateway).toBeUndefined();
  for (const value of [
    "",
    address,
    address + ":" + wasmHash,
    pin + ":extra",
    pin.replace(policyHash, wasmHash),
    pin.replace(wasmHash, "0".repeat(64)),
    pin.replace(/^C/, "G"),
    pin.replace(policyHash, policyHash.toUpperCase()),
  ]) {
    expect(() => runtimeConfig({ ...config, STEED_FUNDING_GATEWAY: value })).toThrow(
      "STEED_FUNDING_GATEWAY",
    );
  }
});

test("Testnet is read only until enabled, secrets are hidden and hosted roles require pins and private delivery", () => {
  const combined = runtimeConfig(config);
  expect(combined.writing).toBe(false);
  expect(combined.role).toBe("combined");
  for (const display of [JSON.stringify(combined), inspect(combined)]) {
    expect(display).not.toContain("nonpublic");
    expect(display).not.toContain(config.STEED_DATABASE_KEY);
  }
  const hosted = {
    ...config,
    STEED_ORIGIN: "https://app.example",
    STEED_SERVICE: "api",
    STEED_HOSTED: "1",
    STEED_TESTNET_CONFIG: "test",
    STEED_TESTNET_PIN: "1".repeat(64),
    STEED_DATABASE_URL: "postgresql://db.example/test?sslmode=require",
    STEED_WORKER_URL: "http://worker.internal:8080",
  };
  expect(runtimeConfig(hosted).workerUrl?.href).toBe("http://worker.internal:8080/jobs");
  for (const change of [
    { STEED_NETWORK: "mainnet" },
    { STEED_WORKER_SECRET: config.STEED_DATABASE_KEY },
    { STEED_ORIGIN: "http://app.example" },
    { STEED_DATABASE_URL: "postgresql://db.example/test?sslmode=disable" },
    { STEED_WORKER_URL: "http://public.example" },
    { STEED_WORKER_URL: "https://x:y@host.example" },
    { STEED_TESTNET_PIN: undefined },
    { STEED_SERVICE: "combined" },
    { STEED_APPLE_PLANNER: "1" },
    { STEED_OLLAMA_MODEL: "open" },
    { STEED_GATEWAY_MODEL: "unbounded" },
    { STEED_TESTNET_WRITES: "yes" },
  ])
    expect(() => runtimeConfig({ ...hosted, ...change })).toThrow();
});
test("The loopback API rejects unexpected flags, ports and hosted secrets", () => {
  const env = { NODE_ENV: "test" } as const;
  expect(localSettings([], env).writing).toBe(false);
  expect(localSettings(["--confirm-testnet-writes"], env).writing).toBe(true);
  expect(() => localSettings(["--testnet"], env)).toThrow();
  expect(() => localSettings([], { ...env, STEED_TESTNET_CONFIG: "private" })).toThrow();
  expect(() => localSettings([], { ...env, STEED_WEB_PORT: "4321" })).toThrow();
  expect(() => localSettings([], { ...env, STEED_API_PORT: "4321/path" })).toThrow();
});

test("loopback public budgets are opt-in, bounded and independent of write authorization", async () => {
  const defaults = { NODE_ENV: "test" } as const;
  const env = { ...defaults, STEED_SPONSORSHIP: "public" };
  const write = ["--confirm-testnet-writes"];
  expect(localSettings([], defaults).sponsorship).toBeUndefined();
  expect(localSettings(write, defaults).sponsorship).toBeUndefined();
  expect(localSettings([], env)).toMatchObject({ writing: false, sponsorship: publicSponsorship });
  for (const [field, invalid] of [
    ["STEED_SPONSOR_EPOCH_XLM", "2001"],
    ["STEED_SPONSOR_HOUR_XLM", "501"],
    ["STEED_SPONSOR_WORKSPACE_EPOCH_XLM", "289"],
    ["STEED_SPONSOR_WORKSPACE_HOUR_XLM", "145"],
    ["STEED_SPONSOR_FEES_XLM", "101"],
  ] as const) {
    expect(() => localSettings(write, { ...env, [field]: invalid })).toThrow(field);
    expect(() => localSettings(write, { ...defaults, [field]: "1" })).toThrow("STEED_SPONSORSHIP");
  }
  expect(() => localSettings(write, { ...env, STEED_SPONSORSHIP: "off" })).toThrow("STEED_SPONSORSHIP");
  expect(() => localSettings(write, { ...env, STEED_SPONSOR_FEE_XLM: "5" })).toThrow("STEED_SPONSOR");
  const settings = localSettings(write, {
    ...env,
    STEED_SPONSOR_EPOCH_XLM: "144",
    STEED_SPONSOR_FEES_XLM: "4",
  });
  expect(settings.writing).toBeTrue();
  expect(settings.sponsorship).toEqual({ ...publicSponsorship, epochXlm: 144, feesXlm: 4 });
  const store = await openStore({
    sqlitePath: ":memory:",
    network: "testnet",
    epoch: "loopback-caps",
    encryptionKey: crypto.getRandomValues(new Uint8Array(32)),
    sponsorship: settings.sponsorship,
  });
  try {
    const { actor } = await store.createSession();
    const reserve = (user: typeof actor, kind: "mission" | "payments") =>
      store.enqueue(user, { kind: "start", input: { kind }, key: crypto.randomUUID() });
    await reserve(actor, "mission");
    await reserve(actor, "payments");
    expect(await store.health()).toEqual({ available: true, paused: true });
    await expect(reserve((await store.createSession()).actor, "payments")).rejects.toMatchObject({
      code: "LIMIT_EXCEEDED",
    });
  } finally {
    await store.close();
  }
});
test("Health checks share one in-flight read, discard failures and expire success", async () => {
  let time = 60,
    calls = 0;
  const check = healthGuard(
    async () => {
      if (++calls === 1) throw Error("private RPC payload");
    },
    () => time,
  );
  await expect(check()).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
  await Promise.all(Array.from({ length: 5 }, () => check()));
  expect(calls).toBe(2);
  await check();
  expect(calls).toBe(2);
  time += 31;
  await check();
  expect(calls).toBe(3);
});
test("T17 / T21 · planner quota survives a new service instance and prevents concurrent overspend", async () => {
  const store = await openStore({ sqlitePath: ":memory:" });
  try {
    const calls = await Promise.all(Array.from({ length: 16 }, () => gatewayBudget(store, 4)()));
    expect(calls.filter(Boolean)).toHaveLength(4);
    expect(await gatewayBudget(store, 4)()).toBe(false);
    expect(selectPlanner(store, { writing: false, localModel: "x" })).toBeUndefined();
    expect(() => gatewayBudget(store, 1001)).toThrow();
  } finally {
    await store.close();
  }
});
test("On-device planning never exposes IDs and can only return an exact current option", () => {
  const view: PlannerView = {
    step: crypto.randomUUID(),
    confirmedCount: 3,
    remainingStroops: "100000000",
    toolLimitStroops: "100000",
    actions: [
      { action: "inspect", id: crypto.randomUUID() },
      { action: "report", id: crypto.randomUUID() },
    ],
  };
  const input = modelInput(view);
  expect(input).not.toContain(view.step);
  for (const option of view.actions) expect(input).not.toContain(option.id);
  expect(decision(view, "inspect\n")).toEqual({ step: view.step, actionId: view.actions[0]!.id });
  expect(decision(view, "inspect and dispatch")).toBeNull();
  expect(decision(view, "dispatch")).toBeNull();
});
test("Only one account operation may hold the payer while a sponsored call is in flight", async () => {
  const store = await openStore({ sqlitePath: ":memory:" });
  const started = Promise.withResolvers<void>(),
    done = Promise.withResolvers<void>();
  const request = {} as SponsorRequest;
  const calls: string[] = [];
  const replica = (name: string, patience?: number) =>
    serializedSponsor(
      store,
      "fee-payer",
      async () => {
        calls.push(name);
        started.resolve();
        await done.promise;
        return { hash: "abc" };
      },
      patience,
    );
  try {
    const pending = replica("first")(request);
    await started.promise;
    // One that has no time to wait says so, and nothing was sent for it.
    await expect(replica("hasty", 0)(request)).rejects.toMatchObject({ code: "BUSY" });
    const waiting = replica("second")(request);
    await Bun.sleep(600);
    expect(calls).toEqual(["first"]);
    done.resolve();
    expect(await Promise.all([pending, waiting])).toEqual([{ hash: "abc" }, { hash: "abc" }]);
    expect(calls).toEqual(["first", "second"]);
  } finally {
    done.resolve();
    await store.close();
  }
});
test("what the fee payer sent last survives a restart, and one payer's note is not another's", async () => {
  const folder = mkdtempSync(join(tmpdir(), "steed-payer-"));
  const place = {
    sqlitePath: join(folder, "steed.sqlite"),
    epoch: "payer",
    encryptionKey: crypto.getRandomValues(new Uint8Array(32)),
  };
  const last = { hash: "a".repeat(64), sequence: "9007199254740993", maxTime: 1_800_000_000 };
  try {
    const before = await openStore(place);
    await lastSent(before, "fee-payer").put(last);
    await before.close();
    const after = await openStore(place);
    expect(await lastSent(after, "fee-payer").get()).toEqual(last);
    expect(await lastSent(after, "other-payer").get()).toBeNull();
    await after.close();
  } finally {
    rmSync(folder, { recursive: true });
  }
});

test("a full job budget stops neither new passkeys nor owner changes, and they share one payer lock", async () => {
  const store = await openStore({
    sqlitePath: ":memory:",
    network: "testnet",
    epoch: "owner-recovery",
    encryptionKey: crypto.getRandomValues(new Uint8Array(32)),
    sponsorship: { ...publicSponsorship, epochXlm: 100 },
  });
  const payer = "passkey-fee-payer";
  const calls: string[] = [];
  const started = Promise.withResolvers<void>();
  const done = Promise.withResolvers<void>();
  const create = { type: "create" } as SponsorRequest;
  const add = { type: "add" } as SponsorRequest;
  const remove = { type: "remove" } as SponsorRequest;
  try {
    const { actor } = await store.createSession();
    await store.enqueue(actor, { kind: "start", input: { kind: "mission" }, key: crypto.randomUUID() });
    expect(await store.health()).toEqual({ available: true, paused: true });
    const send = async (request: SponsorRequest) => {
      calls.push(request.type);
      started.resolve();
      await done.promise;
      return { hash: "b".repeat(64) };
    };
    const submit = serializedSponsor(store, payer, send);
    const company = submit(create);
    await started.promise;
    await expect(serializedSponsor(store, payer, send, 0)(add)).rejects.toMatchObject({ code: "BUSY" });
    done.resolve();
    await company;
    await submit(add);
    await submit(remove);
    const unavailable = serializedSponsor(
      { ...store, health: async () => ({ available: false, paused: true }) },
      payer,
      send,
    );
    await expect(unavailable(create)).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
    await expect(unavailable(add)).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
    await expect(unavailable(remove)).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
    expect(calls).toEqual(["create", "add", "remove"]);
  } finally {
    done.resolve();
    await store.close();
  }
});
test("The private worker accepts a signed delivery twice but processes one intent", async () => {
  const store = await openStore({ sqlitePath: ":memory:" });
  const secret = new Uint8Array(32).fill(42);
  let calls = 0;
  const worker = createWorker({
    store,
    execute: async () => {
      calls++;
      return { state: { ok: true }, terminal: true };
    },
  });
  const app = createDeliveryApp({ store, worker, secret });
  const url = new URL("http://worker.internal/jobs");
  const dispatch = (key: Uint8Array) => sendDelivery(url, store, key, async (r) => app.request(r));
  try {
    const { actor } = await store.createSession();
    const op = await store.enqueue(actor, {
      key: crypto.randomUUID(),
      kind: "start",
      input: { kind: "mission" },
    });
    await expect(dispatch(new Uint8Array(32))(op.operationId)).rejects.toMatchObject({
      code: "SERVICE_UNAVAILABLE",
    });
    expect(calls).toBe(0);
    await dispatch(secret)(op.operationId);
    await dispatch(secret)(op.operationId);
    expect(calls).toBe(1);
  } finally {
    await store.close();
  }
});
test("health and network agree on both runtime and database pauses", () =>
  scenario(async ({ ledger }) => {
    const store = await openStore({
      sqlitePath: ":memory:",
      network: "testnet",
      epoch: ledger.deployment.epoch,
      encryptionKey: crypto.getRandomValues(new Uint8Array(32)),
    });
    try {
      const auth = new Hono();
      for (const enabled of [false, true]) {
        const { app } = assemble({ store, ledger, enabled, auth });
        for (const paused of [true, false]) {
          await store.setPaused(paused);
          const health = await app.request("/api/v1/health");
          const network = await app.request("/api/v1/network");
          expect(health.status).toBe(200);
          expect(network.status).toBe(200);
          expect(await health.json()).toEqual({
            ok: true,
            network: "testnet",
            paused: !enabled || paused,
          });
          const status = await network.json();
          expect(status.paused).toBe(!enabled || paused);
          expect(status.admission).toEqual({
            mission: enabled && !paused,
            payments: enabled && !paused,
          });
          expect(status.admissionPausedOnly).toBe(enabled && paused ? true : undefined);
          expect(status.passkeys).toBe(enabled);
          expect(status.wallet).toBe(enabled);
        }
      }
      const unavailable = assemble({
        ledger,
        auth,
        store: { ...store, health: async () => ({ available: false, paused: true }) },
      });
      const status = await (await unavailable.app.request("/api/v1/network")).json();
      expect(status.paused).toBeTrue();
      expect(status.admission).toEqual({ mission: false, payments: false });
      expect(status.admissionPausedOnly).toBeUndefined();
      expect(status.passkeys).toBeFalse();
      expect(status.wallet).toBeFalse();
    } finally {
      await store.close();
    }
  }));

test("The read-only Testnet profile serves the deployment and refuses writes before RPC access", async () => {
  const release = await provision(fixture().options);
  const cfg = runtimeConfig(config);
  const store = await openStore({
    sqlitePath: ":memory:",
    network: "testnet",
    epoch: release.deployment.epoch,
    encryptionKey: cfg.databaseKey,
  });
  const accounts = new SQL("sqlite://:memory:");
  try {
    const { app } = testnetRuntime(cfg, release, store, accounts);
    const base = "http://localhost:4320/api/v1";
    const result = await app.request(base + "/public/deployments/current");
    expect(result.status).toBe(200);
    expect(await result.json()).toEqual(release.deployment);
    for (const path of ["/guest-sessions", "/auth/relay", "/runs", "/paid/v1/reports/a"]) {
      const response = await app.request(base + path, { method: "POST" });
      expect(response.status).toBe(503);
      expect(await response.text()).toContain("SPONSOR_PAUSED");
    }
  } finally {
    await accounts.close();
    await store.close();
  }
});

test("T12 / T20 / T22 · authenticated status and logout survive an unavailable deployment check", async () => {
  const store = await openStore({ sqlitePath: ":memory:" });
  try {
    let checks = 0;
    const check = async () => {
      checks++;
      throw new ServiceError("SERVICE_UNAVAILABLE");
    };
    const app = createApi({ store });
    const api = (writing: boolean) =>
      guardedServer({ role: "api", writing }, check, true).route("/", app);
    const enabled = api(true);
    const paused = api(false);
    const session = await store.createSession();
    const other = await store.createSession();
    const key = crypto.randomUUID();
    const intent = await store.enqueue(session.actor, {
      key,
      kind: "start",
      input: { kind: "payments" },
    });
    function headers(actor = session) {
      return {
        cookie: `steed_local=${actor.token}`,
        origin: "http://localhost:4310",
        "x-csrf-token": actor.view.csrfToken,
        "idempotency-key": key,
        "content-type": "application/json",
      };
    }
    const lookup = { method: "POST", headers: headers(), body: "{}" };
    const path = `/api/v1/operations/${intent.operationId}`;
    const status = await paused.request(path, { headers: headers() });
    expect(await status.json()).toEqual(intent);
    expect((await paused.request(path, { headers: headers(other) })).status).toBe(404);
    expect((await paused.request(path)).status).toBe(401);
    expect(await (await paused.request("/api/v1/runs/lookup", lookup)).json()).toEqual({
      operation: intent,
    });
    const duplicate = await enabled.request("/api/v1/runs", {
      ...lookup,
      body: JSON.stringify({ kind: "payments" }),
    });
    expect(await duplicate.json()).toEqual(intent);
    expect((await paused.request("/api/v1/runs", lookup)).status).toBe(503);
    expect((await paused.request("/api/v1/guest-sessions/logout", lookup)).status).toBe(200);
    expect((await enabled.request(path, { headers: headers() })).status).toBe(401);
    expect(checks).toBe(0);
    const health = await enabled.request("/api/v1/health");
    expect(health.status).toBe(503);
    expect(health.headers.get("cache-control")).toContain("no-store");
    expect(checks).toBe(1);
  } finally {
    await store.close();
  }
});

test("T20 · invalid and duplicate signed deliveries perform no deployment or execution work", async () => {
  const store = await openStore({ sqlitePath: ":memory:" });
  try {
    const { actor } = await store.createSession();
    const op = await store.enqueue(actor, {
      kind: "start",
      input: { kind: "mission" },
      key: crypto.randomUUID(),
    });
    const secret = crypto.getRandomValues(new Uint8Array(32));
    let checks = 0;
    const health = async () => {
      checks++;
    };
    const worker = createWorker({
      store,
      execute: async () => {
        await health();
        return { state: { done: true }, terminal: true };
      },
    });
    const server = guardedServer({ role: "worker", writing: true }, health, true).route(
      "/",
      createDeliveryApp({ store, worker, secret }),
    );
    const delivery = signDelivery(op.operationId, store.epoch, secret, store.now());
    expect((await server.request("/jobs", { ...delivery, body: "{}" })).status).toBe(403);
    expect(checks).toBe(0);
    const answers = await Promise.all(
      Array.from({ length: 5 }, async () => {
        const response = await server.request("/jobs", delivery);
        expect(response.status).toBe(200);
        return response.json() as Promise<{ processed: boolean }>;
      }),
    );
    expect(answers.filter((x) => x.processed)).toHaveLength(1);
    expect(checks).toBe(1);
  } finally {
    await store.close();
  }
});

for (const interrupted of [true, false]) {
  test(
    interrupted
      ? "T17 / T20 · a reclaimed payment resumes with no new planner charge or duplicate transfer"
      : "T17 / T21 · an exhausted gateway falls back without replacing prior live decisions",
    () =>
      scenario(async (f) => {
        const { deployment, clock } = f.options;
        const store = await openStore({
          sqlitePath: ":memory:",
          clock,
          network: "testnet",
          epoch: deployment.epoch,
          encryptionKey: crypto.getRandomValues(new Uint8Array(32)),
        });
        try {
          const { actor } = await store.createSession();
          const prompts: PlannerView[] = [];
          const budget = interrupted ? 10 : 2;
          const planner = createGatewayPlanner({
            model: "offline-fixture",
            apiKey: "synthetic-gateway-only",
            allowRequest: gatewayBudget(store, budget),
            fetch: async (_url, init) => {
              const payload = JSON.parse(String(init.body));
              const view = JSON.parse(payload.messages[1].content) as PlannerView;
              prompts.push(view);
              const content = JSON.stringify({ step: view.step, actionId: view.actions[0]?.id });
              return Response.json({ choices: [{ message: { content } }] });
            },
          });
          let reports = 0;
          const payments = {
            ...localPayments(planner),
            buy: async () => {
              reports++;
              return {
                status: "confirmed",
                rail: "x402",
                asset: "XLM",
                priceStroops: "100000",
                chargedStroops: "100000",
                provider: "Steed Reconciliation",
                hash: "b".repeat(64),
                ledger: 821,
              } as const;
            },
          };
          let drop = interrupted ? 0 : 3;
          const ledger: Ledger = {
            ...f.ledger,
            async perform(request) {
              const result = await f.ledger.perform(request);
              const action = request.calls.at(-1)?.action;
              if (action?.method === "pay_once" && action.index === drop) {
                drop = -1;
                throw new ServiceError("SERVICE_UNAVAILABLE");
              }
              return result;
            },
          };
          const { worker } = assemble({ store, ledger, payments });
          const start = await store.enqueue(actor, {
            kind: "start",
            input: { kind: "payments" },
            key: crypto.randomUUID(),
          });
          await worker.runOnce(start.operationId);
          const finish = await store.enqueue(actor, {
            kind: "finish",
            runId: start.runId,
            input: {},
            key: crypto.randomUUID(),
          });
          await worker.runOnce(finish.operationId);
          if (interrupted) {
            expect((await store.getOperation(actor, finish.operationId)).status).toBe("pending");
            expect((await store.getRun(actor, start.runId)).progress?.transfers).toEqual([0]);
            expect(prompts).toHaveLength(1);
            f.controls.now += 2;
            const fresh = assemble({ store, ledger, payments }).worker;
            const results = await Promise.all([
              worker.runOnce(finish.operationId),
              fresh.runOnce(finish.operationId),
            ]);
            expect(results.filter(Boolean)).toHaveLength(1);
          }
          const result = await store.getRun<SavedState>(actor, start.runId);
          expect(result).not.toHaveProperty("progress");
          expect(result.state?.stage).toBe("provable");
          expect(result.state?.payment?.transfers.map((t) => t.index)).toEqual([0, 1, 2]);
          expect(f.signed).toHaveLength(4);
          expect(reports).toBe(1);
          expect(prompts.map((p) => p.confirmedCount)).toEqual(interrupted ? [0] : [0, 1]);
          const steps = result.state!.payment!.steps;
          expect(steps).toHaveLength(7);
          const live = interrupted ? 0 : budget;
          expect(steps.slice(0, live).every((step) => step.mode === "Live AI planner")).toBeTrue();
          expect(steps.slice(live).every((step) => step.mode === "Deterministic fallback")).toBeTrue();
          if (interrupted) return;
          expect(await gatewayBudget(store, budget)()).toBeFalse();
          // The first two labels are now committed. A later repair lease cannot rewrite them.
          const request = result.state!.request!;
          const proof = proofBundle.parse(
            await prove(request, {
              vk: ledger.keys.payments,
              wasm: await Bun.file(`${releaseDir}/payments.wasm`).bytes(),
              zkey: await Bun.file(`${releaseDir}/payments.zkey`).bytes(),
            }),
          );
          const claim = await store.enqueue(actor, {
            key: crypto.randomUUID(),
            runId: start.runId,
            kind: "claims",
            input: {
              revision: result.state!.revision,
              proof: proof.proof,
              publicSignals: proof.publicSignals,
            },
          });
          await worker.runOnce(claim.operationId);
          expect((await store.getRun<SavedState>(actor, start.runId)).state?.stage).toBe("held");
          const repair = await store.enqueue(actor, {
            key: crypto.randomUUID(),
            runId: start.runId,
            kind: "repair",
            input: {},
          });
          await worker.runOnce(repair.operationId);
          expect((await store.getOperation(actor, repair.operationId)).status).toBe("pending");
          f.controls.now += 2;
          await worker.runOnce(repair.operationId);
          const repaired = (await store.getRun<SavedState>(actor, start.runId)).state!.payment!;
          expect(repaired.transfers.map((t) => t.index)).toEqual([0, 1, 2, 3]);
          expect(repaired.steps.slice(0, steps.length)).toEqual(steps);
          expect(repaired.steps.at(-1)?.mode).toBe("Deterministic fallback");
          expect(prompts).toHaveLength(2);
          expect(f.signed).toHaveLength(6);
          expect(reports).toBe(1);
        } finally {
          await store.close();
        }
      }),
    10000,
  );
}
