import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "../..");

// Read one committed snapshot. The child PATH contains Bun and shell utilities.
// Build and smoke processes inherit no user credentials, local .env files or Node.
export async function isolatedBuild(
  offline: boolean,
  perform: (build: ReturnType<typeof tools>) => void,
) {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  await probe.stop(true);
  const dir = mkdtempSync(join(tmpdir(), "steed-host-preflight-"));
  try {
    perform(tools(dir, offline));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function tools(dir: string, offline: boolean) {
  const bin = join(dir, "bin");
  const env = {
    HOME: join(dir, "home"),
    TMPDIR: join(dir, "tmp"),
    PATH: bin,
    BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
    STEED_HOSTED: "1",
    NEXT_TELEMETRY_DISABLED: "1",
  };
  for (const path of [bin, env.HOME, env.TMPDIR]) mkdirSync(path);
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
  const read = (name: string) => git(["show", `${ref}:${name}`]);
  const tracked = new Map<string, string>();
  for (const entry of git(["ls-tree", "-rz", ref]).split("\x00")) {
    const split = entry.indexOf("\t");
    if (split >= 0) tracked.set(entry.slice(split + 1), entry.slice(0, split));
  }
  const run = (argv: string[], cwd: string, extra: Record<string, string> = {}) => {
    const result = Bun.spawnSync(argv, {
      cwd,
      env: { ...env, ...extra },
      stdout: "inherit",
      stderr: "inherit",
      timeout: 240_000,
    });
    assert.equal(result.exitCode, 0, `Hosted packaging failed at ${argv.join(" ")}`);
  };
  const extract = (files: string[], cwd: string) => {
    assert(files.length > 0, "Refusing an unfiltered archive");
    for (const file of files)
      assert(
        /^100(?:644|755) blob /.test(tracked.get(file) ?? ""),
        `Missing or non-regular build input: ${file}`,
      );
    const archive = join(dir, "input.tar");
    mkdirSync(cwd, { recursive: true });
    git(["--literal-pathspecs", "archive", "--format=tar", `--output=${archive}`, ref, "--", ...files]);
    run([Bun.which("tar")!, "-xf", archive], cwd);
  };
  const install = (cwd: string, flags = ["--frozen-lockfile"]) =>
    run(["bun", "install", "--linker", "isolated", ...flags, ...(offline ? ["--offline"] : [])], cwd, {
      BUN_INSTALL_CACHE_DIR: process.env.BUN_INSTALL_CACHE_DIR ?? join(homedir(), ".bun/install/cache"),
    });
  return { dir, ref, files: Array.from(tracked.keys()), read, run, extract, install };
}
