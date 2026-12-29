import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { localDiagnostics } from "../apps/web/lib/diagnostics";
import { serveLocalTestnet } from "./local-testnet";

const base = resolve(import.meta.dir, "..");
const required = readFileSync(resolve(base, ".bun-version"), "utf8").trim();
if (Bun.version !== required) throw Error("Steed uses Bun " + required);
const command = Bun.argv[2] ?? "demo";
const bun = process.execPath;
const live = command === "testnet" || command === "testnet-web";
const flags = Bun.argv.slice(3);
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
const shutdown = new AbortController();
async function launch(argv: string[], cwd = base, variables = env) {
  if (shutdown.signal.aborted) return;
  const child = Bun.spawn(argv, {
    cwd,
    env: variables,
    stdout: "inherit",
    stderr: "inherit",
    stdin: "ignore",
  });
  processes.add(child);
  const result = await child.exited;
  processes.delete(child);
  if (result !== 0 && !shutdown.signal.aborted)
    throw Error(argv.slice(1, 4).join(" ") + " exited " + result);
}
function stop() {
  shutdown.abort();
  for (const child of processes) child.kill("SIGTERM");
}
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
const web = resolve(base, "apps/web");
const profile = live ? (await import("../apps/runtime/src/loopback")).localSettings(flags, env) : null;
const port = String(profile?.webPort ?? env.STEED_WEB_PORT ?? 4310);
const apiPort = String(profile?.apiPort ?? env.STEED_API_PORT ?? 4311);
if (!/^\d{1,5}$/.test(port) || !/^\d{1,5}$/.test(apiPort) || port === apiPort)
  throw Error("Invalid loopback ports");
const apiOrigin = "http://127.0.0.1:" + apiPort;
const webEnv: NodeJS.ProcessEnv = {
  NODE_ENV: command === "dev" ? "development" : "production",
  NEXT_TELEMETRY_DISABLED: "1",
  STEED_API_ORIGIN: apiOrigin,
};
for (const name of [
  "PATH",
  "HOME",
  "TMPDIR",
  "SHELL",
  "LANG",
  "LC_ALL",
  "TERM",
  "NO_COLOR",
  "CI",
  "BUN_INSTALL",
  "BUN_INSTALL_CACHE_DIR",
])
  if (env[name]) webEnv[name] = env[name];
// Only this local launcher can opt the build into browser measurements.
if (localDiagnostics(env)) webEnv.STEED_LOCAL_DIAGNOSTICS = "1";
webEnv.NEXT_PUBLIC_STEED_LOCAL_DIAGNOSTICS = webEnv.STEED_LOCAL_DIAGNOSTICS ?? "0";
// A fake build is asked for by name. next.config.ts never honours it for a hosted or archive build.
if (env.STEED_SHIP_FAKE === "1") webEnv.STEED_SHIP_FAKE = "1";
const next = [bun, "--no-env-file", "--bun", "next"];
const build = () => launch([...next, "build"], web, webEnv);
try {
  if (command !== "start") {
    await launch([bun, "run", "doctor"]);
    if (command !== "build" && !live) {
      // A clean CI demo can consume the host and Wasm built in the same run.
      // Keep the ABI check and the normal production build in both paths.
      const prebuilt = command === "demo" && flags.includes("--prebuilt-host");
      if (!prebuilt) await launch(["stellar", "contract", "build", "--locked"]);
      await launch([bun, "scripts/bindings.ts", "--check"]);
      if (!prebuilt) await launch(["cargo", "build", "--locked", "-p", "steed-host"]);
    }
    if (command !== "check") {
      await launch([bun, "run", "proofs:build"]);
      await launch([bun, "scripts/stage.ts"]);
    }
  }
  if (command === "check") await launch([bun, "scripts/rehearse.ts"]);
  else if (command === "build") await build();
  else {
    if (profile) {
      const { deployment } = await import("@steed/schema");
      const { defaultDirectory, deploymentPin } = await import("@steed/provision");
      const dir = env.STEED_TESTNET_DIR ?? defaultDirectory();
      const value = deployment.parse(await Bun.file(resolve(dir, "deployment.json")).json());
      const pin = (await Bun.file(resolve(dir, "deployment.sha256")).text()).trim();
      if (
        value.network !== "testnet" ||
        deploymentPin(value) !== pin ||
        (env.STEED_TESTNET_PIN && pin !== env.STEED_TESTNET_PIN)
      )
        throw Error("Check the trusted Testnet deployment pin");
      webEnv.STEED_PUBLIC_DEPLOYMENT = JSON.stringify(value);
      webEnv.STEED_TESTNET_PIN = pin;
      env.STEED_TESTNET_PIN = pin;
    } else {
      const { localRelease, directorySecret } = await import("../packages/engine/src/releases");
      webEnv.STEED_PUBLIC_DEPLOYMENT = JSON.stringify(localRelease(directorySecret()).deployment);
    }
    if (command === "demo" || live) await build();
    if (shutdown.signal.aborted) process.exit(0);
    if (command !== "dev") {
      const { rewrites } = await Bun.file(resolve(web, ".next/routes-manifest.json")).json();
      if (
        rewrites?.afterFiles?.length !== 1 ||
        rewrites.afterFiles[0].destination !== apiOrigin + "/api/v1/:path*"
      )
        throw Error(
          "This Next.js build targets another API port. Rebuild using the desired demo command.",
        );
    }
    const ready = () => console.log(`Open http://localhost:${port} after Next.js is ready.`);
    const args = [command === "dev" ? "dev" : "start", "-p", port, "-H", "127.0.0.1"];
    if (profile && command === "testnet") {
      // Manage the listening process directly so cancellation also works during startup.
      const cmd = [bun, "--no-env-file", Bun.resolveSync("next/dist/bin/next", web), ...args];
      await serveLocalTestnet({
        api: { cmd: [bun, "apps/runtime/src/loopback.ts", ...flags], cwd: base, env },
        web: { cmd, cwd: web, env: webEnv },
        profile,
        ready,
        signal: shutdown.signal,
      });
    } else {
      ready();
      const services = [launch([...next, ...args], web, webEnv)];
      if (command !== "testnet-web") services.push(launch([bun, "apps/runtime/src/start.ts"]));
      await Promise.race(services);
    }
  }
} finally {
  stop();
  await Promise.allSettled(Array.from(processes, (p) => p.exited));
}
