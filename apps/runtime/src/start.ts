import { openStore } from "@steed/db";
import { localLedger } from "@steed/engine/local";
import { createLocalPlanner } from "@steed/payment-agent";
import { applePlanner } from "./apple";
import { assemble, localPayments } from "./index";

if (Bun.version !== "1.5.0") throw Error("Run this release with Bun 1.5.0");
if (process.env.STEED_NETWORK && process.env.STEED_NETWORK !== "local")
  throw Error("Use the explicit Testnet entry point");
const port = Number(process.env.STEED_API_PORT ?? 4311);
const web = Number(process.env.STEED_WEB_PORT ?? 4310);
const ledger = localLedger();
const store = await openStore({
  epoch: ledger.deployment.epoch,
  ...(process.env.STEED_LOCAL_PG_URL
    ? {
        postgresUrl: process.env.STEED_LOCAL_PG_URL,
        encryptionKey: Buffer.from(process.env.STEED_LOCAL_DATABASE_KEY ?? "", "hex"),
      }
    : { sqlitePath: process.env.STEED_LOCAL_DB ?? ".steed/steed.sqlite" }),
});
const origins = ["http://localhost:" + web, "http://127.0.0.1:" + web];
if (process.env.STEED_APPLE_PLANNER === "1" && process.env.STEED_OLLAMA_MODEL)
  throw Error("Choose one planner");
const planner =
  process.env.STEED_APPLE_PLANNER === "1"
    ? applePlanner()
    : process.env.STEED_OLLAMA_MODEL
      ? createLocalPlanner({ origin: "http://127.0.0.1:11434", model: process.env.STEED_OLLAMA_MODEL })
      : undefined;
const { app, worker } = assemble({ store, ledger, payments: localPayments(planner), origins });
const stop = new AbortController();
const api = Bun.serve({ hostname: "127.0.0.1", port, fetch: app.fetch, idleTimeout: 75 });
console.info("Steed · local Soroban rehearsal · Bun", Bun.version, "· API", api.url.href);
for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => stop.abort());
await worker.poll(stop.signal, 400, () => console.warn("Worker unavailable, checking the queue again."));
await api.stop();
await store.close();
