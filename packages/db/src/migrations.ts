import { sql } from "drizzle-orm";
import type { Connection } from "./connection.ts";
import { digest } from "./private.ts";

// The same parameterized Drizzle queries run on PostgreSQL and the local SQLite demo.
// Idempotency keys, queues and signer leases all belong to one deployment epoch.
const migrations = [
  {
    version: 1,
    statements: [
      `CREATE TABLE steed_epoch (
        epoch TEXT PRIMARY KEY,
        network TEXT NOT NULL CHECK (network IN ('testnet', 'local')),
        key_check TEXT NOT NULL,
        paused INTEGER NOT NULL DEFAULT 0 CHECK (paused IN (0, 1))
      )`,
      `CREATE TABLE steed_workspace (
        epoch TEXT NOT NULL REFERENCES steed_epoch(epoch),
        id TEXT NOT NULL,
        principal TEXT,
        created_at BIGINT NOT NULL,
        PRIMARY KEY(epoch, id),
        UNIQUE(epoch, principal)
      )`,
      `CREATE TABLE steed_session (
        epoch TEXT NOT NULL,
        id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        created_at BIGINT NOT NULL,
        expires_at BIGINT NOT NULL,
        PRIMARY KEY(epoch, id),
        FOREIGN KEY(epoch, workspace_id) REFERENCES steed_workspace(epoch, id)
      )`,
      `CREATE INDEX steed_session_workspace ON steed_session(epoch, workspace_id)`,
      `CREATE INDEX steed_workspace_recent ON steed_workspace(epoch, created_at)`,
      `CREATE TABLE steed_run (
        epoch TEXT NOT NULL,
        id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('mission','payments')),
        revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
        sequence INTEGER NOT NULL DEFAULT 0,
        state_box TEXT,
        close_at BIGINT,
        created_at BIGINT NOT NULL,
        updated_at BIGINT NOT NULL,
        terminal INTEGER NOT NULL DEFAULT 0 CHECK (terminal IN (0,1)),
        purged_at BIGINT,
        PRIMARY KEY(epoch, id),
        FOREIGN KEY(epoch, workspace_id) REFERENCES steed_workspace(epoch, id)
      )`,
      `CREATE INDEX steed_run_owner ON steed_run(epoch, workspace_id, updated_at)`,
      `CREATE INDEX steed_run_active ON steed_run(epoch, terminal, close_at)`,
      `CREATE INDEX steed_run_recent ON steed_run(epoch, created_at)`,
      `CREATE TABLE steed_operation (
        epoch TEXT NOT NULL,
        id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        principal TEXT,
        kind TEXT NOT NULL,
        command_key TEXT NOT NULL,
        request_digest TEXT NOT NULL,
        input_box TEXT,
        revision INTEGER NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('queued','running','pending','succeeded','failed')),
        error_code TEXT,
        created_at BIGINT NOT NULL,
        updated_at BIGINT NOT NULL,
        PRIMARY KEY(epoch, id),
        UNIQUE(epoch, workspace_id, command_key),
        FOREIGN KEY(epoch, workspace_id) REFERENCES steed_workspace(epoch, id),
        FOREIGN KEY(epoch, run_id) REFERENCES steed_run(epoch, id)
      )`,
      `CREATE INDEX steed_operation_recent ON steed_operation(epoch, workspace_id, created_at)`,
      `CREATE UNIQUE INDEX steed_single_inflight ON steed_operation(epoch, run_id)
        WHERE status IN ('queued','running','pending')`,
      `CREATE TABLE steed_outbox (
        epoch TEXT NOT NULL,
        operation_id TEXT NOT NULL,
        due_at BIGINT NOT NULL,
        lease_token TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(epoch, operation_id),
        FOREIGN KEY(epoch, operation_id) REFERENCES steed_operation(epoch, id)
      )`,
      `CREATE INDEX steed_outbox_due ON steed_outbox(epoch, due_at)`,
      `CREATE TABLE steed_event (
        epoch TEXT NOT NULL,
        run_id TEXT NOT NULL,
        sequence INTEGER NOT NULL,
        id TEXT NOT NULL,
        operation_id TEXT NOT NULL,
        occurred_at BIGINT NOT NULL,
        payload_box TEXT NOT NULL,
        PRIMARY KEY(epoch, run_id, sequence),
        UNIQUE(epoch, id),
        FOREIGN KEY(epoch, operation_id) REFERENCES steed_operation(epoch, id),
        FOREIGN KEY(epoch, run_id) REFERENCES steed_run(epoch, id)
      )`,
      `CREATE TABLE steed_receipt (
        epoch TEXT NOT NULL,
        public_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        bundle TEXT NOT NULL,
        bundle_digest TEXT NOT NULL,
        created_at BIGINT NOT NULL,
        PRIMARY KEY(epoch, public_id),
        UNIQUE(epoch, run_id, revision),
        FOREIGN KEY(epoch, run_id) REFERENCES steed_run(epoch, id)
      )`,
      `CREATE TABLE steed_effect (
        epoch TEXT NOT NULL,
        run_id TEXT NOT NULL,
        name TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        source TEXT NOT NULL,
        operation_id TEXT NOT NULL,
        phase TEXT NOT NULL CHECK (phase IN ('reserved','prepared','broadcast','confirmed','rejected')),
        reference TEXT,
        attempt_box TEXT,
        result_box TEXT,
        updated_at BIGINT NOT NULL,
        PRIMARY KEY(epoch, run_id, name),
        UNIQUE(epoch, reference),
        FOREIGN KEY(epoch, operation_id) REFERENCES steed_operation(epoch, id),
        FOREIGN KEY(epoch, run_id) REFERENCES steed_run(epoch, id)
      )`,
      `CREATE UNIQUE INDEX steed_signer_lane ON steed_effect(epoch, source)
        WHERE phase IN ('reserved','prepared','broadcast')`,
      `CREATE INDEX steed_effect_operation ON steed_effect(epoch, operation_id)`,
      `CREATE TABLE steed_cursor (
        epoch TEXT NOT NULL REFERENCES steed_epoch(epoch),
        stream TEXT NOT NULL,
        position TEXT NOT NULL,
        PRIMARY KEY(epoch, stream)
      )`,
      `CREATE TABLE steed_chain_event (
        epoch TEXT NOT NULL REFERENCES steed_epoch(epoch),
        identity TEXT NOT NULL,
        stream TEXT NOT NULL,
        record_box TEXT NOT NULL,
        PRIMARY KEY(epoch, stream, identity)
      )`,
    ],
  },
  {
    version: 2,
    statements: [
      "ALTER TABLE steed_run ADD COLUMN approval_nonce TEXT",
      "CREATE UNIQUE INDEX steed_funding_nonce ON steed_run(epoch, approval_nonce)",
    ],
  },
  {
    version: 3,
    statements: [
      "ALTER TABLE steed_run ADD COLUMN finish_at BIGINT",
      "CREATE INDEX steed_run_finish ON steed_run(epoch, terminal, finish_at)",
    ],
  },
  {
    version: 4,
    statements: [
      `CREATE TABLE IF NOT EXISTS steed_cas (
        epoch TEXT NOT NULL REFERENCES steed_epoch(epoch),
        identity TEXT NOT NULL,
        value_box TEXT NOT NULL,
        updated_at BIGINT NOT NULL,
        PRIMARY KEY(epoch,identity)
      )`,
    ],
  },
  {
    version: 5,
    statements: [
      // An unresolved report stays in broadcast with its signed material and unique reference.
      // Only this narrow subtype may stop occupying the shared buyer lane.
      `ALTER TABLE steed_effect ADD COLUMN report_quarantine_box TEXT
        CHECK (report_quarantine_box IS NULL OR
          (name = 'report.v1' AND phase = 'broadcast' AND attempt_box IS NOT NULL
            AND reference IS NOT NULL AND reference LIKE 'report:%' AND result_box IS NULL))`,
      "DROP INDEX steed_signer_lane",
      `CREATE UNIQUE INDEX steed_signer_lane ON steed_effect(epoch, source)
        WHERE phase IN ('reserved','prepared','broadcast') AND report_quarantine_box IS NULL`,
    ],
  },
  {
    version: 6,
    statements: [
      // Independent of the serving index. No cascade can erase a replay source.
      `CREATE TABLE steed_receipt_log (
        epoch TEXT NOT NULL REFERENCES steed_epoch(epoch),
        public_id TEXT NOT NULL,
        run_key TEXT NOT NULL,
        revision INTEGER NOT NULL CHECK (revision > 0),
        row_digest TEXT NOT NULL,
        record_box TEXT NOT NULL,
        PRIMARY KEY(epoch, public_id),
        UNIQUE(epoch, run_key, revision)
      )`,
    ],
  },
  {
    version: 7,
    statements: ["ALTER TABLE steed_epoch ADD COLUMN sponsorship TEXT"],
  },
];

export async function migrate(connection: Connection) {
  await connection.write(async (q) => {
    if (connection.dialect === "postgres") {
      await q(sql`SELECT pg_advisory_xact_lock(2038851612)`);
    }
    await q(sql`CREATE TABLE IF NOT EXISTS steed_migration (
      version INTEGER PRIMARY KEY,
      checksum TEXT NOT NULL
    )`);
    const versions = await q<{ version: number; checksum: string }>(
      sql`SELECT version, checksum FROM steed_migration ORDER BY version`,
    );
    if (versions.length > migrations.length) throw new Error("Database needs newer Steed services");
    for (const [index, migration] of migrations.entries()) {
      const checksum = digest(JSON.stringify(migration.statements));
      const previous = versions[index];
      if (previous) {
        if (previous.version !== migration.version || previous.checksum !== checksum) {
          throw new Error("Database migration mismatch");
        }
        continue;
      }
      for (const statement of migration.statements) await q(sql.raw(statement));
      await q(
        sql`INSERT INTO steed_migration(version, checksum) VALUES (${migration.version}, ${checksum})`,
      );
    }
  });
}
