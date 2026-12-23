import { sql } from "drizzle-orm";
import type { Query } from "./connection.ts";
import { digest } from "./private.ts";
import type { Scope } from "./scope.ts";
import { ServiceError } from "./types.ts";

export type Change<T, R> =
  { op: "noop"; result: R } | { op: "set"; value: T; result: R } | { op: "delete"; result: R };

export interface AtomicStore<T = unknown> {
  get(key: string): Promise<T | null>;
  put(key: string, value: T): Promise<void>;
  delete(key: string): Promise<void>;
  /** No external I/O in the callback. Throwing aborts the transaction. */
  update<R>(key: string, change: (current: T | null) => Change<T, R>): Promise<R>;
}

export function atomicStore<T>(scope: Scope, namespace: string): AtomicStore<T> {
  if (!/^[A-Za-z0-9._:-]{1,128}$/.test(namespace)) throw new ServiceError("BAD_REQUEST");
  const { epoch, vault } = scope;
  function identity(key: string) {
    if (typeof key !== "string" || !key || key.length > 2048) throw new ServiceError("BAD_REQUEST");
    return digest(JSON.stringify([namespace, key]));
  }
  async function read(q: Query, id: string) {
    const [row] = await q<{ value_box: string }>(
      sql`SELECT value_box FROM steed_cas WHERE epoch=${epoch} AND identity=${id}`,
    );
    return row ? vault.open<T>("cas", id, row.value_box) : null;
  }
  async function update<R>(key: string, change: (current: T | null) => Change<T, R>): Promise<R> {
    const id = identity(key);
    return scope.write(async (q) => {
      const next = change(await read(q, id));
      switch (next.op) {
        case "set": {
          if (next.value == null) throw new ServiceError("BAD_REQUEST");
          const box = vault.seal("cas", id, next.value);
          await q(sql`INSERT INTO steed_cas(epoch,identity,value_box,updated_at)
            VALUES(${epoch},${id},${box},${scope.now()})
            ON CONFLICT(epoch,identity) DO UPDATE SET value_box=excluded.value_box,updated_at=excluded.updated_at`);
          break;
        }
        case "delete":
          await q(sql`DELETE FROM steed_cas WHERE epoch=${epoch} AND identity=${id}`);
          break;
        case "noop":
          break;
        default:
          throw new ServiceError("BAD_REQUEST");
      }
      return next.result;
    });
  }
  return {
    get: (key) => scope.db.read((q) => read(q, identity(key))),
    put: (key, value) => update(key, () => ({ op: "set", value, result: undefined })),
    delete: (key) => update(key, () => ({ op: "delete", result: undefined })),
    update,
  };
}
