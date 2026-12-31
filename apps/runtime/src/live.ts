import { createHmac } from "node:crypto";
import { createAuthRouter, createTestnetSponsor } from "@steed/auth-service";
import { ServiceError, type Store } from "@steed/db";
import { vault } from "@steed/db/private";
import { createPaidService } from "@steed/paid-service";
import { checkScope, runAgent } from "@steed/payment-agent";
import { RPC_URL, type TestnetRelease, testnetHealth } from "@steed/provision";
import { networkOf, type Shipments } from "@steed/shipments";
import { createTestnetLedger } from "@steed/testnet";
import { createDeliveryApp } from "@steed/worker";
import type { SQL } from "bun";
import { Hono } from "hono";
import type { RuntimeConfig } from "./config";
import { healthGuard, lastSent, selectPlanner, sendDelivery, serializedSponsor } from "./guard";
import { assemble } from "./index";
import { privateReports, reportTransport } from "./reports";

export function testnetRuntime(
  config: Omit<RuntimeConfig, "postgresUrl">,
  release: TestnetRelease,
  store: Store,
  accountSql?: SQL,
  onSimulation?: (method: string, fee: bigint | null) => void,
  shipments?: Pick<Shipments, "mount" | "shared">,
) {
  const { deployment, accounts, authorities, keys } = release;
  if (store.network !== "testnet" || store.epoch !== deployment.epoch)
    throw Error("Testnet profile and database do not match");
  if (!accountSql && (config.role === "api" || config.role === "combined"))
    throw Error("The API needs a durable account store");
  const ledger = createTestnetLedger({
    deployment,
    authorities,
    keys,
    sponsor: accounts.sponsor,
    worker: accounts.worker,
    relayer: accounts.relayPayer,
    rpcUrl: RPC_URL,
    maxFeeStroops: 1_000_000n,
    gateway: config.fundingGateway,
    onSimulation,
  });
  const health = healthGuard(async () => {
    await testnetHealth(release);
    await ledger.verifyDeployment();
  }, store.now);
  // On loopback both routes execute in the same process. Use an HTTPS resource identity for the
  // signed HTTP challenge, without sending a credential over a cleartext connection.
  const reportOrigin = config.origin.startsWith("http://localhost")
    ? "https://localhost"
    : config.origin;
  const paid = createPaidService({
    store,
    buyer: accounts.reportBuyer,
    seller: accounts.reportSeller.publicKey(),
    secret: createHmac("sha256", authorities.secret)
      .update("steed-report/" + deployment.epoch)
      .digest(),
    origin: reportOrigin,
    mppFeePayer: accounts.mppPayer,
    transport: config.role === "worker" ? reportTransport(reportOrigin, config.paidUrl) : undefined,
    beforeReport: config.role === "paid" ? health : undefined,
  });
  if (config.role === "paid") {
    const app = guardedServer(config, health, true).route(
      "/",
      privateReports(reportOrigin, paid.router),
    );
    return { app, health, worker: undefined, reconcileCharge: paid.reconcileCharge };
  }
  const planner = selectPlanner(store, config);
  // A disposable preview must neither bind a credential to its host nor prompt a wallet.
  // Without an auth router, assemble advertises both capabilities as disabled.
  const accountDb = config.preview === true ? undefined : accountSql;
  const submit =
    accountDb && config.writing
      ? createTestnetSponsor({
          feePayer: accounts.passkeyPayer,
          maxFeeStroops: 1_000_000,
          last: lastSent(store, accounts.passkeyPayer.publicKey()),
        })
      : undefined;
  // It asks Stellar for the network, the fee payer and a trial run of the very call. A new company needs nothing else,
  // so it does not wait for the old demos' contracts, whose storage ends long before.
  const sponsor = submit && serializedSponsor(store, accounts.passkeyPayer.publicKey(), submit);
  const keyed = vault(config.databaseKey, `accounts|${deployment.epoch}`);
  const auth = accountDb
    ? createAuthRouter({
        origin: config.origin,
        db: accountDb,
        epoch: deployment.epoch,
        sponsor,
        canCreate: async () => (await store.health()).available,
        network: (forwarded) => networkOf({ vault: keyed, now: store.now }, forwarded),
      })
    : undefined;
  const queue = config.workerUrl ? sendDelivery(config.workerUrl, store, config.deliveryKey) : undefined;
  const direct = config.role === "combined" && reportOrigin === config.origin;
  const { app, worker } = assemble({
    store,
    ledger,
    fundingRoute: config.fundingGateway,
    auth,
    mount: shipments?.mount,
    shared: shipments?.shared,
    unfinishedAccounts: accountDb
      ? async () => {
          const rows: { workspace_id: string }[] =
            await accountDb`SELECT workspace_id FROM steed_auth_actions WHERE state = 'pending'`;
          return rows.map((row) => row.workspace_id);
        }
      : undefined,
    origins: [config.origin],
    queue,
    enabled: config.writing,
    beforeExecute: health,
    payments: {
      rails: ["x402", "mpp"],
      deny: checkScope,
      buy: paid.buy,
      reportExpiry: paid.reportExpiry,
      run: (input) => runAgent({ ...input, planner }),
    },
    paid: direct ? paid.router : undefined,
  });
  const server = guardedServer(config, health, direct);
  if (config.role === "worker")
    server.route("/", createDeliveryApp({ store, worker, secret: config.deliveryKey }));
  else server.route("/", app);
  return { app: server, health, worker, reconcileCharge: paid.reconcileCharge };
}

export function guardedServer(
  config: Pick<RuntimeConfig, "role" | "writing">,
  health: () => Promise<void>,
  allowsPaid: boolean,
) {
  const server = new Hono();
  server.onError((_err, c) =>
    c.json({ error: new ServiceError("SERVICE_UNAVAILABLE").asFailure() }, 503),
  );
  server.use("*", async (c, next) => {
    c.header("Cache-Control", "private, no-store");
    const path = c.req.path;
    const paidRoute = path.startsWith("/api/v1/paid/");
    const localOnly = path === "/api/v1/guest-sessions/logout" || path === "/api/v1/runs/lookup";
    if (!config.writing && ((c.req.method === "POST" && !localOnly) || paidRoute))
      return c.json({ error: new ServiceError("SPONSOR_PAUSED").asFailure() }, 503);
    if (paidRoute && !allowsPaid)
      return c.json({ error: new ServiceError("NOT_FOUND").asFailure() }, 404);
    // Private roles check deployment after verifying the delivery or paid request.
    // Starting or resuming a session, replaying an intent and logging out are local.
    if (
      (config.role === "api" || config.role === "combined") &&
      (paidRoute || path === "/api/v1/health" || path === "/api/v1/network")
    )
      await health();
    await next();
  });
  return server;
}
