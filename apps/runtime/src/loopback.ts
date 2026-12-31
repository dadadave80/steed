import { join } from "node:path";
import { prepareAccountSchema } from "@steed/auth-service";
import { openStore } from "@steed/db";
import { derive } from "@steed/engine";
import { defaultDirectory, loadTestnet, RPC_URL } from "@steed/provision";
import { openShipments } from "@steed/shipments";
import { SQL } from "bun";
import { fundingGateway, sponsorship } from "./config";
import { testnetRuntime } from "./live";

export function localSettings(args: string[], env: NodeJS.ProcessEnv) {
  const writing = args.includes("--confirm-testnet-writes");
  const verbose = args.includes("--metrics");
  if (
    args.length !== Number(writing) + Number(verbose) ||
    env.STEED_HOSTED ||
    env.STEED_TESTNET_CONFIG ||
    (env.STEED_APPLE_PLANNER === "1" && env.STEED_OLLAMA_MODEL) ||
    (env.STEED_NETWORK && env.STEED_NETWORK !== "testnet")
  )
    throw Error("Use local Testnet credentials only");
  function port(s: string) {
    if (!/^[1-9]\d{3,4}$/.test(s) || Number(s) < 1024 || Number(s) > 65535) throw Error("Invalid port");
    return Number(s);
  }
  const apiPort = port(env.STEED_API_PORT ?? "4321");
  const webPort = port(env.STEED_WEB_PORT ?? "4320");
  if (apiPort === webPort) throw Error("Choose two ports");
  return {
    writing,
    apiPort,
    webPort,
    origin: "http://localhost:" + webPort,
    verbose,
    sponsorship: sponsorship(env),
  };
}

async function main() {
  if (Bun.version !== "1.5.0") throw Error("Requires Bun 1.5.0");
  process.umask(0o077);
  const {
    writing,
    apiPort: port,
    origin,
    verbose,
    sponsorship,
  } = localSettings(Bun.argv.slice(2), process.env);
  const directory = process.env.STEED_TESTNET_DIR ?? defaultDirectory();
  const release = loadTestnet({ directory, pin: process.env.STEED_TESTNET_PIN });
  const { epoch } = release.deployment;
  const key = (purpose: string) =>
    Buffer.from(derive(release.authorities.secret, "loopback", purpose, epoch), "hex");
  const databaseKey = key("database");
  const sqlitePath = join(directory, "operations.sqlite");
  const store = await openStore({
    sqlitePath,
    encryptionKey: databaseKey,
    network: "testnet",
    epoch,
    sponsorship,
    limits: {
      activeGlobal: 12,
      globalStartsPerHour: 36,
      activePerWorkspace: 4,
      startsPerHour: 10,
      sessionsPerMinute: 120,
      commandsPerMinute: 45,
    },
  });
  const shipments = await openShipments({ sqlitePath, encryptionKey: databaseKey, epoch, rpc: RPC_URL });
  const db = new SQL("sqlite://" + join(directory, "accounts.sqlite"));
  try {
    await prepareAccountSchema(db);
    const { app, worker, health } = testnetRuntime(
      {
        role: "combined",
        hosted: false,
        writing,
        port,
        origin,
        sponsorship,
        fundingGateway: fundingGateway(process.env.STEED_FUNDING_GATEWAY),
        localModel: process.env.STEED_OLLAMA_MODEL,
        apple: process.env.STEED_APPLE_PLANNER === "1",
        databaseKey,
        deliveryKey: key("delivery"),
      },
      release,
      store,
      db,
      verbose
        ? (method, fee) =>
            console.info("Testnet simulation", method, fee?.toString() ?? "unavailable", "stroops")
        : undefined,
      shipments,
    );
    if (!worker) throw Error("Loopback requires a combined worker");
    const stop = new AbortController();
    for (const event of ["SIGINT", "SIGTERM"] as const) process.once(event, () => stop.abort());
    if (process.send) process.once("disconnect", () => stop.abort());
    if (writing) await health();
    if (stop.signal.aborted) return;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port,
      reusePort: false,
      idleTimeout: 225,
      fetch: app.fetch,
      error: () => Response.json({ error: "SERVICE_UNAVAILABLE" }, { status: 503 }),
    });
    console.info(
      "Steed · Stellar Testnet ·",
      writing ? "synthetic payments enabled" : "read only",
      "· API",
      server.url.href,
    );
    // Only the local launcher opens this channel. Never expose startup metadata over HTTP.
    process.send?.({
      type: "steed-loopback-ready",
      pid: process.pid,
      port: server.port,
      origin,
      writing,
      pin: release.pin,
    });
    if (writing)
      await worker.poll(stop.signal, 650, () => console.warn("Checking the durable queue again."));
    else await worker.maintain(stop.signal, () => console.warn("Retrying private record cleanup"));
    await server.stop();
  } finally {
    await db.close();
    await shipments.close();
    await store.close();
  }
}
if (import.meta.main)
  try {
    await main();
  } catch (error) {
    const code =
      error &&
      typeof error === "object" &&
      "code" in error &&
      typeof error.code === "string" &&
      /^[A-Z_]{2,36}$/.test(error.code)
        ? error.code
        : "UNAVAILABLE";
    console.error("Steed Testnet loopback failed", code, "· check credentials, network and ports.");
    process.exitCode = 1;
  } finally {
    // Close any retained snarkjs verification threads after the server and databases drain.
    process.exit(process.exitCode ?? 0);
  }
