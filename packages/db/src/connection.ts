import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { SQL as BunSQL } from "bun";
import { type SQL, sql } from "drizzle-orm";
import { drizzle as postgres } from "drizzle-orm/bun-sql";
import { drizzle as sqlite } from "drizzle-orm/bun-sqlite";

export type Query = <T extends Record<string, unknown> = Record<string, unknown>>(
  statement: SQL,
) => Promise<T[]>;

export interface Connection {
  dialect: "sqlite" | "postgres";
  saturated(): boolean;
  read<T>(work: (q: Query) => Promise<T>): Promise<T>;
  write<T>(work: (q: Query) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export function pgConnection(url: string): Connection {
  const parsed = new URL(url);
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new Error("Expected a PostgreSQL URL");
  }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname);
  const max = 5;
  const client = new BunSQL(url, {
    max,
    connectionTimeout: 6,
    idleTimeout: 20,
    ...(loopback ? {} : { tls: { rejectUnauthorized: true } }),
  });
  const db = postgres({ client });
  // Count actual query/transaction demand, including calls waiting for a pool slot.
  // Never race a write against a timer: the database might commit it after a timeout.
  let demand = 0;
  async function track<T>(work: () => Promise<T>): Promise<T> {
    demand++;
    try {
      return await work();
    } finally {
      demand--;
    }
  }
  return {
    dialect: "postgres",
    saturated: () => demand >= max,
    read: (work) =>
      work(<T extends Record<string, unknown>>(statement: SQL) =>
        track(async () => (await db.execute(statement)) as T[]),
      ),
    write: (work) =>
      track(() =>
        db.transaction((tx) =>
          work(
            async <T extends Record<string, unknown>>(statement: SQL) =>
              (await tx.execute(statement)) as T[],
          ),
        ),
      ),
    close: () => client.close(),
  };
}

// A second synchronous SQLite writer in this same process must not block the
// first writer's pending promise. Other processes use SQLite's own locking.
const pending = new Map<string, Promise<void>>();
async function serialized<T>(key: string, work: () => Promise<T>): Promise<T> {
  const prev = pending.get(key) ?? Promise.resolve();
  const { promise, resolve: unlock } = Promise.withResolvers<void>();
  pending.set(key, promise);
  try {
    await prev;
    return await work();
  } finally {
    unlock();
    if (pending.get(key) === promise) pending.delete(key);
  }
}

export function sqliteConnection(path: string): Connection {
  const key = path === ":memory:" ? crypto.randomUUID() : resolve(path);
  if (path !== ":memory:") mkdirSync(dirname(key), { mode: 0o700, recursive: true });
  const client = new Database(path, { create: true, strict: true });
  client.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON");
  const db = sqlite(client);
  const query: Query = async <T extends Record<string, unknown>>(stmt: SQL) => db.all<T>(stmt);
  return {
    dialect: "sqlite",
    saturated: () => false,
    read: (work) => serialized(key, () => work(query)),
    write: (work) =>
      serialized(key, async () => {
        client.exec("BEGIN IMMEDIATE");
        try {
          const result = await work(query);
          client.exec("COMMIT");
          return result;
        } catch (error) {
          client.exec("ROLLBACK");
          throw error;
        }
      }),
    close: () =>
      serialized(key, async () => {
        client.close();
      }),
  };
}

/** Lock just one deployment while reserving or committing. External work stays outside the transaction. */
export async function lockEpoch(q: Query, epoch: string) {
  const rows = await q<{ paused: number; sponsorship: string | null }>(
    sql`UPDATE steed_epoch SET paused = paused WHERE epoch = ${epoch} RETURNING paused, sponsorship`,
  );
  if (!rows[0]) throw new Error("Unknown deployment epoch");
  return { paused: rows[0].paused === 1, sponsorship: rows[0].sponsorship };
}
