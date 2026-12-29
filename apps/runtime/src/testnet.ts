import { prepareAccountSchema } from "@steed/auth-service";
import { openStore } from "@steed/db";
import { loadTestnet, RPC_URL } from "@steed/provision";
import { openShipments } from "@steed/shipments";
import { SQL } from "bun";
import { runtimeConfig } from "./config";
import { testnetRuntime } from "./live";

async function serve() {
  if (Bun.version !== "1.5.0") throw Error("Requires Bun 1.5.0");
  const config = runtimeConfig(process.env);
  const release = loadTestnet();
  const store = await openStore({
    encryptionKey: config.databaseKey,
    postgresUrl: config.postgresUrl,
    network: "testnet",
    epoch: release.deployment.epoch,
    sponsorship: config.sponsorship,
    limits: {
      activeGlobal: 12,
      globalStartsPerHour: 36,
      activePerWorkspace: 4,
      startsPerHour: 10,
      sessionsPerMinute: 120,
      commandsPerMinute: 45,
    },
  });
  const stop = new AbortController();
  const address = new URL(config.postgresUrl);
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(address.hostname);
  const accountSql =
    config.role === "worker" || config.role === "paid"
      ? undefined
      : new SQL(config.postgresUrl, {
          max: 3,
          connectionTimeout: 6,
          idleTimeout: 20,
          ...(loopback ? {} : { tls: { rejectUnauthorized: true } }),
        });
  const shipments = accountSql
    ? await openShipments({
        postgresUrl: config.postgresUrl,
        encryptionKey: config.databaseKey,
        epoch: release.deployment.epoch,
        rpc: RPC_URL,
      })
    : undefined;
  try {
    if (accountSql) await prepareAccountSchema(accountSql);
    const { app, worker } = testnetRuntime(config, release, store, accountSql, undefined, shipments);
    const server = Bun.serve({
      hostname: config.hosted ? "0.0.0.0" : "127.0.0.1",
      port: config.port,
      idleTimeout: 225,
      fetch: app.fetch,
      error: () => Response.json({ error: "SERVICE_UNAVAILABLE" }, { status: 503 }),
    });
    console.info(
      "Steed",
      config.role,
      "· Bun",
      Bun.version,
      "· Testnet",
      config.writing ? "enabled" : "read only",
      "· port",
      server.port,
    );
    const shutdown = () => stop.abort();
    for (const event of ["SIGINT", "SIGTERM"] as const) process.once(event, shutdown);
    if (worker && config.role !== "api") {
      if (config.writing)
        await worker.poll(stop.signal, config.hosted ? 3000 : 650, () =>
          console.warn("Retrying worker maintenance or delivery after a transient error"),
        );
      else await worker.maintain(stop.signal, () => console.warn("Retrying private record cleanup"));
    } else
      await new Promise<void>((resolve) =>
        stop.signal.addEventListener("abort", () => resolve(), { once: true }),
      );
    await server.stop();
  } finally {
    await shipments?.close();
    await accountSql?.close();
    await store.close();
  }
}
if (import.meta.main) {
  try {
    await serve();
  } catch (error) {
    // The SDK and SQL driver can include a connection string, transaction, or packet in errors.
    const reason =
      error instanceof Error && error.message.startsWith("Missing or invalid Steed setting ")
        ? error.message
        : "Check configuration, release and database access.";
    console.error("Steed Testnet did not start.", reason);
    process.exitCode = 1;
  } finally {
    // Close any retained snarkjs verification threads after the server and databases drain.
    process.exit(process.exitCode ?? 0);
  }
}
