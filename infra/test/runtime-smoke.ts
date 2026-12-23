import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { SQL } from "bun";

// Walk the files that actually ship. Symlinks in a Bun isolated installation must remain
// inside the final image, including after the image moves outside the source workspace.
export function inventory(root: string, name: string) {
  const base = realpathSync(root);
  let bytes = 0;
  let files = 0;
  function visit(path: string) {
    for (const item of readdirSync(path, { withFileTypes: true })) {
      const file = join(path, item.name);
      const short = relative(base, file);
      if (item.isSymbolicLink()) {
        assert(!isAbsolute(readlinkSync(file)) && realpathSync(file).startsWith(`${base}/`), short);
        continue;
      }
      if (item.isDirectory()) {
        visit(file);
        continue;
      }
      assert(
        item.isFile() &&
          !/(^|\/)(\.env(\..*)?|\.steed|\.git|\.stellar|\.vercel|server\.env|journal\.json|.*\.(?:sqlite.*|pem|secret|key|ptau|wtns))$/.test(
            short,
          ),
        short,
      );
      bytes += statSync(file).size;
      files++;
    }
  }
  visit(base);
  assert(files > 100);
  console.info(`${name}: ${files} files, ${(bytes / 1048576).toFixed(1)} MiB of content`);
}

// Execute only the isolated copies. Use the real hosted settings validator and
// Testnet services with synthetic credentials, an in-memory store and blocked HTTP.
export async function runtimeSmoke(path: string) {
  const root = realpathSync(path);
  const file = (name: string) => join(root, name);
  inventory(root, "Shared API, worker and paid service");
  assert.deepEqual(readdirSync(root).sort(), [
    "LICENSE",
    "LICENSES",
    "THIRD_PARTY_NOTICES.md",
    "apps",
    "circuits",
    "node_modules",
    "packages",
  ]);
  assert.deepEqual(readdirSync(file("apps")).sort(), ["api", "runtime", "worker"]);
  assert.deepEqual(readdirSync(file("circuits/release")).sort(), [
    "manifest.json",
    "mission.vk.json",
    "payments.vk.json",
  ]);
  const installed = readdirSync(file("node_modules/.bun"));
  assert(!installed.some((name) => /^(?:next|typescript|bun-types|playwright|three)@/.test(name)));
  assert.equal(installed.filter((name) => name.startsWith("@stellar+stellar-sdk@")).length, 1);
  assert(installed.some((name) => name.startsWith("@stellar+stellar-sdk@17.5.0")));
  for (const name of [
    "apps/runtime/src/loopback.ts",
    "apps/runtime/src/start.ts",
    "packages/provision/src/cli.ts",
    "packages/engine/src/local.ts",
    "packages/paid-service/node_modules/@stellar/mpp/sdk",
  ])
    assert(!existsSync(file(name)), name);
  for (const glob of ["**/*.test.ts", "**/*.zkey", "**/proving_key.bin", "**/witness.bin", "**/*.glb"]) {
    const found = new Bun.Glob(glob).scanSync({ cwd: root, dot: true, onlyFiles: true });
    assert(found.next().done, glob);
  }
  for (const side of ["client", "server"])
    assert(
      readFileSync(file(`packages/paid-service/node_modules/@stellar/mpp/dist/charge/${side}/index.js`))
        .length,
    );

  const original = globalThis.fetch;
  let attempts = 0;
  Object.assign(globalThis, {
    fetch: async () => {
      attempts++;
      throw Error("The packaging smoke test forbids external HTTP");
    },
  });
  try {
    await import(file("apps/runtime/src/testnet.ts"));
    const { runtimeConfig } = (await import(
      file("apps/runtime/src/config.ts")
    )) as typeof import("../../apps/runtime/src/config");
    const { testnetRuntime } = (await import(
      file("apps/runtime/src/live.ts")
    )) as typeof import("../../apps/runtime/src/live");
    const { prepareAccountSchema } = (await import(
      file("packages/auth-service/src/index.ts")
    )) as typeof import("../../packages/auth-service/src/index");
    const { openStore } = (await import(
      file("packages/db/src/index.ts")
    )) as typeof import("../../packages/db/src/index");
    const { buildRelease, NETWORK_ID } = (await import(
      file("packages/provision/src/release.ts")
    )) as typeof import("../../packages/provision/src/release");
    const { loadTestnet } = (await import(
      file("packages/provision/src/index.ts")
    )) as typeof import("../../packages/provision/src/index");
    const random = () => randomBytes(32).toString("hex");
    const credentials = {
      version: 1 as const,
      networkId: NETWORK_ID,
      seed: random(),
      coreHash: random(),
      verifierHash: random(),
    };
    const checkpoint = 1;
    const { deployment, pin } = buildRelease(credentials, checkpoint);
    const packet = Buffer.from(JSON.stringify({ credentials, checkpoint })).toString("base64url");
    assert.throws(() => loadTestnet({ config: packet, pin: random() }));
    const release = loadTestnet({ config: packet, pin });
    const publicEnv = { STEED_PUBLIC_DEPLOYMENT: JSON.stringify(deployment), STEED_TESTNET_PIN: pin };
    const env = {
      ...publicEnv,
      STEED_HOSTED: "1",
      STEED_NETWORK: "testnet",
      STEED_TESTNET_CONFIG: packet,
      STEED_ORIGIN: "https://hosted.example.invalid",
      STEED_DATABASE_KEY: random(),
      STEED_DATABASE_URL: "postgres://test:synthetic-only@postgres.invalid/test?sslmode=verify-full",
      STEED_WORKER_SECRET: random(),
      STEED_TESTNET_WRITES: "disabled",
    };
    assert.throws(() => runtimeConfig({ ...env, STEED_SERVICE: "api" }));
    assert.throws(() => runtimeConfig({ ...env, STEED_SERVICE: "worker" }));
    for (const role of ["api", "worker", "paid"] as const) {
      const config = runtimeConfig({
        ...env,
        STEED_SERVICE: role,
        ...(role === "api" ? { STEED_WORKER_URL: "http://worker.internal" } : {}),
        ...(role === "worker" ? { STEED_PAID_URL: "http://paid.internal/base/" } : {}),
      });
      assert(config.hosted && !config.writing && config.role === role && config.port === 8080);
      assert.equal(config.workerUrl?.href, role === "api" ? "http://worker.internal/jobs" : undefined);
      assert.equal(config.paidUrl?.href, role === "worker" ? "http://paid.internal/base/" : undefined);
      const store = await openStore({
        sqlitePath: ":memory:",
        encryptionKey: config.databaseKey,
        epoch: deployment.epoch,
        network: "testnet",
      });
      const accountSql = role === "api" ? new SQL("sqlite://:memory:") : undefined;
      try {
        if (accountSql) await prepareAccountSchema(accountSql);
        const { app, worker } = testnetRuntime(config, release, store, accountSql);
        assert.equal(worker === undefined, role === "paid");
        const get = async (path: string, status: number, method = "GET") => {
          const response = await app.request(path, { method, headers: { origin: config.origin } });
          assert.equal(response.status, status, `${role} ${method} ${path}`);
          const text = await response.text();
          for (const token of [
            credentials.seed,
            packet,
            env.STEED_WORKER_SECRET,
            env.STEED_DATABASE_KEY,
            env.STEED_DATABASE_URL,
          ])
            assert(!text.includes(token), "Server-only settings in HTTP response");
          return text;
        };
        const current = await get("/api/v1/public/deployments/current", role === "api" ? 200 : 404);
        if (role === "api") {
          assert.deepEqual(JSON.parse(current), deployment);
          assert.equal(await get("/api/v1/session", 200), "null");
        }
        await get("/jobs", 404);
        for (const path of ["/api/v1/guest-sessions", "/api/v1/runs", "/jobs"])
          assert.equal(JSON.parse(await get(path, 503, "POST")).error.code, "SPONSOR_PAUSED");
        const report = `/api/v1/paid/v1/reports/${"a".repeat(64)}`;
        await get(report, 503);
        if (role === "api") {
          const active = testnetRuntime({ ...config, writing: true }, release, store, accountSql);
          assert.equal((await active.app.request(report)).status, 404);
          assert.equal((await active.app.request("/jobs", { method: "POST" })).status, 404);
        } else {
          const active = testnetRuntime({ ...config, writing: true }, release, store);
          assert.equal((await active.app.request(report)).status, role === "paid" ? 403 : 404);
          if (role === "paid") {
            assert.equal((await active.app.request("/jobs", { method: "POST" })).status, 404);
            assert.equal((await active.app.request("/api/v1/network")).status, 404);
          }
        }
      } finally {
        await accountSql?.close();
        await store.close();
      }
    }
    assert.equal(attempts, 0);
    console.info("Hosted API, private worker and paid service verified without external requests");
    return publicEnv;
  } finally {
    Object.assign(globalThis, { fetch: original });
  }
}

if (import.meta.main) await runtimeSmoke(resolve(process.argv[2] ?? ".runtime"));
