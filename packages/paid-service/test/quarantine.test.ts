import { expect, setSystemTime, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore } from "@steed/db";
import { SQL } from "bun";
import { Hono } from "hono";
import { testDatabase } from "../../db/test/database.ts";
import { createPaidService } from "../src/index.ts";
import { now } from "../src/transfer.ts";
import { fixtureLedger } from "./ledger.ts";

for (const [rail, when] of [
  ["x402", "before cutoff"],
  ["mpp", "at cutoff"],
  ["x402", "after purge"],
  ["mpp", "mismatched expiry"],
] as const) {
  test(`Q-6 / T20 · retire only the verified late ${rail} authorization (${when})`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "steed-late-report-"));
    const path = join(dir, "private.sqlite");
    const db = testDatabase(path);
    const epoch = crypto.randomUUID();
    let time = now();
    const options = {
      ...db,
      epoch,
      network: "testnet" as const,
      clock: () => time,
      encryptionKey: crypto.getRandomValues(new Uint8Array(32)),
    };
    let store = await openStore(options);
    const sql = new SQL(db.postgresUrl ?? `sqlite://${path}`);
    const { state, config, confirmed, close } = fixtureLedger({ feeBump: true });
    try {
      const { actor } = await store.createSession();
      const { runId: caseId, operationId } = await store.enqueue(actor, {
        kind: "start",
        key: "start-payments",
        input: { kind: "payments" },
      });
      const initial = (await store.take(operationId))!;
      const closeAt = time + 60;
      await store.complete(initial.lease, { state: { records: 0 }, closeAt });
      const op = await store.enqueue(actor, {
        kind: "finish",
        runId: caseId,
        key: "pay-three",
        input: {},
      });
      const job = (await store.take(op.operationId))!;
      const http = new Hono();
      // x402 loses the facilitator response. MPP commits the merchant receipt,
      // then loses the HTTP response to the buyer.
      state.lostSettlement = rail === "x402";
      const service = createPaidService({
        ...config,
        store,
        async transport(req) {
          const response = await http.request(req);
          if (response.ok) throw new Error("Lost response");
          return response;
        },
      });
      http.route("/api/v1/paid", service.router);
      await expect(
        service.buy({ caseId, rail, confirmed: [0, 1, 2], effects: job.context.effects }),
      ).rejects.toMatchObject({ code: "PENDING_CHAIN" });
      const [hash] = confirmed.keys();
      if (!hash || state.broadcasts !== 1) throw Error("Expected one submitted charge");
      if (rail === "mpp") {
        // A verified merchant receipt cannot take over a live worker's effect.
        expect((await service.reconcileCharge({ caseId, hash })).hash).toBe(hash);
        expect(await job.context.effects.progress!()).toEqual([
          { name: "report.v1", phase: "broadcast" },
        ]);
      }
      const nonce = state.nonce;
      time += 180;
      state.ledger += 500;
      state.closeTime = String(time);
      const retry = (await store.take(op.operationId))!;
      const quarantineReport = await service.reportExpiry({
        caseId,
        rail,
        effects: retry.context.effects,
      });
      if (when === "mismatched expiry") quarantineReport.signatureExpirationLedger++;
      await store.complete(retry.lease, {
        state: { records: 3 },
        finishAt: null,
        closeAt,
        quarantineReport,
      });
      const refund = (await store.take())!;
      expect(refund.context.kind).toBe("close");
      await store.complete(refund.lease, { state: { refunded: true }, terminal: true });
      const inspect = async () =>
        (
          await sql`SELECT phase, operation_id, reference, attempt_box, report_quarantine_box, result_box
          FROM steed_effect WHERE epoch=${epoch} AND run_id=${caseId} AND name='report.v1'`
        )[0];
      const pending = await inspect();
      expect(pending).toMatchObject({
        phase: "broadcast",
        operation_id: op.operationId,
        reference: quarantineReport.reference,
        attempt_box: expect.any(String),
        report_quarantine_box: expect.any(String),
        result_box: null,
      });
      time += when === "before cutoff" ? 86399 : 86400;
      if (when === "after purge") expect(await store.purge()).toBe(1);
      setSystemTime(new Date(time * 1000));
      await store.close();
      store = await openStore(options);
      const original = await sql`SELECT * FROM steed_run WHERE epoch=${epoch} AND id=${caseId}`;
      const resume = createPaidService({ ...config, store, mppFeePayer: undefined });
      const reconcile = () => resume.reconcileCharge({ caseId, hash });
      state.missing = true;
      await expect(resume.reconcileCharge({ caseId: "another-case", hash })).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
      if (rail === "x402") {
        await expect(reconcile()).rejects.toMatchObject({ code: "PENDING_CHAIN" });
        state.missing = false;
        state.wrongEvent = true;
        await expect(reconcile()).rejects.toMatchObject({ code: "NOT_AUTHORIZED" });
        state.wrongEvent = false;
      } else {
        const changed = createPaidService({ ...config, store, origin: "https://changed.invalid" });
        await expect(changed.reconcileCharge({ caseId, hash })).rejects.toMatchObject({
          code: "NOT_AUTHORIZED",
        });
      }
      expect(await inspect()).toEqual(pending);
      if (when === "mismatched expiry") {
        await expect(reconcile()).rejects.toMatchObject({ code: "NOT_AUTHORIZED" });
        expect(await inspect()).toEqual(pending);
        expect(state.broadcasts).toBe(1);
        return;
      }
      if (when === "after purge") {
        // Simulate a committed merchant receipt followed by a failed cleanup.
        const interrupted = createPaidService({
          ...config,
          store: {
            ...store,
            async resolveQuarantinedReport() {
              throw new Error("Interrupted");
            },
          },
        });
        await expect(interrupted.reconcileCharge({ caseId, hash })).rejects.toThrow("Interrupted");
        expect(await inspect()).toEqual(pending);
        state.missing = true;
      }
      const [receipt, replay] = await Promise.all([reconcile(), reconcile()]);
      expect(receipt).toMatchObject({ status: "confirmed", rail, hash });
      expect(replay).toEqual(receipt);
      expect(await store.quarantinedReport(caseId)).toBeNull();
      const retired = {
        phase: "confirmed",
        operation_id: op.operationId,
        reference: pending.reference,
        attempt_box: null,
        report_quarantine_box: null,
        result_box: null,
      };
      expect(await inspect()).toEqual({
        ...retired,
        result_box: when === "before cutoff" ? expect.any(String) : null,
      });
      expect(await sql`SELECT * FROM steed_run WHERE epoch=${epoch} AND id=${caseId}`).toEqual(original);
      time++;
      expect(await store.purge()).toBe(when === "after purge" ? 0 : 1);
      state.missing = true;
      expect(await reconcile()).toEqual(receipt);
      await expect(resume.reconcileCharge({ caseId, hash: "0".repeat(64) })).rejects.toMatchObject({
        code: "NOT_AUTHORIZED",
      });
      expect(await inspect()).toEqual(retired);
      expect(await store.take()).toBeNull();
      expect(state.broadcasts).toBe(1);
      expect(state.nonce).toBe(nonce);
    } finally {
      setSystemTime();
      close();
      await sql.close();
      await store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
