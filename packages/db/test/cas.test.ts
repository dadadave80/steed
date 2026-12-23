import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore } from "../src/index.ts";

test("T19 / T32 · atomic claims survive concurrency across connections, error rollback and process restart", async () => {
  const socket = process.env.STEED_DISPOSABLE_PG_SOCKET;
  if (socket && (!socket.startsWith("/") || !socket.includes("steed-")))
    throw new Error("Invalid test socket");
  const dir = mkdtempSync(join(tmpdir(), "steed-cas-"));
  const config = {
    encryptionKey: crypto.getRandomValues(new Uint8Array(32)),
    epoch: crypto.randomUUID(),
    ...(socket
      ? {
          postgresUrl: `postgres://steed_test@localhost:55819/postgres?path=${encodeURIComponent(socket)}`,
        }
      : { sqlitePath: join(dir, "store.sqlite") }),
  };
  try {
    const first = await openStore(config);
    const second = await openStore(config);
    try {
      const left = first.cas<number>("budget");
      const right = second.cas<number>("budget");
      const reservations = await Promise.all(
        Array.from({ length: 16 }, (_, i) =>
          (i % 2 ? right : left).update<boolean>("use", (value) =>
            (value ?? 0) >= 4
              ? { op: "noop", result: false }
              : { op: "set", value: (value ?? 0) + 1, result: true },
          ),
        ),
      );
      expect(reservations.filter(Boolean)).toHaveLength(4);
      expect(await right.get("use")).toBe(4);
      expect(await first.cas<number>("other").get("use")).toBeNull();
      await expect(
        left.update("use", () => {
          throw new Error("cancel");
        }),
      ).rejects.toThrow("cancel");
      expect(await right.get("use")).toBe(4);
      const claims = await Promise.all(
        [left, right].map((store) =>
          store.update<boolean>("reference", (value) =>
            value === null ? { op: "set", value: 1, result: true } : { op: "noop", result: false },
          ),
        ),
      );
      expect(claims.filter(Boolean)).toHaveLength(1);
    } finally {
      await first.close();
      await second.close();
    }
    const fresh = await openStore(config);
    try {
      const state = fresh.cas<number>("budget");
      expect(await state.get("use")).toBe(4);
      await state.put("use", 5);
      expect(await state.get("use")).toBe(5);
      await state.delete("use");
      expect(await state.get("use")).toBeNull();
    } finally {
      await fresh.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
