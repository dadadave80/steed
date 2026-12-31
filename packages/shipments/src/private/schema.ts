import type { Connection } from "@steed/db/connection";
import { digest } from "@steed/db/private";
import { sql } from "drizzle-orm";

// Private orders have their own tables and their own version list. An older release never looks at either, so it still
// starts beside them. Nothing in here is a word that a person typed. Every column that ends in _box is locked text that
// only a browser can open.
export const migrations = [
  {
    version: 1,
    statements: [
      `CREATE TABLE steed_private_order (
        scope TEXT NOT NULL,
        ref TEXT NOT NULL,
        shipper TEXT NOT NULL,
        read_digest TEXT NOT NULL,
        full_box TEXT,
        full_revision INTEGER NOT NULL DEFAULT 0 CHECK (full_revision >= 0),
        result_digest TEXT,
        result_box TEXT,
        result_trips INTEGER CHECK (result_trips BETWEEN 1 AND 6),
        revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
        created_at BIGINT NOT NULL,
        updated_at BIGINT NOT NULL,
        expires_at BIGINT NOT NULL,
        PRIMARY KEY(scope, ref),
        UNIQUE(scope, read_digest),
        UNIQUE(scope, result_digest),
        CHECK ((full_box IS NULL) = (full_revision = 0)),
        CHECK ((result_digest IS NULL) = (result_box IS NULL) AND (result_digest IS NULL) = (result_trips IS NULL))
      )`,
      `CREATE INDEX steed_private_shipper ON steed_private_order(scope, shipper, created_at)`,
      `CREATE INDEX steed_private_expiry ON steed_private_order(scope, expires_at)`,
      `CREATE TABLE steed_private_seat (
        scope TEXT NOT NULL,
        ref TEXT NOT NULL,
        slot TEXT NOT NULL,
        round INTEGER NOT NULL CHECK (round BETWEEN 1 AND 60),
        token_digest TEXT NOT NULL,
        page_box TEXT NOT NULL,
        page_revision INTEGER NOT NULL CHECK (page_revision >= 1),
        expires_at BIGINT NOT NULL,
        company TEXT,
        signs TEXT,
        reply_box TEXT,
        kept_box TEXT,
        accepted_at BIGINT,
        removed_at BIGINT,
        created_at BIGINT NOT NULL,
        PRIMARY KEY(scope, ref, slot, round),
        UNIQUE(scope, token_digest),
        CHECK ((company IS NULL) = (accepted_at IS NULL) AND (company IS NULL) = (reply_box IS NULL)),
        CHECK (company IS NOT NULL OR (signs IS NULL AND kept_box IS NULL)),
        CHECK ((signs IS NULL) = (kept_box IS NULL)),
        FOREIGN KEY(scope, ref) REFERENCES steed_private_order(scope, ref) ON DELETE CASCADE
      )`,
      `CREATE INDEX steed_private_company ON steed_private_seat(scope, company)`,
      `CREATE TABLE steed_private_trip (
        scope TEXT NOT NULL,
        ref TEXT NOT NULL,
        position INTEGER NOT NULL CHECK (position BETWEEN 1 AND 6),
        attempt INTEGER NOT NULL CHECK (attempt BETWEEN 0 AND 4),
        waybill_id TEXT NOT NULL,
        carrier TEXT NOT NULL,
        giver TEXT NOT NULL,
        receiver TEXT NOT NULL,
        registered_at BIGINT NOT NULL,
        state TEXT CHECK (state IN ('open','moving','delivered','cold','warm','refunded')),
        terms TEXT,
        logger TEXT,
        picked_at BIGINT,
        delivered_at BIGINT,
        closed_at BIGINT,
        root TEXT,
        seen_ledger BIGINT,
        seen_at BIGINT,
        PRIMARY KEY(scope, ref, position, attempt),
        UNIQUE(scope, ref, waybill_id),
        CHECK ((state IS NULL) = (terms IS NULL) AND (state IS NULL) = (logger IS NULL)),
        FOREIGN KEY(scope, ref) REFERENCES steed_private_order(scope, ref) ON DELETE CASCADE
      )`,
      `CREATE TABLE steed_private_report (
        scope TEXT NOT NULL,
        ref TEXT NOT NULL,
        id TEXT NOT NULL,
        position INTEGER NOT NULL,
        attempt INTEGER NOT NULL,
        waybill_id TEXT NOT NULL,
        signer TEXT NOT NULL,
        company TEXT NOT NULL,
        box TEXT NOT NULL,
        created_at BIGINT NOT NULL,
        PRIMARY KEY(scope, ref, id),
        FOREIGN KEY(scope, ref) REFERENCES steed_private_order(scope, ref) ON DELETE CASCADE
      )`,
    ],
  },
];

/** v1 locks 2038851612 and 2038851613 for its own tables, and the older shipments 2038851614 and 2038851615. */
export async function migratePrivate(connection: Connection) {
  await connection.write(async (q) => {
    if (connection.dialect === "postgres") await q(sql`SELECT pg_advisory_xact_lock(2038851616)`);
    await q(
      sql`CREATE TABLE IF NOT EXISTS steed_private_migration (version INTEGER PRIMARY KEY, checksum TEXT NOT NULL)`,
    );
    const versions = await q<{ version: number; checksum: string }>(
      sql`SELECT version, checksum FROM steed_private_migration ORDER BY version`,
    );
    if (versions.length > migrations.length) throw new Error("Database needs newer private orders");
    for (const [index, migration] of migrations.entries()) {
      const checksum = digest(JSON.stringify(migration.statements));
      const previous = versions[index];
      if (previous) {
        if (previous.version !== migration.version || previous.checksum !== checksum)
          throw new Error("Private order migration mismatch");
        continue;
      }
      for (const statement of migration.statements) await q(sql.raw(statement));
      await q(
        sql`INSERT INTO steed_private_migration(version, checksum) VALUES (${migration.version}, ${checksum})`,
      );
    }
  });
}
