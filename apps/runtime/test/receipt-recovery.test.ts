import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore, type ReceiptValidator } from "@steed/db";
import type { SavedState } from "@steed/engine";
import type { Receipt } from "@steed/schema";
import { scenario } from "../../../packages/testnet/test/fixture";
import { assemble } from "../src/index";

test("T11 / Q-6 · worker restores a verified refund after private expiry without an RPC read or new signature", () =>
  scenario(async (f) => {
    const dir = mkdtempSync(join(tmpdir(), "steed-receipt-runtime-"));
    const sqlitePath = join(dir, "local.sqlite");
    const { clock, deployment } = f.options;
    const store = await openStore({
      sqlitePath,
      clock,
      epoch: deployment.epoch,
      network: "testnet",
      encryptionKey: crypto.getRandomValues(new Uint8Array(32)),
    });
    const raw = new Database(sqlitePath);
    try {
      const { actor } = await store.createSession();
      const op = await store.enqueue(actor, {
        kind: "start",
        input: { kind: "mission" },
        key: crypto.randomUUID(),
      });
      const { worker } = assemble({ store, ledger: f.ledger });
      expect(await worker.runOnce(op.operationId)).toBeTrue();
      const funded = (await store.getRun<SavedState>(actor, op.runId)).state!;
      f.advance(funded.agreement.claimEnd);
      expect(await worker.runOnce()).toBeTrue();
      const closed = (await store.getRun<SavedState>(actor, op.runId)).state!;
      const id = closed.receipts[0]!.publicId;
      const receipt = await store.getReceipt<Receipt>(id);
      expect(receipt.action).toBe("close");
      expect(receipt.fees.refunded).toBe("1000000000");
      expect(f.signed).toHaveLength(2);

      f.advance(clock() + 86_400);
      let checks = 0;
      f.options.server.getNetwork = async () => {
        checks++;
        throw Error("No RPC permitted");
      };
      const maintain = async () => {
        const stop = new AbortController();
        const timeout = setTimeout(() => stop.abort(), 1500);
        let validate: ReceiptValidator | undefined;
        let status: Awaited<ReturnType<typeof store.recoverReceipts>> | undefined;
        const { app, worker } = assemble({
          store: {
            ...store,
            recoverReceipts: async (options) => {
              validate = options?.validate;
              status = await store.recoverReceipts(options);
              stop.abort();
              return status;
            },
          },
          ledger: f.ledger,
          enabled: false,
          beforeExecute: async () => {
            checks++;
            throw Error("Maintenance must not execute a job");
          },
        });
        try {
          await worker.maintain(stop.signal);
        } finally {
          clearTimeout(timeout);
        }
        return { app, validate, status };
      };

      // Simulate a deployment which predates the append-only log.
      raw.run("DELETE FROM steed_receipt_log");
      const backfill = await maintain();
      expect(backfill.status).toMatchObject({ inspected: 1, backfilled: 1, conflicts: 0 });
      expect(backfill.validate!(receipt, id)).toBeTrue();
      expect(backfill.validate!(receipt, "other-public-id")).toBeFalse();
      expect(
        backfill.validate!({ ...receipt, agreement: { ...receipt.agreement, id: "1".repeat(64) } }, id),
      ).toBeFalse();
      expect(() => backfill.validate!({ ...receipt, privateField: "hidden" }, id)).toThrow();
      expect(raw.query("SELECT state_box FROM steed_run").get()).toEqual({ state_box: null });

      raw.run("DELETE FROM steed_receipt");
      const restored = await maintain();
      expect(restored.status).toMatchObject({ inspected: 1, restored: 1, conflicts: 0 });
      const response = await restored.app.request(`/api/v1/public/receipts/${id}/bundle`);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual(receipt);
      expect((await maintain()).status).toMatchObject({ restored: 0, backfilled: 0, conflicts: 0 });
      expect(await store.take()).toBeNull();
      expect(checks).toBe(0);
      expect(f.signed).toHaveLength(2);
    } finally {
      raw.close();
      await store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }));
