// SPDX-License-Identifier: GPL-3.0-only
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClientError } from "@steed/api/client";
import { openStore } from "@steed/db";
import { createPaidService } from "@steed/paid-service";
import { deploymentPin } from "@steed/provision";
import { assemble, localPayments } from "@steed/runtime";
import { fixtureLedger } from "../../packages/paid-service/test/ledger";
import { writePrivateFile } from "../../packages/provision/src/files";
import { scenario } from "../../packages/testnet/test/fixture";
import { compete } from "./compete";

const args = ["same", "--confirm-testnet-writes"];
test("T03 rejects missing consent, custom destinations, hosted mode and unsafe names before I/O", async () => {
  const testEnv = { NODE_ENV: "test", STEED_TESTNET_DIR: import.meta.dir } as const;
  for (const input of [[], ["same"], ["../bad", args[1]!], [...args, "--host"], [...args, args[1]!]])
    await expect(compete(input, testEnv)).rejects.toThrow("confirm-testnet-writes");
  for (const env of [
    { STEED_HOSTED: "1" },
    { STEED_TESTNET_CONFIG: "no" },
    { STEED_API_PORT: "1234/x" },
  ])
    await expect(compete(args, { ...testEnv, ...env })).rejects.toThrow(/local Testnet|Invalid port/);
});

test(
  "T03 · Hono x402 claim and repair races survive lost replies, process restarts and replays",
  () =>
    scenario(async (f) => {
      const pin = f.options.deployment;
      const store = await openStore({
        sqlitePath: ":memory:",
        network: "testnet",
        epoch: pin.epoch,
        clock: f.options.clock,
        encryptionKey: crypto.getRandomValues(new Uint8Array(32)),
      });
      const dir = mkdtempSync(join(tmpdir(), "steed-t03-"));
      const machine = fixtureLedger({ feeBump: true });
      try {
        writePrivateFile(dir, "deployment.json", JSON.stringify(pin));
        writePrivateFile(dir, "deployment.sha256", deploymentPin(pin));
        const paid = createPaidService({ ...machine.config, store });
        const { app, worker } = assemble({
          store,
          ledger: f.ledger,
          origins: ["http://localhost:4320"],
          paid: paid.router,
          payments: {
            ...localPayments(),
            rails: ["x402"],
            buy: paid.buy,
            reportExpiry: paid.reportExpiry,
          },
        });
        const counts = new Map<string, number>();
        const seen = new Map<string, { keys: Set<string>; bodies: Set<string>; codes: Set<string> }>();
        const drop = new Set(["runs", "claims", "repair"]);
        const run = () =>
          compete(
            args,
            { NODE_ENV: "test", STEED_TESTNET_DIR: dir },
            {
              reader: f.options.server,
              tick: async () => {
                f.controls.now += 2;
                await worker.runOnce();
              },
              send: async (url, init) => {
                const { origin, pathname } = new URL(url);
                expect(origin).toBe("http://127.0.0.1:4321");
                const headers = new Headers(init.headers);
                const cmd = pathname.split("/").at(-1)!;
                if (pathname.includes("/public/")) expect(headers.has("cookie")).toBeFalse();
                if (init.method === "POST") counts.set(cmd, (counts.get(cmd) ?? 0) + 1);
                const response = await app.request(url, init);
                if (cmd === "claims" || cmd === "repair") {
                  const revision = headers.get("if-match")!;
                  const row = seen.get(revision) ?? {
                    keys: new Set<string>(),
                    bodies: new Set<string>(),
                    codes: new Set<string>(),
                  };
                  row.keys.add(headers.get("idempotency-key")!);
                  row.bodies.add(String(init.body));
                  seen.set(revision, row);
                  if (response.status === 409) row.codes.add((await response.clone().json()).error.code);
                }
                if (response.status === 200 && drop.delete(cmd)) throw Error("Lost completed response");
                return response;
              },
            },
          );
        await expect(run()).rejects.toBeInstanceOf(ClientError);
        expect(f.signed).toHaveLength(1);
        await expect(run()).rejects.toBeInstanceOf(ClientError);
        expect(f.signed).toHaveLength(5);
        await expect(run()).rejects.toBeInstanceOf(ClientError);
        expect(f.signed).toHaveLength(6);
        const result = await run();
        expect(await run()).toEqual(result);
        expect([...seen.keys()].sort()).toEqual(["2", "3", "4"]);
        for (const r of seen.values()) {
          expect(r.keys.size).toBe(2);
          expect(r.bodies.size).toBe(1);
          expect(r.codes.has("OPERATION_PENDING")).toBeTrue();
        }
        expect(counts.get("runs")).toBe(1);
        expect(counts.get("guest-sessions")).toBe(1);
        expect(counts.get("close")).toBe(4);
        expect(result.claims.map((r) => r.delta)).toEqual(["30000000", "10000000"]);
        expect(result.checked).toMatchObject({ proof: "valid", ledger: "confirmed" });
        expect(new Set(result.transfers).size).toBe(4);
        expect(f.signed).toHaveLength(7);
        expect(machine.state.broadcasts).toBe(1);
        expect(statSync(join(dir, "t03-same.json")).mode & 0o077).toBe(0);
        // A valid transfer for a different ticket is insufficient even with two genuine claims.
        f.transactions.set(result.transfers[3]!, f.transactions.get(result.transfers[0]!)!);
        await expect(run()).rejects.toThrow();
        f.controls.hidden = true;
        await expect(run()).rejects.toThrow();
        expect(f.signed).toHaveLength(7);
      } finally {
        machine.close();
        await store.close();
        rmSync(dir, { recursive: true });
      }
    }),
  30_000,
);
