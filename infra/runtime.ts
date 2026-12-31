import assert from "node:assert/strict";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
} from "node:fs";
import { dirname, join, relative } from "node:path";

export const noticeFiles = [
  "LICENSE",
  "THIRD_PARTY_NOTICES.md",
  "LICENSES/Apache-2.0.txt",
  "LICENSES/GPL-3.0-only.txt",
  "LICENSES/DM-Sans.txt",
  "LICENSES/Mona-Sans.txt",
  "LICENSES/Newsreader.txt",
  "LICENSES/IBM-Plex-Mono.txt",
  "LICENSES/Dependencies.txt",
] as const;

const source = realpathSync(".");
const output = join(source, ".runtime");
const visited = new Set<string>();

function copy(file: string) {
  const path = join(output, file);
  mkdirSync(dirname(path), { recursive: true });
  copyFileSync(file, path);
}

function dependency(path: string) {
  const target = relative(source, realpathSync(path));
  assert(
    /^(packages|apps|node_modules\/\.bun)\//.test(target),
    "Unexpected package outside the isolated install",
  );
  const destination = join(output, path);
  mkdirSync(dirname(destination), { recursive: true });
  symlinkSync(relative(dirname(destination), join(output, target)), destination, "dir");
  visit(target);
}

function copyDependencies(dir: string, optional: Record<string, { optional?: boolean }>) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    // The role processes execute JS/TS directly under Bun. Do not copy type-only packages.
    if (entry.name === "@types" || entry.name === "bun-types") continue;
    // Neither the Next adapter nor compiler integration is used by the Bun API.
    if (optional[entry.name]?.optional && ["next", "typescript"].includes(entry.name)) continue;
    if (entry.isSymbolicLink()) dependency(join(dir, entry.name));
    else if (entry.name.startsWith("@") && entry.isDirectory())
      copyDependencies(join(dir, entry.name), optional);
  }
}

export function dependencyFile(name: string, file: string) {
  if (!file) return true;
  if (/(?:\.d\.[cm]?ts|\.(?:test|spec)\.[cm]?[jt]sx?|\.map)$/.test(file)) return false;
  // Only package-root test directories. For example, viem/actions/test is real API code.
  const root = file.split("/")[0]!;
  if (["test", "tests", "__tests__", "benchmarks"].includes(root)) return false;
  if (name === "circom_runtime" && root === "c") return false;
  if (name === "@stellar/stellar-sdk" && root === "dist") return false;
  // This Git dependency also includes integration fixtures and a demo app.
  if (name === "@stellar/mpp")
    return /^(dist|package\.json|LICENSE\b.*|COPYING\b.*|NOTICE\b.*|README\.md)$/i.test(root);
  return true;
}

export function workspaceFile(path: string) {
  return (
    !/\.(test|spec)\.tsx?$/.test(path) &&
    !/^apps\/runtime\/src\/(loopback|start)\.ts$/.test(path) &&
    !/^packages\/provision\/src\/(cli|provision|transaction)\.ts$/.test(path) &&
    path !== "packages/engine/src/local.ts" &&
    path !== "packages/prover/src/fixtures.ts"
  );
}

// A filtered install still materializes unrelated workspaces in Bun's virtual store.
// Keep only workspace production dependencies and their actual isolated package links.
// This preserves peer resolution and the audited MPP dist emitted by postinstall.
function visit(path: string) {
  if (visited.has(path)) return;
  visited.add(path);
  if (path.startsWith("node_modules/.bun/")) {
    const store = path.split("/").slice(0, 3).join("/");
    assert(path.startsWith(`${store}/node_modules/`));
    const metadata = JSON.parse(readFileSync(join(path, "package.json"), "utf8"));
    cpSync(path, join(output, path), {
      recursive: true,
      verbatimSymlinks: true,
      filter: (file) => dependencyFile(metadata.name, relative(path, file)),
    });
    copyDependencies(join(store, "node_modules"), metadata.peerDependenciesMeta ?? {});
    return;
  }
  assert(/^((apps|packages)\/[^/]+)$/.test(path) && path !== "apps/web");
  const manifest = join(path, "package.json");
  const metadata = JSON.parse(readFileSync(manifest, "utf8"));
  copy(manifest);
  cpSync(join(path, "src"), join(output, path, "src"), {
    recursive: true,
    filter: (file) => workspaceFile(relative(source, file)),
  });
  for (const name of Object.keys(metadata.dependencies ?? {}))
    dependency(join(path, "node_modules", name));
}

if (import.meta.main) {
  assert.equal(Bun.version, readFileSync(".bun-version", "utf8").trim());
  assert(!existsSync(output), "Build from a clean source directory");
  mkdirSync(output);
  for (const name of noticeFiles) copy(name);
  for (const name of ["manifest.json", "mission.vk.json", "payments.vk.json"])
    copy(`circuits/release/${name}`);
  visit("apps/runtime");
  assert(
    existsSync(
      join(output, "packages/paid-service/node_modules/@stellar/mpp/dist/charge/client/index.js"),
    ),
    "Missing audited MPP postinstall output",
  );
  assert(!existsSync(join(output, "apps/web")));
  assert(!readdirSync(join(output, "node_modules/.bun")).some((name) => name.startsWith("next@")));
  console.info("Packaged", visited.size, "runtime packages");
}
