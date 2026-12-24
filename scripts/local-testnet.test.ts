import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { serveLocalTestnet } from "./local-testnet";

// Real Bun IPC and subprocesses, no sockets, user environment, RPC calls or private files.
const body = JSON.stringify({ network: "testnet", epoch: "fixture" });
const pin = createHash("sha256").update(body).digest("hex");
const profile = { apiPort: 6511, webPort: 6510, origin: "http://localhost:6510", writing: false };
const ack = {
  type: "steed-loopback-ready",
  port: profile.apiPort,
  origin: profile.origin,
  writing: profile.writing,
  pin,
};
function fixture(code: string) {
  return {
    cmd: [
      process.execPath,
      "--no-env-file",
      "--no-install",
      "-e",
      `${code}; setInterval(() => {}, 60000)`,
    ],
    env: { NODE_ENV: "test" as const, STEED_TESTNET_PIN: pin },
    cwd: import.meta.dir,
  };
}
function api(change = {}) {
  return fixture(`process.send({pid: process.pid, ...${JSON.stringify({ ...ack, ...change })}})`);
}
function pair() {
  const stop = new AbortController();
  const events: string[] = [];
  const options: Parameters<typeof serveLocalTestnet>[0] = {
    api: api(),
    web: fixture("console.log('Ready in 10ms')"),
    profile,
    signal: stop.signal,
    timeoutMs: 3000,
    graceMs: 200,
    request: async (url, init) => {
      events.push("probe");
      expect(url).toBe("http://127.0.0.1:6510/api/v1/public/deployments/current");
      expect(init).toMatchObject({ redirect: "error", credentials: "omit", proxy: false });
      return new Response(body);
    },
    ready() {
      events.push("ready");
      stop.abort();
    },
  };
  return { options, stop, events };
}

test("waits for the exact loopback child, Next bind and pinned response, then drains on cancellation", async () => {
  for (const writing of [false, true]) {
    const { options, events } = pair();
    await serveLocalTestnet({ ...options, profile: { ...profile, writing }, api: api({ writing }) });
    expect(events).toEqual(["probe", "ready"]);
  }
});

test("a mismatched acknowledgement cannot start the web app", async () => {
  for (const change of [
    { pid: -1 },
    { port: 6512 },
    { origin: "other" },
    { pin: "other" },
    { writing: true },
  ]) {
    const { options, events } = pair();
    await expect(serveLocalTestnet({ ...options, api: api(change) })).rejects.toThrow("acknowledgement");
    expect(events).toEqual([]);
  }
});

test("failed binds and early exits never probe a different listener on the same port", async () => {
  const { options, events } = pair();
  await expect(serveLocalTestnet({ ...options, api: fixture("process.exit(1)") })).rejects.toThrow(
    "loopback exited 1",
  );
  await expect(serveLocalTestnet({ ...options, web: fixture("process.exit(0)") })).rejects.toThrow(
    "Next.js exited 0",
  );
  expect(events).toEqual([]);
});

test("a stalled loopback times out without advertising the app", async () => {
  const { options, events } = pair();
  await expect(
    serveLocalTestnet({ ...options, api: fixture("process.on('SIGTERM', () => {})"), timeoutMs: 100 }),
  ).rejects.toThrow("Timed out waiting for Testnet loopback");
  expect(events).toEqual([]);
});

test("a wrong release or unavailable proxy prevents readiness", async () => {
  const { options, events } = pair();
  for (const response of [new Response("{}"), new Response(body, { status: 503 })]) {
    await expect(serveLocalTestnet({ ...options, request: async () => response })).rejects.toThrow(
      "pinned Testnet deployment",
    );
  }
  expect(events).toEqual([]);
});

test("Ctrl-C during proxy startup aborts the request and unwinds both children", async () => {
  const { options, events, stop } = pair();
  let aborted = false;
  options.request = async (_, { signal }) => {
    signal?.addEventListener("abort", () => {
      aborted = true;
    });
    stop.abort();
    return new Promise<Response>(() => {});
  };
  await serveLocalTestnet(options);
  expect(events).toEqual([]);
  expect(aborted).toBe(true);
});
