import assert from "node:assert/strict";
import { resolve } from "node:path";
import type { Planner } from "@steed/payment-agent";
import { assemble, localPayments } from "@steed/runtime";
import { withHost } from "../local";

export const root = resolve(import.meta.dir, "../../..");
export const web = resolve(root, "apps/web");
const loopback = "127.0.0.1";

export function apiPort(destination: string) {
  const match = /^http:\/\/127\.0\.0\.1:(\d{4,5})\/api\/v1\/:path\*$/.exec(destination);
  const port = Number(match?.[1]);
  assert(port >= 1024 && port <= 65535, "Expected the local API rewrite from bun run build");
  return port;
}

// One permitted choice, then a malformed reply. No provider, tool arguments or HTTP transport.
export const planner: Planner = async (view) =>
  view.confirmedCount === 0
    ? { step: view.step, actionId: view.actions[0]?.id }
    : { step: view.step, actionId: "unavailable" };

export type Desk = {
  origin: string;
  writes: string[];
  finish: (seconds: number) => Promise<void>;
  expire: () => void;
};

async function build() {
  for (const name of [
    "target/debug/steed-host",
    "target/wasm32v1-none/release/steed_settlement.wasm",
    "target/wasm32v1-none/release/steed_verifier.wasm",
    "apps/web/.next/BUILD_ID",
    "apps/web/public/proofs/manifest.json",
  ]) {
    assert(
      await Bun.file(resolve(root, name)).exists(),
      `Missing ${name}. See scripts/quality/browser/README.md`,
    );
  }
  for (const file of [".env", ".env.local", ".env.production", ".env.production.local"]) {
    assert(
      !(await Bun.file(resolve(web, file)).exists()),
      "Use a clean web build without environment files",
    );
  }
  const { rewrites } = await Bun.file(resolve(web, ".next/routes-manifest.json")).json();
  assert(
    rewrites?.beforeFiles?.length === 0 &&
      rewrites?.fallback?.length === 0 &&
      rewrites?.afterFiles?.length === 1 &&
      rewrites.afterFiles[0].source === "/api/v1/:path*",
    "Use the local build, with exactly one API rewrite",
  );
  return apiPort(rewrites.afterFiles[0].destination);
}

async function waitUntilReady(origin: string, epoch: string, server: Bun.Subprocess) {
  const until = Date.now() + 40_000;
  while (Date.now() < until) {
    assert(server.exitCode === null, "Local Next.js exited during startup");
    const response = await fetch(`${origin}/api/v1/network`, {
      redirect: "error",
      signal: AbortSignal.timeout(1200),
    }).catch(() => null);
    if (response?.ok) {
      const result = await response.json();
      assert(result.network === "local" && result.epoch === epoch, "Refusing an unrelated service");
      return;
    }
    await response?.body?.cancel();
    await Bun.sleep(120);
  }
  throw Error("The local Next.js server did not become ready");
}

export async function withDesk(run: (desk: Desk) => Promise<void>) {
  const port = await build();
  await withHost(async ({ clock, live }) => {
    clock.now = Math.floor(Date.now() / 1000);
    const { ledger, store } = live;
    assert.equal(ledger.deployment.network, "local");
    const reserve = Bun.serve({
      hostname: loopback,
      port: 0,
      fetch: () => new Response(null, { status: 503 }),
    });
    const webPort = reserve.port!;
    await reserve.stop(true);
    assert.notEqual(webPort, port);
    const origin = `http://${loopback}:${webPort}`;
    const { app, worker } = assemble({
      ledger,
      store,
      payments: localPayments(planner),
      origins: [origin],
    });
    const writes: string[] = [];
    let privatePublicRead = false;
    const api = Bun.serve({
      hostname: loopback,
      port,
      idleTimeout: 90,
      async fetch(request) {
        const path = new URL(request.url).pathname;
        if (request.method === "POST") writes.push(path);
        const response = await app.fetch(request);
        if (path.startsWith("/api/v1/public/receipts/")) {
          privatePublicRead ||=
            request.headers.has("cookie") ||
            request.headers.has("x-csrf-token") ||
            !response.headers.get("cache-control")?.includes("no-store") ||
            response.headers.get("referrer-policy") !== "no-referrer";
        }
        return response;
      },
    });
    let next: Bun.Subprocess | undefined;
    try {
      next = Bun.spawn(
        [
          process.execPath,
          "--no-env-file",
          "--no-install",
          "--bun",
          "next",
          "start",
          "-H",
          loopback,
          "-p",
          String(webPort),
        ],
        {
          cwd: web,
          env: {
            PATH: process.env.PATH,
            NODE_ENV: "production",
            NEXT_TELEMETRY_DISABLED: "1",
            STEED_API_ORIGIN: `http://${loopback}:${port}`,
            STEED_PUBLIC_DEPLOYMENT: JSON.stringify(ledger.deployment),
          },
          stdout: "inherit",
          stderr: "inherit",
          stdin: "ignore",
        },
      );
      await waitUntilReady(origin, ledger.deployment.epoch, next);
      await run({
        origin,
        writes,
        async finish(seconds) {
          clock.now += seconds;
          assert(await worker.runOnce(), "Expected a due local job");
          assert.equal(await worker.runOnce(), false, "Unexpected duplicate job");
        },
        expire() {
          clock.now += 3601;
        },
      });
      assert(
        !privatePublicRead,
        "A public receipt read carried private credentials or lacked privacy headers",
      );
    } finally {
      if (next) {
        next.kill("SIGTERM");
        const escalation = setTimeout(() => next?.kill("SIGKILL"), 5000);
        await next.exited;
        clearTimeout(escalation);
      }
      await api.stop(true);
    }
  });
}
