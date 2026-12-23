import { expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { preparePacket, previewFiles } from "../archive/inputs";
import { contextMatcher } from "./context";

const root = resolve(import.meta.dir, "../..");
const read = (file: string) => readFileSync(join(root, file), "utf8");

test("only the web container is routed, and archive mode is set before compilation", () => {
  const config = JSON.parse(read("infra/archive/vercel.json"));
  expect(config.services).toEqual({
    web: { root: ".", runtime: "container", entrypoint: "Dockerfile#web" },
  });
  expect(config.rewrites).toEqual([{ source: "/(.*)", destination: { service: "web" } }]);
  expect(Object.keys(config).sort()).toEqual(["$schema", "rewrites", "services"]);
  const file = read("infra/archive/Dockerfile");
  expect(file.split("\n")[0]).toBe(read("infra/Dockerfile").split("\n")[0]);
  expect(file).toMatch(
    /ENV STEED_ARCHIVE_ONLY=1 STEED_HOSTED=1.*FROM base AS build.*bun run build.*FROM base AS web/s,
  );
  expect(file).toContain("bun install --frozen-lockfile --ignore-scripts --linker isolated");
  expect(file).toContain("USER bun");
  expect(file).not.toMatch(/(?:^ARG |^ADD |\.env\b|--from=runtime|STEED_SERVICE)/m);
  expect(read("vercel.json")).not.toBe(read("infra/archive/vercel.json"));
});

test("archive packet allows reviewed files and dynamic page directories only", () => {
  const dir = mkdtempSync(join(tmpdir(), "steed-archive-test-"));
  try {
    expect(new Set(previewFiles).size).toBe(previewFiles.length);
    for (const path of previewFiles) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      copyFileSync(join(root, path), join(dir, path));
    }
    const list = preparePacket(dir);
    const included = contextMatcher(readFileSync(join(dir, ".dockerignore"), "utf8"));
    for (const file of list) {
      if (["vercel.json", ".vercelignore", ".dockerignore"].includes(file)) continue;
      expect(included(file), file).toBe(true);
      let parent = dirname(file);
      while (parent !== ".") {
        expect(included(parent), parent).toBe(true);
        parent = dirname(parent);
      }
    }
    for (const path of [
      ".git/config",
      ".env",
      "apps/web/.env.local",
      "apps/web/lib/samples/key.json",
      "apps/web/app/api/route.ts",
      "apps/web/app/examples/[name]/secrets.ts",
      "apps/web/app/examples/other/page.tsx",
      "apps/api/src/index.ts",
      "apps/runtime/src/testnet.ts",
      "packages/db/src/connection.ts",
      "packages/engine/src/jobs.ts",
      "packages/provision/package.json",
      "circuits/release/payments.wasm",
      "circuits/release/mission.zkey",
      "circuits/release/mission.vector.json",
      "apps/web/public/proofs/private.wtns",
      "journal.json",
    ]) {
      expect(included(path), path).toBe(false);
      expect(list).not.toContain(path);
    }
    for (const path of list.filter((file) => file.endsWith("package.json"))) {
      const pkg = JSON.parse(readFileSync(join(dir, path), "utf8"));
      expect(pkg.scripts).toEqual(
        path === "apps/web/package.json" ? { build: "bun --bun next build" } : undefined,
      );
    }
    writeFileSync(join(dir, "apps/web/lib/samples/payments.json"), "{}");
    expect(() => preparePacket(dir)).toThrow("Unreviewed public fixture: payments");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("archive launcher clears service, deployment and sponsor settings", () => {
  const dir = mkdtempSync(join(tmpdir(), "steed-archive-env-"));
  try {
    writeFileSync(join(dir, "bun"), "#!/bin/sh\n/usr/bin/env\n", { mode: 0o700 });
    for (const port of [undefined, "8080"]) {
      const result = Bun.spawnSync(["/bin/sh", "infra/archive/web.sh"], {
        cwd: root,
        env: {
          PATH: `${dir}:/usr/bin:/bin`,
          PORT: port,
          STEED_HOSTED: "0",
          STEED_ARCHIVE_ONLY: "0",
          STEED_PUBLIC_DEPLOYMENT: "sentinel",
          STEED_TESTNET_CONFIG: "sentinel",
          STEED_TESTNET_WRITES: "sentinel",
          STEED_TESTNET_PIN: "sentinel",
          STEED_DATABASE_KEY: "sentinel",
          STEED_GATEWAY_KEY: "sentinel",
        },
      });
      expect(result.exitCode).toBe(0);
      const output = result.stdout.toString();
      expect(output).not.toContain("sentinel");
      expect(output).toContain("STEED_HOSTED=1");
      expect(output).toContain("STEED_ARCHIVE_ONLY=1");
      expect(output).toContain(`PORT=${port ?? "80"}\n`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
