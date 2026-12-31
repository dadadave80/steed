import { type Connection, pgConnection, sqliteConnection } from "@steed/db/connection";
import { vault } from "@steed/db/private";
import { WAYBILL_PIN } from "@steed/sdk/waybill-types";
import type { Env, Hono } from "hono";
import { ledgerReader } from "./ledger.ts";
import { closedPrivate, privateRoutes } from "./private/routes.ts";
import { migratePrivate } from "./private/schema.ts";
import { closedRoutes, shipmentRoutes } from "./routes.ts";
import { migrateShipments } from "./schema.ts";
import type { ActorEnv, ShipmentOptions } from "./types.ts";

export { networkOf } from "./limits.ts";
export type { ActorEnv, ShipmentOptions } from "./types.ts";

/** Opens shipments beside v1 in the same database. If its tables cannot be made, v1 still starts and every shipment
 * route answers 503. Private orders have tables of their own. Without those, only their routes answer 503. */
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
  const read = ledgerReader({ source: options.rpc, contract, now });
  const older = shipmentRoutes(ctx, read);
  const locked = await migratePrivate(db).then(
    () => privateRoutes(ctx, read, older.sweep, options.madeAddresses),
    () => {
      console.error("Steed private orders are off: their tables could not be made.");
      return closedPrivate(older.sweep);
    },
  );
  older.shared.route("/private", locked.shared);
  return {
    mount<E extends Env & ActorEnv>(api: Hono<E>) {
      older.mount(api);
      api.route("/private", locked.app as unknown as Hono<E>);
    },
    shared: older.shared,
    /** Of both kinds. */
    sweep: locked.sweep,
    close: () => (db as Connection).close(),
  };
}
export type Shipments = Awaited<ReturnType<typeof openShipments>>;
