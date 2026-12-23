import { expect, test } from "bun:test";
import { SQL } from "bun";
import { testDatabase } from "../../db/test/database";
import { AccountStore, prepareAccountSchema } from "../src";

test("account startup waits for all tables and can retry a rolled-back schema check", async () => {
  const db = new SQL("sqlite://:memory:");
  try {
    // Fail at index creation, after two tables have already been created.
    await db`CREATE TABLE steed_auth_actions(placeholder TEXT)`;
    const first = prepareAccountSchema(db);
    expect(prepareAccountSchema(db)).toBe(first);
    await expect(first).rejects.toThrow();
    expect(await db`SELECT name FROM sqlite_master WHERE name='steed_auth_owners'`).toHaveLength(0);
    await db`ALTER TABLE steed_auth_actions RENAME TO original_stub`;
    const store = new AccountStore(db, "first");
    await expect(store.owners("account")).resolves.toEqual([]);
    await expect(prepareAccountSchema(db)).resolves.toBeUndefined();
    expect(await db`SELECT name FROM sqlite_master WHERE name='steed_auth_pending'`).toHaveLength(1);
  } finally {
    await db.close();
  }
});

const { postgresUrl } = testDatabase();
if (postgresUrl) {
  test("Postgres replicas share a new account schema when several API instances start together", async () => {
    // One private schema in the disposable Unix-socket test cluster.
    const schema = "steed_cold_" + crypto.randomUUID().replaceAll("-", "");
    const pools = Array.from({ length: 4 }, () => new SQL(postgresUrl, { max: 1 }));
    try {
      const first = pools[0]!;
      expect(first.options.adapter).toBe("postgres");
      await first`CREATE SCHEMA ${first(schema)}`;
      await Promise.all(pools.map((db) => db`SET search_path TO ${db(schema)}`));
      await Promise.all(pools.map(prepareAccountSchema));
      for (const db of pools) {
        expect(await new AccountStore(db, "replica").owners("account")).toEqual([]);
        const [tables] =
          await db`SELECT count(*) AS n FROM information_schema.tables WHERE table_schema=${schema}`;
        expect(Number(tables.n)).toBe(4);
      }
    } finally {
      await Promise.all(pools.map((db) => db.close()));
    }
  });
}
