import assert from "node:assert/strict";
import { renameSync } from "node:fs";
import { join } from "node:path";
import { isolatedBuild } from "./build";
import { contextMatcher } from "./context";

const args = Bun.argv.slice(2);
assert(
  args.length === 0 || (args.length === 1 && args[0] === "--offline"),
  "Usage: bun infra/test/preflight.ts [--offline]",
);
await isolatedBuild(args.includes("--offline"), ({ dir, ref, files, read, extract, run, install }) => {
  const build = join(dir, "source");
  const runtime = join(dir, "runtime");
  const selected = files.filter(contextMatcher(read(".dockerignore")));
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
  extract(["infra/runtime.ts", "infra/test/web-smoke.ts", "infra/test/runtime-smoke.ts"], dir);
  run(["bun", "--no-install", "--no-env-file", "infra/test/web-smoke.ts", build, runtime], dir, {
    NODE_ENV: "production",
  });
});
