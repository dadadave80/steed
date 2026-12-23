import type { StoreOptions } from "../src/index.ts";

/** This is only populated by the disposable Unix-socket test harness. */
export function testDatabase(sqlitePath = ":memory:"): Pick<StoreOptions, "sqlitePath" | "postgresUrl"> {
  const socket = process.env.STEED_DISPOSABLE_PG_SOCKET;
  if (!socket) return { sqlitePath };
  if (!socket.startsWith("/") || !socket.includes("steed-")) throw new Error("Invalid test socket");
  return {
    postgresUrl: `postgres://steed_test@localhost:55819/postgres?path=${encodeURIComponent(socket)}`,
  };
}
