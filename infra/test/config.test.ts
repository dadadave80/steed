import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { included } from "./context";

const root = resolve(import.meta.dir, "../..");
const read = (path: string) => readFileSync(resolve(root, path), "utf8");
const config = JSON.parse(read("vercel.json"));
const dockerfile = read("infra/Dockerfile");

test("service routes preserve the API path and never select the worker", () => {
  const route = (path: string) =>
    config.rewrites.find((r: { source: string }) => new RegExp(`^${r.source}$`).test(path))?.destination;
  for (const p of ["/api/v1", "/api/v1/", "/api/v1/health", "/api/v1/auth/login", "/api/v1/paid/report"])
    expect(route(p)).toEqual({ service: "api" });
  for (const p of [
    "/",
    "/jobs",
    "/api/v10/health",
    "/app",
    "/missions",
    "/proofs/worker.js",
    "/r/receipt",
  ])
    expect(route(p)).toEqual({ service: "web" });
  expect(Object.keys(config.services).sort()).toEqual(["api", "web", "worker"]);
  expect(config.services.api.bindings).toEqual([
    { type: "service", service: "worker", format: "url", env: "STEED_WORKER_URL" },
  ]);
  expect(config.services.worker.bindings).toBeUndefined();
  expect(config.services.web.bindings).toBeUndefined();
  expect(config.rewrites).toHaveLength(3);
  expect(Object.keys(config).sort()).toEqual(["$schema", "rewrites", "services"]);
});

test("three independent targets share one immutable Bun compiler and install", () => {
  const version = read(".bun-version").trim();
  expect(JSON.parse(read("package.json")).packageManager).toBe(`bun@${version}`);
  expect(dockerfile.split("\n")[0]).toMatch(
    new RegExp(`^FROM oven/bun:${version}-slim@sha256:[a-f0-9]{64} AS base$`),
  );
  for (const service of ["web", "api", "worker"]) {
    expect(config.services[service]).toMatchObject({
      root: ".",
      runtime: "container",
      entrypoint: `infra/Dockerfile#${service}`,
    });
    expect(dockerfile).toContain(` AS ${service}\n`);
  }
  expect(dockerfile).toContain("bun install --frozen-lockfile --linker isolated");
  expect(dockerfile).not.toContain("--ignore-scripts");
  expect(dockerfile).not.toMatch(/^(?:ARG |ADD |.*\.env\b)/m);
  expect(dockerfile).toContain("STEED_HOSTED=1");
  expect(dockerfile).toContain("bun run proofs:build");
  expect(dockerfile).toContain("bun scripts/stage.ts");
  expect(dockerfile).toContain("bun infra/check-assets.ts");
  expect(dockerfile).toContain("apps/runtime/src/testnet.ts");
  expect(dockerfile).toContain("STEED_SERVICE=worker");
  expect(dockerfile).toContain("STEED_SERVICE=api");
  expect(dockerfile.match(/^USER bun$/gm)).toHaveLength(2);
});

test("repository build context contains all runtime source files, public art and authenticated proof assets", () => {
  const paths = [
    ".bun-version",
    "bunfig.toml",
    "bun.lock",
    "package.json",
    "tsconfig.base.json",
    "packages/paid-service/scripts/build-mpp.ts",
    "packages/prover/scripts/artifacts.ts",
    "packages/prover/scripts/paths.ts",
    "scripts/stage.ts",
    "circuits/lib/context.circom",
    "circuits/mission.circom",
    "circuits/payments.circom",
    "circuits/release/manifest.json",
    "apps/web/next.config.ts",
    "apps/web/postcss.config.mjs",
    "infra/Dockerfile",
    "infra/web.sh",
    "infra/runtime.ts",
    "infra/check-assets.ts",
  ];
  for (const glob of [
    "{apps,packages}/*/package.json",
    "{apps,packages}/*/src/**/*.{ts,tsx,css}",
    "apps/web/{app,components,lib}/**/*.{ts,tsx,css,svg}",
    "apps/web/public/exhibits/*.{glb,webp}",
    "circuits/release/*.{zkey,wasm,json}",
    "packages/bay-scene/assets/*.{jpg,png}",
  ])
    paths.push(...new Bun.Glob(glob).scanSync({ cwd: root, onlyFiles: true }));
  expect(paths.length).toBeGreaterThan(150);
  for (const path of paths) expect(included(path), path).toBe(true);
});

test("no credentials, build outputs, environment files or local databases enter either image", () => {
  for (const file of [
    ".git/config",
    ".stellar/identity/owner.toml",
    ".steed/rehearsal.secret",
    "apps/runtime/.env",
    "packages/db/src/.env.dev",
    "apps/web/app/node_modules/x/index.ts",
    "packages/paid-service/node_modules/@stellar/mpp/dist/index.js",
    "apps/web/.next/static/chunk.js",
    "apps/web/public/proofs/manifest.json",
    "apps/web/public/exhibits/seed.key",
    "target/wasm32v1-none/release/steed_settlement.wasm",
    "circuits/release/mission.private.json",
    "circuits/artifacts/local/site/worker.js",
    "infra/.work/temp/package.json",
    "infra/test/web-smoke.ts",
    "server.env",
    "journal.json",
    "backup/steed.sqlite-wal",
  ])
    expect(included(file), file).toBe(false);
});

test("the web launcher strips runtime credentials before Next runs", () => {
  const dir = mkdtempSync(join(tmpdir(), "steed-web-env-"));
  try {
    const stub = join(dir, "bun");
    writeFileSync(stub, "#!/bin/sh\n/usr/bin/env\n");
    chmodSync(stub, 0o700);
    const result = Bun.spawnSync(["/bin/sh", "infra/web.sh"], {
      cwd: root,
      env: {
        PATH: `${dir}:/usr/bin:/bin`,
        PORT: "8080",
        STEED_DATABASE_URL: "private",
        STEED_TESTNET_CONFIG: "private",
        STEED_DATABASE_KEY: "private",
        STEED_WORKER_URL: "private",
        STEED_WORKER_SECRET: "private",
        STEED_GATEWAY_KEY: "private",
        STEED_PUBLIC_DEPLOYMENT: "public-test",
        STEED_TESTNET_PIN: "public-pin",
      },
    });
    expect(result.exitCode).toBe(0);
    const output = result.stdout.toString();
    expect(output).not.toContain("=private\n");
    expect(output).toContain("STEED_PUBLIC_DEPLOYMENT=public-test");
    expect(output).toContain("STEED_TESTNET_PIN=public-pin");
    expect(output).toContain("STEED_HOSTED=1");
    expect(output).toContain("HOSTNAME=0.0.0.0");
    expect(output).toContain("PORT=8080");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
