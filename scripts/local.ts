import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";

const base = resolve(import.meta.dir, "..");
const required = readFileSync(resolve(base, ".bun-version"), "utf8").trim();
if (Bun.version !== required) throw Error("Steed uses Bun " + required);
const command = Bun.argv[2] ?? "demo";
const bun = process.execPath;
const env: NodeJS.ProcessEnv = {
  ...process.env,
  NEXT_TELEMETRY_DISABLED: "1",
  CARGO_BUILD_JOBS: process.env.CARGO_BUILD_JOBS ?? "4",
};
const chain = readFileSync(resolve(base, "rust-toolchain.toml"), "utf8").match(
  /channel = "([^"]+)"/,
)?.[1];
const rustArch = process.arch === "arm64" ? "aarch64" : "x86_64";
const host = process.platform === "darwin" ? "apple-darwin" : "unknown-linux-gnu";
const rustDir = resolve(
  process.env.RUSTUP_HOME ?? resolve(homedir(), ".rustup"),
  "toolchains",
  chain + "-" + rustArch + "-" + host,
);
if (existsSync(resolve(rustDir, "bin/cargo"))) {
  env.RUSTUP_TOOLCHAIN = chain;
  env.PATH = resolve(rustDir, "bin") + ":" + env.PATH;
  if (process.platform === "darwin")
    env.DYLD_FALLBACK_LIBRARY_PATH =
      resolve(rustDir, "lib") +
      (env.DYLD_FALLBACK_LIBRARY_PATH ? ":" + env.DYLD_FALLBACK_LIBRARY_PATH : "");
}
const processes = new Set<Bun.Subprocess>();
async function launch(argv: string[], cwd = base) {
  const child = Bun.spawn(argv, { cwd, env, stdout: "inherit", stderr: "inherit", stdin: "ignore" });
  processes.add(child);
  const result = await child.exited;
  processes.delete(child);
  if (result !== 0 && !stopping) throw Error(argv.slice(1, 4).join(" ") + " exited " + result);
}
let stopping = false;
function stop() {
  stopping = true;
  for (const child of processes) child.kill("SIGTERM");
}
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
const web = resolve(base, "apps/web");
const port = env.STEED_WEB_PORT ?? "4310";
const next = (...args: string[]) => launch([bun, "--bun", "next", ...args], web);
try {
  if (command !== "start") {
    await launch([bun, "run", "doctor"]);
    if (command !== "build") {
      await launch(["stellar", "contract", "build", "--locked"]);
      await launch([bun, "scripts/bindings.ts", "--check"]);
      await launch(["cargo", "build", "--locked", "-p", "steed-host"]);
    }
    if (command !== "check") {
      await launch([bun, "run", "proofs:build"]);
      await launch([bun, "scripts/stage.ts"]);
    }
  }
  if (command === "check") await launch([bun, "scripts/rehearse.ts"]);
  else if (command === "build") await next("build");
  else {
    // Pin only the public local deployment in the UI, independently of the receipt API.
    const { localRelease, directorySecret } = await import("../packages/engine/src/releases");
    env.STEED_PUBLIC_DEPLOYMENT = JSON.stringify(localRelease(directorySecret()).deployment);
    if (command === "demo") await next("build");
    if (stopping) process.exit(0);
    console.log("Open http://localhost:" + port + " after Next.js is ready.");
    await Promise.race([
      launch([bun, "apps/runtime/src/start.ts"]),
      next(command === "dev" ? "dev" : "start", "-p", port, "-H", "127.0.0.1"),
    ]);
  }
} finally {
  stop();
  await Promise.allSettled(Array.from(processes, (p) => p.exited));
}
