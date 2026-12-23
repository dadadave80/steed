import { sql } from "drizzle-orm";
import type { Scope } from "./scope.ts";
import { ServiceError } from "./types.ts";

export interface ChainRecord {
  /** Network deployment, contract, transaction hash and event position. */
  identity: string;
  payload: unknown;
}

export function indexerMethods(scope: Scope) {
  const { epoch, vault } = scope;
  return {
    async getCursor(stream: string): Promise<string | null> {
      return scope.db.read(async (q) => {
        const [row] = await q<{ position: string }>(
          sql`SELECT position FROM steed_cursor WHERE epoch = ${epoch} AND stream = ${stream}`,
        );
        return row?.position ?? null;
      });
    },

    /** Compare-and-set the cursor atomically with the page. Replayed events produce no new rows. */
    async commitPage(
      stream: string,
      expected: string | null,
      next: string,
      records: ChainRecord[],
    ): Promise<number> {
      if (!stream || !next || records.length > 200) throw new ServiceError("BAD_REQUEST");
      return scope.write(async (q) => {
        const [current] = await q<{ position: string }>(
          sql`SELECT position FROM steed_cursor WHERE epoch = ${epoch} AND stream = ${stream}`,
        );
        if ((current?.position ?? null) !== expected) throw new ServiceError("STALE_REVISION");
        let added = 0;
        for (const { identity, payload } of records) {
          if (!identity) throw new ServiceError("BAD_REQUEST");
          const box = vault.seal("chain", JSON.stringify([stream, identity]), payload);
          const inserted = await q(sql`INSERT INTO steed_chain_event(epoch, stream, identity, record_box)
            VALUES (${epoch}, ${stream}, ${identity}, ${box})
            ON CONFLICT(epoch, stream, identity) DO NOTHING RETURNING identity`);
          added += inserted.length;
        }
        await q(sql`INSERT INTO steed_cursor(epoch, stream, position)
          VALUES (${epoch}, ${stream}, ${next})
          ON CONFLICT(epoch, stream) DO UPDATE SET position = excluded.position`);
        return added;
      });
    },

    async readRecord<T = unknown>(stream: string, identity: string): Promise<T | null> {
      return scope.db.read(async (q) => {
        const [row] = await q<{ record_box: string }>(sql`SELECT record_box FROM steed_chain_event
          WHERE epoch = ${epoch} AND stream = ${stream} AND identity = ${identity}`);
        return row ? vault.open<T>("chain", JSON.stringify([stream, identity]), row.record_box) : null;
      });
    },
  };
}
