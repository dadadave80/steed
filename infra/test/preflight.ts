import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { dockerContext } from "../archive/inputs";
import { isolatedBuild } from "./build";
import { contextMatcher } from "./context";

const { values } = parseArgs({
  args: Bun.argv.slice(2),
  strict: true,
  options: { offline: { type: "boolean" }, output: { type: "string" } },
});
const destination = values.output === undefined ? undefined : resolve(values.output);
if (destination) {
  assert(!existsSync(destination), "Choose a new export directory");
  let parent = realpathSync(dirname(destination));
  while (true) {
    assert(!existsSync(join(parent, ".git")), "Export only outside a Git working tree");
    if (parent === dirname(parent)) break;
    parent = dirname(parent);
  }
}
await isolatedBuild(!!values.offline, ({ dir, ref, files, read, extract, run, install }) => {
  const build = join(dir, "source");
  const runtime = join(dir, "runtime");
  const selected = files.filter(contextMatcher(read("infra/build-inputs.txt")));
  console.info(`Building ${selected.length} tracked inputs from ${ref.slice(0, 12)}`);
  extract(selected, build);
  install(build);
  run(["bun", "run", "proofs:build"], build);
  run(["bun", "scripts/stage.ts"], build);
  run(["bun", "run", "build"], join(build, "apps/web"));
  run(["bun", "infra/check-assets.ts"], build);
  run(["bun", "infra/runtime.ts"], build);
  renameSync(join(build, ".runtime"), runtime);
  // Use the same harness from the archive revision, outside both application trees.
  extract(
    [
      "infra/runtime.ts",
      "infra/sample-files.ts",
      "infra/test/web-smoke.ts",
      "infra/test/runtime-smoke.ts",
    ],
    dir,
  );
  run(["bun", "--no-install", "--no-env-file", "infra/test/web-smoke.ts", build, runtime], dir, {
    NODE_ENV: "production",
  });
  if (destination) {
    // Buildah prunes ignored parent directories before matching some glob negations.
    // Expand the approved files to literal paths, including Next's [name] directories.
    const inputs = [...selected, "vercel.json"].sort();
    const rules = dockerContext(inputs);
    const allowed = contextMatcher(rules);
    for (const path of selected) {
      for (let p = path; p !== "."; p = dirname(p)) assert(allowed(p), "Unreachable input " + p);
    }
    mkdirSync(destination, { mode: 0o700 });
    extract(inputs, destination);
    writeFileSync(join(destination, ".dockerignore"), rules, { flag: "wx" });
    // An owner-only umask on the host must not block USER bun in the image.
    for (const name of [...inputs, ".dockerignore"]) {
      chmodSync(join(destination, name), 0o644);
      for (let p = dirname(name); p !== "."; p = dirname(p)) chmodSync(join(destination, p), 0o755);
    }
    console.info(`Exported ${inputs.length + 1} service inputs to ${destination} from ${ref}`);
  }
});
