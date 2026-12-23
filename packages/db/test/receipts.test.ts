import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { pgConnection, sqliteConnection } from "../src/connection.ts";
import { openStore } from "../src/index.ts";
import { receiptCursor } from "../src/indexer.ts";
import { digest, vault } from "../src/private.ts";
import { testDatabase } from "./database.ts";

const first = { publicId: "receipt-01", revision: 1, previous: null, paid: "3" };
const last = { publicId: "receipt-02", revision: 2, previous: first.publicId, paid: "4" };
const privateNote = "restricted-synthetic-evidence";
const start = { kind: "start", input: { kind: "payments" }, key: "unique-command" } as const;
const valid = (value: unknown, id: string) =>
  [first, last].some((r) => r.publicId === id && JSON.stringify(r) === JSON.stringify(value));

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), "steed-receipt-"));
  const path = join(dir, "state.sqlite");
  const db = testDatabase(path);
  const epoch = crypto.randomUUID();
  const key = crypto.getRandomValues(new Uint8Array(32));
  let time = 1_800_000_000;
  const options = { ...db, network: "testnet" as const, epoch, clock: () => time, encryptionKey: key };
  let store = await openStore(options);
  const sqlDb = db.postgresUrl ? pgConnection(db.postgresUrl) : sqliteConnection(path);
  const { actor } = await store.createSession();
  const { runId, operationId } = await store.enqueue(actor, start);
  const operation = await store.take(operationId);
  if (!operation) throw Error("Missing start");
  await store.complete(operation.lease, { state: { privateNote } });
  const state = { privateNote };
  const events = [{ type: "private", payload: privateNote }];
  for (const bundle of [first, last]) {
    const op = await store.enqueue(actor, {
      kind: "finish",
      runId,
      key: crypto.randomUUID(),
      input: {},
    });
    const job = (await store.take(op.operationId))!;
    const effect = { name: `fee-${bundle.revision}`, source: "sponsor", fingerprint: privateNote };
    const journal = job.context.effects;
    await journal.reserve(effect);
    await journal.prepare(effect, {
      reference: crypto.randomUUID(),
      material: privateNote,
      validUntil: time + 50,
    });
    expect(await journal.beginBroadcast(effect)).toBeTrue();
    await journal.settle(effect, "confirmed", { privateNote });
    await store.complete(job.lease, {
      state,
      events,
      receipt: { publicId: bundle.publicId, bundle },
      terminal: bundle === last,
    });
    await expect(
      store.complete(job.lease, { state, receipt: { publicId: bundle.publicId, bundle } }),
    ).rejects.toMatchObject({ code: "STALE_REVISION" });
  }
  const inspect = async (table: string) =>
    sqlDb.read((q) =>
      q(sql`SELECT * FROM ${sql.identifier(table)} WHERE epoch=${epoch} ORDER BY 1,2,3`),
    );
  return {
    epoch,
    key,
    options,
    sqlDb,
    actor,
    runId,
    get store() {
      return store;
    },
    async reopen() {
      await store.close();
      store = await openStore(options);
    },
    async expire() {
      time += 86_400;
      expect(await store.purge()).toBe(1);
      expect(await inspect("steed_event")).toHaveLength(0);
      expect((await inspect("steed_run"))[0]!.state_box).toBeNull();
      expect(
        (await inspect("steed_effect")).every((row) => !row.result_box && !row.attempt_box),
      ).toBeTrue();
    },
    inspect,
    protectedRows: () =>
      Promise.all(
        [
          "steed_epoch",
          "steed_operation",
          "steed_session",
          "steed_workspace",
          "steed_run",
          "steed_outbox",
          "steed_event",
          "steed_effect",
        ].map(inspect),
      ),
    async close() {
      await store.close();
      await sqlDb.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function scenario(name: string, run: (f: Awaited<ReturnType<typeof setup>>) => Promise<void>) {
  test(`T11 · ${name}`, async () => {
    const f = await setup();
    try {
      await run(f);
    } finally {
      await f.close();
    }
  });
}

scenario(
  "a copied recovery box is unusable under a second deployment with the same public ID",
  async (f) => {
    const next = await openStore({ ...f.options, epoch: crypto.randomUUID() });
    try {
      const { actor } = await next.createSession();
      const op = await next.enqueue(actor, start);
      const job = (await next.take(op.operationId))!;
      const bundle = { ...first, paid: "1" };
      await next.complete(job.lease, {
        state: { privateNote },
        terminal: true,
        receipt: { publicId: first.publicId, bundle },
      });
      expect(await next.getReceipt(first.publicId)).toEqual(bundle);
      const [original] = await f.inspect("steed_receipt_log");
      await f.sqlDb.write(async (q) => {
        await q(sql`DELETE FROM steed_receipt WHERE epoch=${next.epoch}`);
        await q(
          sql`UPDATE steed_receipt_log SET record_box=${original!.record_box} WHERE epoch=${next.epoch}`,
        );
      });
      expect(await next.recoverReceipts()).toMatchObject({ conflicts: 1, restored: 0 });
      await expect(next.getReceipt(first.publicId)).rejects.toMatchObject({ code: "NOT_FOUND" });
      expect(await f.store.getReceipt(first.publicId)).toEqual(first);
      expect(await f.store.recoverReceipts()).toMatchObject({ conflicts: 0, restored: 0 });
    } finally {
      await next.close();
    }
  },
);

scenario("a missing serving row cannot authorize a replacement using its public ID", async (f) => {
  const { store, epoch, sqlDb, actor } = f;
  expect(() => store.recoverReceipts({ limit: 0 })).toThrow();
  expect(() => store.recoverReceipts({ limit: 51 })).toThrow();
  await sqlDb.write((q) =>
    q(sql`DELETE FROM steed_receipt WHERE epoch=${epoch} AND public_id=${first.publicId}`),
  );
  const next = await store.enqueue(actor, { ...start, key: "replacement-attempt" });
  const job = (await store.take(next.operationId))!;
  await expect(
    store.complete(job.lease, {
      state: { privateNote },
      receipt: { publicId: first.publicId, bundle: { ...first, paid: "7" } },
    }),
  ).rejects.toMatchObject({ code: "ALREADY_APPLIED" });
  const before = await f.protectedRows();
  expect(await store.recoverReceipts()).toMatchObject({ restored: 1, conflicts: 0 });
  expect(await f.protectedRows()).toEqual(before);
  expect(await store.getReceipt(first.publicId)).toEqual(first);
});
scenario(
  "a bounded restart restores both revisions after expiry, without changing money, private data or the queue",
  async (f) => {
    const { epoch, key, sqlDb } = f;
    const logs = await f.inspect("steed_receipt_log");
    expect(logs).toHaveLength(2);
    const rows = await f.inspect("steed_receipt");
    expect(rows.map((r) => r.revision)).toEqual([2, 3]);
    // The log contains exactly one public serving row per operation. The local routing ID stays encrypted.
    for (const [i, log] of logs.entries()) {
      const record = vault(key, epoch).open(
        "receipt-log.v1",
        String(log.public_id),
        String(log.record_box),
      );
      expect(record).toEqual({
        public_id: rows[i]!.public_id,
        run_id: f.runId,
        revision: rows[i]!.revision,
        created_at: Number(rows[i]!.created_at),
        bundle: rows[i]!.bundle,
        bundle_digest: rows[i]!.bundle_digest,
      });
      expect(JSON.stringify(record)).not.toContain(privateNote);
      expect(JSON.stringify(log)).not.toContain(f.runId);
    }
    await f.expire();
    const { actor } = await f.store.createSession();
    await f.store.enqueue(actor, start);
    await f.store.setPaused(true);
    const before = await f.protectedRows();
    await sqlDb.write((q) => q(sql`DELETE FROM steed_receipt WHERE epoch=${epoch}`));
    await expect(f.store.getReceipt(first.publicId)).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await f.store.recoverReceipts({ limit: 1 })).toEqual({
      inspected: 1,
      backfilled: 0,
      restored: 1,
      conflicts: 0,
      more: true,
    });
    expect(await f.store.getReceipt(first.publicId)).toEqual(first);
    await expect(f.store.getReceipt(first.publicId, "latest")).rejects.toMatchObject({
      code: "SERVICE_UNAVAILABLE",
    });
    await f.reopen();
    expect(await f.store.getCursor(receiptCursor)).toBe(first.publicId);
    await expect(
      f.store.commitPage(receiptCursor, first.publicId, "elsewhere", []),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(await f.store.recoverReceipts({ limit: 1 })).toEqual({
      inspected: 1,
      backfilled: 0,
      restored: 1,
      conflicts: 0,
      more: false,
    });
    expect(await f.store.getReceipt(first.publicId, "latest")).toEqual(last);
    expect(await f.store.getReceipt(last.publicId)).toEqual(last);
    expect(await f.store.recoverReceipts()).toMatchObject({
      inspected: 2,
      restored: 0,
      conflicts: 0,
      backfilled: 0,
    });
    expect(await f.inspect("steed_receipt")).toEqual(rows);
    expect(await f.inspect("steed_receipt_log")).toEqual(logs);
    expect(await f.protectedRows()).toEqual(before);
  },
);

scenario(
  "backfill requires an intact projection and trusted validator, even when no log survived",
  async (f) => {
    const { store, sqlDb, epoch } = f;
    await sqlDb.write((q) => q(sql`DELETE FROM steed_receipt_log WHERE epoch=${epoch}`));
    expect(await store.recoverReceipts()).toMatchObject({ backfilled: 0, conflicts: 2 });
    await sqlDb.write((q) =>
      q(
        sql`UPDATE steed_receipt SET bundle_digest='damaged' WHERE epoch=${epoch} AND public_id=${last.publicId}`,
      ),
    );
    const before = await f.protectedRows();
    expect(await store.recoverReceipts({ validate: valid })).toMatchObject({
      backfilled: 1,
      conflicts: 1,
    });
    expect(await f.inspect("steed_receipt_log")).toHaveLength(1);
    await sqlDb.write((q) => q(sql`DELETE FROM steed_receipt WHERE epoch=${epoch}`));
    const pages = await Promise.all([store.recoverReceipts(), store.recoverReceipts()]);
    expect(pages.reduce((total, p) => total + p.restored, 0)).toBe(1);
    expect(await store.getReceipt(first.publicId)).toEqual(first);
    await expect(store.getReceipt(last.publicId)).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await f.protectedRows()).toEqual(before);
  },
);

scenario("a damaged log never replaces a row or prevents later entries from recovering", async (f) => {
  const { store, sqlDb, epoch } = f;
  await sqlDb.write(async (q) => {
    await q(sql`DELETE FROM steed_receipt WHERE epoch=${epoch}`);
    await q(
      sql`UPDATE steed_receipt_log SET record_box='invalid' WHERE epoch=${epoch} AND public_id=${first.publicId}`,
    );
  });
  const before = await f.inspect("steed_receipt_log");
  expect(await store.recoverReceipts()).toMatchObject({ inspected: 2, restored: 1, conflicts: 1 });
  expect(await store.recoverReceipts()).toMatchObject({ restored: 0, conflicts: 1 });
  expect(await f.inspect("steed_receipt_log")).toEqual(before);
  await expect(store.getReceipt(first.publicId)).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(await store.getReceipt(last.publicId)).toEqual(last);
});

scenario(
  "even a self-consistent altered projection conflicts with the immutable original",
  async (f) => {
    const { store, sqlDb, epoch } = f;
    const changed = JSON.stringify({ ...first, paid: "5" });
    await sqlDb.write((q) =>
      q(sql`UPDATE steed_receipt SET bundle=${changed}, bundle_digest=${digest(changed)}
        WHERE epoch=${epoch} AND public_id=${first.publicId}`),
    );
    const before = await f.inspect("steed_receipt");
    expect(await store.recoverReceipts()).toMatchObject({ conflicts: 1, restored: 0, backfilled: 0 });
    await expect(store.getReceipt(first.publicId)).rejects.toMatchObject({ code: "ARTIFACT_MISMATCH" });
    expect(await f.inspect("steed_receipt")).toEqual(before);
  },
);

scenario(
  "a legacy public ID collision rolls back the attempted log append and the new operation together",
  async (f) => {
    const { store, sqlDb, epoch, actor } = f;
    await sqlDb.write((q) => q(sql`DELETE FROM steed_receipt_log WHERE epoch=${epoch}`));
    const next = await store.enqueue(actor, { ...start, key: "another-command" });
    const job = (await store.take(next.operationId))!;
    const before = await f.protectedRows();
    await expect(
      store.complete(job.lease, {
        state: { privateNote },
        receipt: { publicId: first.publicId, bundle: first },
        terminal: true,
      }),
    ).rejects.toMatchObject({ code: "ALREADY_APPLIED" });
    expect(await f.inspect("steed_receipt_log")).toHaveLength(0);
    expect(await f.protectedRows()).toEqual(before);
    expect(await store.getReceipt(first.publicId)).toEqual(first);
  },
);
