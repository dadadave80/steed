import type { Connection } from "@steed/db/connection";
import { digest } from "@steed/db/private";
import { sql } from "drizzle-orm";

// Shipments keep their own version list. v1 refuses to start when its own list holds a version it does not know,
// and it never looks at other tables, so an older release still starts beside these.
export const migrations = [
  {
    version: 1,
    statements: [
      `CREATE TABLE steed_ship_company (
        scope TEXT NOT NULL,
        address TEXT NOT NULL,
        profile_box TEXT NOT NULL,
        created_at BIGINT NOT NULL,
        updated_at BIGINT NOT NULL,
        PRIMARY KEY(scope, address)
      )`,
      `CREATE TABLE steed_ship_shipment (
        scope TEXT NOT NULL,
        id TEXT NOT NULL,
        shipper TEXT NOT NULL,
        shipment_id TEXT,
        read_digest TEXT,
        key_box TEXT,
        request_key TEXT NOT NULL,
        request_digest TEXT NOT NULL,
        order_box TEXT NOT NULL,
        revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
        sequence INTEGER NOT NULL DEFAULT 0,
        created_at BIGINT NOT NULL,
        updated_at BIGINT NOT NULL,
        expires_at BIGINT NOT NULL,
        PRIMARY KEY(scope, id),
        UNIQUE(scope, shipment_id),
        UNIQUE(scope, shipper, request_key),
        CHECK ((shipment_id IS NULL) = (key_box IS NULL) AND (shipment_id IS NULL) = (read_digest IS NULL))
      )`,
      `CREATE INDEX steed_ship_expiry ON steed_ship_shipment(scope, expires_at)`,
      `CREATE TABLE steed_ship_trip (
        scope TEXT NOT NULL,
        id TEXT NOT NULL,
        shipment_id TEXT NOT NULL,
        position INTEGER NOT NULL CHECK (position BETWEEN 1 AND 6),
        attempt INTEGER NOT NULL DEFAULT 0 CHECK (attempt BETWEEN 0 AND 4),
        live INTEGER NOT NULL DEFAULT 1 CHECK (live IN (0, 1)),
        carrier TEXT,
        giver TEXT,
        receiver TEXT,
        pickup_by BIGINT NOT NULL,
        deliver_by BIGINT NOT NULL,
        terms_box TEXT NOT NULL,
        slip_box TEXT,
        waybill_id TEXT,
        state TEXT CHECK (state IN ('open','moving','delivered','cold','warm','refunded')),
        picked_at BIGINT,
        delivered_at BIGINT,
        closed_at BIGINT,
        root TEXT,
        hashes TEXT,
        seen_ledger BIGINT,
        seen_at BIGINT,
        PRIMARY KEY(scope, id),
        UNIQUE(scope, shipment_id, position, attempt),
        CHECK (state IS NULL OR waybill_id IS NOT NULL),
        FOREIGN KEY(scope, shipment_id) REFERENCES steed_ship_shipment(scope, id) ON DELETE CASCADE
      )`,
      `CREATE UNIQUE INDEX steed_ship_live ON steed_ship_trip(scope, shipment_id, position) WHERE live = 1`,
      `CREATE INDEX steed_ship_waybill ON steed_ship_trip(scope, waybill_id)`,
      `CREATE INDEX steed_ship_carrier ON steed_ship_trip(scope, carrier)`,
      `CREATE INDEX steed_ship_giver ON steed_ship_trip(scope, giver)`,
      `CREATE INDEX steed_ship_receiver ON steed_ship_trip(scope, receiver)`,
      `CREATE TABLE steed_ship_invite (
        scope TEXT NOT NULL,
        shipment_id TEXT NOT NULL,
        slot TEXT NOT NULL,
        token_digest TEXT NOT NULL,
        label_box TEXT NOT NULL,
        created_at BIGINT NOT NULL,
        expires_at BIGINT NOT NULL,
        accepted_by TEXT,
        accepted_at BIGINT,
        PRIMARY KEY(scope, shipment_id, slot),
        UNIQUE(scope, token_digest),
        FOREIGN KEY(scope, shipment_id) REFERENCES steed_ship_shipment(scope, id) ON DELETE CASCADE
      )`,
      `CREATE TABLE steed_ship_report (
        scope TEXT NOT NULL,
        id TEXT NOT NULL,
        shipment_id TEXT NOT NULL,
        waybill_id TEXT NOT NULL,
        signer TEXT NOT NULL,
        report_box TEXT NOT NULL,
        created_at BIGINT NOT NULL,
        PRIMARY KEY(scope, id),
        FOREIGN KEY(scope, shipment_id) REFERENCES steed_ship_shipment(scope, id) ON DELETE CASCADE
      )`,
      `CREATE INDEX steed_ship_report_trip ON steed_ship_report(scope, shipment_id, waybill_id)`,
      `CREATE TABLE steed_ship_log (
        scope TEXT NOT NULL,
        shipment_id TEXT NOT NULL,
        sequence INTEGER NOT NULL,
        at BIGINT NOT NULL,
        actor TEXT NOT NULL,
        kind TEXT NOT NULL,
        position INTEGER,
        PRIMARY KEY(scope, shipment_id, sequence),
        FOREIGN KEY(scope, shipment_id) REFERENCES steed_ship_shipment(scope, id) ON DELETE CASCADE
      )`,
      `CREATE TABLE steed_ship_limit (
        scope TEXT NOT NULL,
        bucket TEXT NOT NULL,
        day BIGINT NOT NULL,
        spent INTEGER NOT NULL,
        PRIMARY KEY(scope, bucket, day)
      )`,
    ],
  },
];

/** v1 locks 2038851612 and 2038851613 for its own tables. */
export async function migrateShipments(connection: Connection) {
  await connection.write(async (q) => {
    if (connection.dialect === "postgres") await q(sql`SELECT pg_advisory_xact_lock(2038851614)`);
    await q(
      sql`CREATE TABLE IF NOT EXISTS steed_ship_migration (version INTEGER PRIMARY KEY, checksum TEXT NOT NULL)`,
    );
    const versions = await q<{ version: number; checksum: string }>(
      sql`SELECT version, checksum FROM steed_ship_migration ORDER BY version`,
    );
    if (versions.length > migrations.length) throw new Error("Database needs newer Steed shipments");
    for (const [index, migration] of migrations.entries()) {
      const checksum = digest(JSON.stringify(migration.statements));
      const previous = versions[index];
      if (previous) {
        if (previous.version !== migration.version || previous.checksum !== checksum)
          throw new Error("Shipment migration mismatch");
        continue;
      }
      for (const statement of migration.statements) await q(sql.raw(statement));
      await q(
        sql`INSERT INTO steed_ship_migration(version, checksum) VALUES (${migration.version}, ${checksum})`,
      );
    }
  });
}
