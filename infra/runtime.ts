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
    // Neither the Next adapter nor compiler integration is used by the Bun API.
    if (optional[entry.name]?.optional && ["next", "typescript"].includes(entry.name)) continue;
    if (entry.isSymbolicLink()) dependency(join(dir, entry.name));
    else if (entry.name.startsWith("@") && entry.isDirectory())
      copyDependencies(join(dir, entry.name), optional);
  }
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
    cpSync(path, join(output, path), {
      recursive: true,
      verbatimSymlinks: true,
      filter: (file) => !/(?:\.d\.[cm]?ts|\.map)$/.test(file),
    });
    const metadata = JSON.parse(readFileSync(join(path, "package.json"), "utf8"));
    copyDependencies(join(store, "node_modules"), metadata.peerDependenciesMeta ?? {});
    return;
  }
  assert(/^((apps|packages)\/[^/]+)$/.test(path) && path !== "apps/web");
  const manifest = join(path, "package.json");
  const metadata = JSON.parse(readFileSync(manifest, "utf8"));
  copy(manifest);
  cpSync(join(path, "src"), join(output, path, "src"), { recursive: true });
  for (const name of Object.keys(metadata.dependencies ?? {}))
    dependency(join(path, "node_modules", name));
}

if (import.meta.main) {
  assert.equal(Bun.version, readFileSync(".bun-version", "utf8").trim());
  assert(!existsSync(output), "Build from a clean source directory");
  mkdirSync(output);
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
