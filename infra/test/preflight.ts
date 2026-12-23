import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { contextMatcher } from "./context";

// Rehearse the container stages from one committed source tree. The isolated PATH
// contains Bun plus shell utilities. No inherited credentials, Node or local .env.
const root = resolve(import.meta.dir, "../..");
const args = Bun.argv.slice(2);
assert(
  args.length === 0 || (args.length === 1 && args[0] === "--offline"),
  "Usage: bun infra/test/preflight.ts [--offline]",
);
const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
await probe.stop(true);
const dir = mkdtempSync(join(tmpdir(), "steed-host-preflight-"));
try {
  const bin = join(dir, "bin");
  const build = join(dir, "source");
  const runtime = join(dir, "runtime");
  const env = {
    HOME: join(dir, "home"),
    TMPDIR: join(dir, "tmp"),
    PATH: bin,
    BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
    STEED_HOSTED: "1",
    NEXT_TELEMETRY_DISABLED: "1",
  };
  for (const path of [bin, build, env.HOME, env.TMPDIR]) mkdirSync(path);
  for (const [from, name] of [
    [process.execPath, "bun"],
    ["/bin/sh", "sh"],
    ["/usr/bin/env", "env"],
  ] as const)
    symlinkSync(from, join(bin, name));

  const git = (args: string[]) => {
    const result = Bun.spawnSync([Bun.which("git")!, ...args], {
      cwd: root,
      env: { ...env, PATH: "/usr/bin:/bin" },
    });
    assert.equal(result.exitCode, 0, "Cannot read tracked build inputs");
    return result.stdout.toString();
  };
  const ref = git(["rev-parse", "HEAD"]).trim();
  assert.equal(Bun.version, git(["show", `${ref}:.bun-version`]).trim());
  const include = contextMatcher(git(["show", `${ref}:.dockerignore`]));
  const files: string[] = [];
  for (const entry of git(["ls-tree", "-rz", ref]).split("\x00")) {
    const path = entry.slice(entry.indexOf("\t") + 1);
    if (!path || !include(path)) continue;
    assert(/^100(?:644|755) blob /.test(entry), `Build inputs must be regular files: ${path}`);
    files.push(path);
  }
  assert(files.length > 0, "Refusing an unfiltered archive");
  const archive = join(dir, "input.tar");
  git(["--literal-pathspecs", "archive", "--format=tar", `--output=${archive}`, ref, "--", ...files]);
  console.info(`Building ${files.length} tracked inputs from ${ref.slice(0, 12)}`);
  const run = (argv: string[], cwd = build, extra: Record<string, string> = {}) => {
    const result = Bun.spawnSync(argv, {
      cwd,
      env: { ...env, ...extra },
      stdout: "inherit",
      stderr: "inherit",
      timeout: 240_000,
    });
    assert.equal(result.exitCode, 0, `Hosted packaging failed at ${argv.join(" ")}`);
  };
  run([Bun.which("tar")!, "-xf", archive]);
  run(["bun", "install", "--frozen-lockfile", "--linker", "isolated", ...args], build, {
    BUN_INSTALL_CACHE_DIR: process.env.BUN_INSTALL_CACHE_DIR ?? join(homedir(), ".bun/install/cache"),
  });
  run(["bun", "run", "proofs:build"]);
  run(["bun", "scripts/stage.ts"]);
  run(["bun", "run", "build"], join(build, "apps/web"));
  run(["bun", "infra/check-assets.ts"]);
  run(["bun", "infra/runtime.ts"]);
  renameSync(join(build, ".runtime"), runtime);
  // Use the same harness from the archive revision, outside both application trees.
  const checks = ["infra/runtime.ts", "infra/test/web-smoke.ts", "infra/test/runtime-smoke.ts"];
  git(["archive", "--format=tar", `--output=${archive}`, ref, "--", ...checks]);
  run([Bun.which("tar")!, "-xf", archive], dir);
  run(["bun", "--no-install", "--no-env-file", "infra/test/web-smoke.ts", build, runtime], dir, {
    NODE_ENV: "production",
  });
} finally {
  rmSync(dir, { recursive: true, force: true });
}
