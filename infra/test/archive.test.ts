import { expect, test } from "bun:test";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { localDiagnostics } from "../../apps/web/lib/diagnostics";
import { preparePacket, previewFiles } from "../archive/inputs";
import { archiveSource } from "../archive/source";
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

test("archive packet allows reviewed files and dynamic page directories only", async () => {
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
      "apps/web/app/budgets/manage/page.tsx",
      "apps/web/lib/budget-plan.ts",
      "apps/web/lib/testnet-addresses.ts",
      "apps/web/components/budget-manager.tsx",
      "apps/web/components/budget-work.tsx",
      "apps/web/components/budget-grant.tsx",
      "packages/sdk/src/dispatch-work.ts",
      "packages/sdk/src/dispatch-work-effects.ts",
      "apps/web/app/examples/[name]/secrets.ts",
      "apps/web/app/examples/other/page.tsx",
      "apps/api/src/index.ts",
      "apps/runtime/src/testnet.ts",
      "packages/db/src/connection.ts",
      "packages/engine/src/jobs.ts",
      "packages/provision/package.json",
      "circuits/release/private.wasm",
      "circuits/release/draft.zkey",
      "circuits/release/mission.vector.json",
      "apps/web/public/proofs/private.wtns",
      "journal.json",
    ]) {
      expect(included(path), path).toBe(false);
      expect(list).not.toContain(path);
    }
    for (const path of list.filter((file) => file.endsWith("package.json"))) {
      const pkg = JSON.parse(readFileSync(join(dir, path), "utf8"));
      if (path === "packages/sdk/package.json") expect(pkg.exports["./dispatch-work"]).toBeUndefined();
      if (path === "packages/engine/package.json")
        expect(pkg.dependencies["@steed/db"]).toBe("workspace:*");
      if (path === "packages/db/package.json") {
        expect(pkg.exports).toEqual({ ".": "./src/types.ts" });
        expect(pkg.dependencies).toBeUndefined();
      }
      expect(pkg.scripts).toEqual(
        path === "apps/web/package.json"
          ? { build: "bun --bun next build && bun --no-install ../../infra/archive/assemble.ts" }
          : undefined,
      );
    }
    const original = archiveSource(dir);
    const members = await new Bun.Archive(original).files();
    expect([...members.keys()].sort()).toEqual(list);
    for (const [name, member] of members) {
      const bytes = Buffer.from(await member.arrayBuffer());
      expect(bytes.equals(readFileSync(join(dir, name))), name).toBe(true);
    }
    for (const p of ["mission", "payments"])
      for (const ext of ["wasm", "zkey"])
        expect(members.has("circuits/release/" + p + "." + ext)).toBe(true);
    expect(members.has("README.md")).toBe(true);
    expect(members.has("apps/web/public/licenses/LICENSE")).toBe(true);
    expect(members.has("apps/web/public/licenses/LICENSES/GPL-3.0-only.txt")).toBe(true);
    expect(members.has("apps/web/steed-source.tar.gz")).toBe(false);
    // Reproduce the container context. Control files may be consumed by the host.
    for (const control of ["vercel.json", "Dockerfile", ".vercelignore", ".dockerignore"])
      rmSync(join(dir, control));
    writeFileSync(join(dir, "apps/web/steed-source.tar.gz"), original);
    writeFileSync(join(dir, ".env"), "never included");
    expect(archiveSource(dir).equals(original)).toBe(true);
    const entry = join(dir, "infra/archive/source-index.json");
    const index = JSON.parse(readFileSync(entry, "utf8"));
    for (const path of [
      "../outside",
      "/absolute",
      ".env",
      "apps/web/steed-source.tar.gz",
      "node_modules/tool/index.js",
    ]) {
      writeFileSync(entry, JSON.stringify({ ...index, files: [path, ...list].sort() }));
      expect(() => archiveSource(dir)).toThrow();
    }
    writeFileSync(entry, JSON.stringify(index));
    const key = "circuits/release/payments.zkey";
    writeFileSync(join(dir, key), "unexpected");
    expect(() => archiveSource(dir)).toThrow(key);
    copyFileSync(join(root, key), join(dir, key));
    rmSync(join(dir, "README.md"));
    symlinkSync(".env", join(dir, "README.md"));
    expect(() => archiveSource(dir)).toThrow();
    writeFileSync(join(dir, "apps/web/lib/samples/payments.json"), "{}");
    expect(() => preparePacket(dir)).toThrow("Unreviewed public fixture: payments");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30000);

function packet() {
  const dir = mkdtempSync(join(tmpdir(), "steed-archive-home-"));
  for (const path of previewFiles) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    copyFileSync(join(root, path), join(dir, path));
  }
  return { dir, list: preparePacket(dir) };
}

test("the archive keeps v1's home page", () => {
  expect(previewFiles).toContain("apps/web/archive/home.tsx");
  expect(previewFiles).not.toContain("apps/web/app/page.tsx");
  expect(previewFiles).not.toContain("apps/web/app/not-found.tsx");
  const { dir, list } = packet();
  try {
    const home = readFileSync(join(dir, "apps/web/app/page.tsx"), "utf8");
    expect(home).toContain("<Exhibits />");
    expect(home).toContain('from "../components/exhibits"');
    expect(list).toContain("apps/web/app/page.tsx");
    expect(list).not.toContain("apps/web/archive/home.tsx");
    // Its lost page leads to the desk, because it has no shipments.
    const lost = readFileSync(join(dir, "apps/web/app/not-found.tsx"), "utf8");
    expect(lost).toContain('href="/app"');
    expect(lost).not.toContain("components/ship");
    expect(list).toContain("apps/web/components/shell.tsx");
    expect(list).toContain("apps/web/lib/ship-paths.ts");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("every file that the archive's code imports is in it", () => {
  const { dir, list } = packet();
  try {
    const code = new Bun.Transpiler({ loader: "tsx" });
    const lost = list
      .filter((path) => /\.tsx?$/.test(path))
      .flatMap((path) =>
        code
          .scanImports(readFileSync(join(dir, path), "utf8"))
          .filter(({ path: asked }) => asked.startsWith("."))
          .filter(
            ({ path: asked }) =>
              !["", ".ts", ".tsx", "/index.ts"].some((end) => {
                const at = join(dir, dirname(path), asked + end);
                return existsSync(at) && statSync(at).isFile();
              }),
          )
          .map(({ path: asked }) => `${path} asks for ${asked}`),
      );
    expect(lost).toEqual([]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("no shipment screen enters the archive", () => {
  for (const path of previewFiles) expect(path).not.toMatch(/components\/ship\/|lib\/ship\/|\(ship\)/);
  const { dir, list } = packet();
  try {
    for (const path of list)
      expect(path).not.toMatch(/components\/ship\/|lib\/ship\/|\(ship\)|shipment|waybill/);
    const sdk = JSON.parse(read("packages/sdk/package.json")).exports;
    const mission = JSON.parse(read("packages/mission/package.json")).exports;
    const packed = (path: string) => JSON.parse(readFileSync(join(dir, path), "utf8")).exports;
    for (const name of [
      "./waybill",
      "./waybill-types",
      "./shipment",
      "./shipment-wire",
      "./shipment-check",
    ]) {
      expect(sdk[name], name).toBe(`./src/${name.slice(2)}.ts`);
      expect(packed("packages/sdk/package.json")[name], name).toBeUndefined();
    }
    expect(mission).toEqual({ ".": "./src/index.ts", "./waybill": "./src/waybill.ts" });
    expect(packed("packages/mission/package.json")).toEqual({ ".": "./src/index.ts" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("diagnostics stay disabled on hosted and archive pages even when requested", () => {
  expect(previewFiles).toContain("apps/web/components/diagnostics.tsx");
  expect(previewFiles).toContain("apps/web/lib/diagnostics.ts");
  for (const key of ["STEED_HOSTED", "STEED_ARCHIVE_ONLY", "VERCEL"])
    expect(localDiagnostics({ [key]: "1", STEED_LOCAL_DIAGNOSTICS: "1" })).toBe(false);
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
          STEED_LOCAL_DIAGNOSTICS: "sentinel",
          NEXT_PUBLIC_STEED_LOCAL_DIAGNOSTICS: "sentinel",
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
