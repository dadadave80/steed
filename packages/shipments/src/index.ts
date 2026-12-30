import { type Connection, pgConnection, sqliteConnection } from "@steed/db/connection";
import { vault } from "@steed/db/private";
import { WAYBILL_PIN } from "@steed/sdk/waybill-types";
import { ledgerReader } from "./ledger.ts";
import { closedRoutes, shipmentRoutes } from "./routes.ts";
import { migrateShipments } from "./schema.ts";
import type { ShipmentOptions } from "./types.ts";

export { networkOf } from "./limits.ts";
export type { ActorEnv, ShipmentOptions } from "./types.ts";

/** Opens shipments beside v1 in the same database. If its tables cannot be made, v1 still starts and every shipment
 * route answers 503. */
export async function openShipments(options: ShipmentOptions) {
  const contract = options.contract ?? WAYBILL_PIN.contract;
  const scope = `${options.epoch}|${contract}`;
  let db: Connection | undefined;
  try {
    if (!options.postgresUrl === !options.sqlitePath) throw Error("Choose one database");
    // Its own small pool: v1 turns new guests away when its own pool is full.
    db = options.postgresUrl
      ? pgConnection(options.postgresUrl, 3)
      : sqliteConnection(options.sqlitePath as string);
    await migrateShipments(db);
  } catch {
    // The driver can put a connection string in its error, so none of it is logged.
    console.error("Steed shipments are off: their tables could not be made.");
    await db?.close().catch(() => {});
    return { ...closedRoutes(), close: async () => {} };
  }
  const now = options.clock ?? (() => Math.floor(Date.now() / 1000));
  const ctx = { db, scope, vault: vault(options.encryptionKey, scope), now };
  const routes = shipmentRoutes(ctx, ledgerReader({ source: options.rpc, contract, now }));
  return { ...routes, close: () => (db as Connection).close() };
}
export type Shipments = Awaited<ReturnType<typeof openShipments>>;
