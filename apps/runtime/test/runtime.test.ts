import { expect, test } from "bun:test";
import { inspect } from "node:util";
import type { SponsorRequest } from "@steed/auth-service";
import { openStore } from "@steed/db";
import type { PlannerView } from "@steed/payment-agent";
import { createDeliveryApp, createWorker } from "@steed/worker";
import { SQL } from "bun";
import { provision } from "../../../packages/provision/src/provision";
import { fixture } from "../../../packages/provision/test/fixture";
import { decision, modelInput } from "../src/apple";
import { runtimeConfig } from "../src/config";
import {
  gatewayBudget,
  healthGuard,
  selectPlanner,
  sendDelivery,
  serializedSponsor,
} from "../src/guard";
import { testnetRuntime } from "../src/live";
import { localSettings } from "../src/loopback";

const config = {
  STEED_NETWORK: "testnet",
  STEED_ORIGIN: "http://localhost:4320",
  STEED_DATABASE_URL: "postgresql://test:nonpublic@localhost:5432/steed",
  STEED_DATABASE_KEY: "01".repeat(32),
  STEED_WORKER_SECRET: "02".repeat(32),
};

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
  const submit = serializedSponsor(store, "fee-payer", async () => {
    started.resolve();
    await done.promise;
    return { hash: "abc" };
  });
  try {
    const pending = submit(request);
    await started.promise;
    await expect(submit(request)).rejects.toMatchObject({ code: "OPERATION_PENDING" });
    done.resolve();
    await pending;
    await expect(submit(request)).resolves.toEqual({ hash: "abc" });
    await store.setPaused(true);
    await expect(submit(request)).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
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
