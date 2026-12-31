import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sqliteConnection } from "@steed/db/connection";
import { sql } from "drizzle-orm";
import { migratePrivate } from "../src/private/schema.ts";

test("the private tables are made once, hold together and go with their order", async () => {
  const folder = mkdtempSync(join(tmpdir(), "steed-private-"));
  const db = sqliteConnection(join(folder, "steed.sqlite"));
  try {
    await migratePrivate(db);
    await migratePrivate(db);
    const run = (statement: ReturnType<typeof sql>) => db.write((q) => q(statement));
    const count = async (table: string) =>
      Number(
        (await db.read((q) => q<{ n: number }>(sql`SELECT COUNT(*) AS n FROM ${sql.raw(table)}`)))[0]?.n,
      );
    expect(await count("steed_private_migration")).toBe(1);
    await run(sql`INSERT INTO steed_private_order(scope, ref, shipper, read_digest, created_at, updated_at, expires_at)
      VALUES ('s', 'p1', 'G1', 'd1', 1, 1, 9)`);
    await run(sql`INSERT INTO steed_private_seat(scope, ref, slot, round, token_digest, page_box, page_revision,
      expires_at, created_at) VALUES ('s', 'p1', 'stop:0', 1, 't1', 'A', 1, 9, 1)`);
    await run(sql`INSERT INTO steed_private_trip(scope, ref, position, attempt, waybill_id, carrier, giver, receiver,
      registered_at) VALUES ('s', 'p1', 1, 0, 'w1', 'G2', 'G3', 'G4', 1)`);
    await run(sql`INSERT INTO steed_private_report(scope, ref, id, position, attempt, waybill_id, signer, company, box,
      created_at) VALUES ('s', 'p1', 'r1', 1, 0, 'w1', 'G4', 'G5', 'B', 1)`);
    for (const wrong of [
      sql`UPDATE steed_private_seat SET company = 'G5' WHERE ref = 'p1'`,
      sql`UPDATE steed_private_seat SET signs = 'G5' WHERE ref = 'p1'`,
      sql`UPDATE steed_private_trip SET state = 'open' WHERE ref = 'p1'`,
      sql`UPDATE steed_private_order SET full_box = 'A' WHERE ref = 'p1'`,
      sql`UPDATE steed_private_order SET result_digest = 'A' WHERE ref = 'p1'`,
    ])
      await expect(run(wrong)).rejects.toThrow();
    await run(sql`UPDATE steed_private_seat SET company = 'G5', accepted_at = 2, reply_box = 'R', signs = 'G6',
      kept_box = 'K' WHERE ref = 'p1'`);
    await run(sql`DELETE FROM steed_private_order WHERE ref = 'p1'`);
    for (const table of ["seat", "trip", "report"])
      expect(await count(`steed_private_${table}`)).toBe(0);
  } finally {
    await db.close();
    rmSync(folder, { recursive: true, force: true });
  }
});
