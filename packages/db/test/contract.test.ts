import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore, type ServiceError, type Store, type StoreOptions } from "../src/index.ts";

const owner = "G" + "A".repeat(55);
const secondOwner = "C" + "B".repeat(55);
const start = { kind: "start", input: { kind: "mission" }, key: "new-flight" } as const;
const privateNote = "private-fixture-c5bc9923eb";
const effect = { name: "charge.v1", fingerprint: "scope/price/asset", source: "payer-a" };
const attempt = { reference: "opaque-operation", validUntil: 1_900_000_000, material: privateNote };

function testDatabase(): Pick<StoreOptions, "sqlitePath" | "postgresUrl"> {
  // PostgreSQL tests use an explicitly enabled, isolated socket. Never use the application's DB.
  const socket = process.env.STEED_DISPOSABLE_PG_SOCKET;
  if (!socket) return { sqlitePath: ":memory:" };
  if (!socket.startsWith("/") || !socket.includes("steed-")) throw new Error("Invalid test socket");
  return {
    postgresUrl: "postgres://steed_test@localhost:55819/postgres?path=" + encodeURIComponent(socket),
  };
}

function scenario(
  name: string,
  run: (db: Store, advance: (seconds: number) => void) => Promise<void>,
  extras: Partial<StoreOptions> = {},
) {
  test(name, async () => {
    let time = 1_800_000_000;
    const db = await openStore({
      ...testDatabase(),
      encryptionKey: crypto.getRandomValues(new Uint8Array(32)),
      epoch: crypto.randomUUID(),
      clock: () => time,
      ...extras,
    });
    try {
      await run(db, (seconds) => {
        time += seconds;
      });
    } finally {
      await db.close();
    }
  });
}

async function code(promise: Promise<unknown>, expected: ServiceError["code"]) {
  await expect(promise).rejects.toMatchObject({ code: expected });
}

async function lease(db: Store, operationId?: string) {
  const job = await db.take(operationId);
  if (!job) throw new Error("Expected a job");
  return job;
}

scenario(
  "T03 / T12 · simultaneous submissions have one durable result and are isolated by tenant",
  async (db) => {
    const { actor } = await db.createSession();
    const other = await db.createSession();
    const ops = await Promise.all(Array.from({ length: 6 }, () => db.enqueue(actor, start)));
    const operation = ops[0]!;
    expect(new Set(ops.map((op) => op.operationId)).size).toBe(1);
    await code(db.enqueue(actor, { ...start, input: { kind: "payments" } }), "IDEMPOTENCY_CONFLICT");
    const distinct = await db.enqueue(other.actor, start);
    expect(distinct.runId).not.toEqual(operation.runId);
    await code(db.getRun(other.actor, operation.runId), "NOT_FOUND");
    await code(db.getEvents(other.actor, operation.runId), "NOT_FOUND");
    await code(db.getOperation(other.actor, operation.operationId), "NOT_FOUND");
    await code(
      db.enqueue(other.actor, { key: "new-command", runId: operation.runId, kind: "finish", input: {} }),
      "NOT_FOUND",
    );
    await code(
      db.enqueue(actor, { key: "new-command", runId: operation.runId, kind: "finish", input: {} }),
      "OPERATION_PENDING",
    );
    const job = await lease(db, operation.operationId);
    expect(await db.take(operation.operationId)).toBeNull();
    await db.complete(job.lease, {
      state: { privateNote, amount: "170141183460469231731687303715884105727" },
      events: [{ type: "start" }, { type: "funded", payload: { privateNote } }],
    });
    expect((await db.enqueue(actor, start)).status).toBe("succeeded");
    expect((await db.getRun(actor, operation.runId)).state).toEqual({
      privateNote,
      amount: "170141183460469231731687303715884105727",
    });
    const events = await db.getEvents(actor, operation.runId);
    expect(events.map((event) => event.sequence)).toEqual([1, 2]);
    expect(events[0]?.aggregateId).toBe(operation.runId);
    expect(events[0]?.payload).toBeNull();
    expect(events[0]).not.toHaveProperty("epoch");
    expect((await db.getEvents(actor, operation.runId, 1)).map((event) => event.type)).toEqual([
      "funded",
    ]);
    await code(
      db.enqueue(actor, {
        key: "stale-revision",
        runId: operation.runId,
        kind: "finish",
        input: {},
        expectedRevision: 0,
      }),
      "STALE_REVISION",
    );
    expect(await db.listRuns(actor)).toHaveLength(1);
  },
);

scenario(
  "T03 / T20 · reclaim a crashed lease and never rebroadcast the reserved charge",
  async (db, advance) => {
    const { actor } = await db.createSession();
    const operation = await db.enqueue(actor, start);
    const other = await db.enqueue(actor, { ...start, key: "another-flight" });
    const first = await lease(db, operation.operationId);
    const next = await lease(db, other.operationId);
    expect((await first.context.effects.reserve(effect)).phase).toBe("reserved");
    await code(next.context.effects.reserve(effect), "OPERATION_PENDING");
    await code(
      first.context.effects.reserve({ ...effect, fingerprint: "substitution" }),
      "IDEMPOTENCY_CONFLICT",
    );
    expect((await first.context.effects.prepare(effect, attempt)).phase).toBe("prepared");
    expect(await first.context.effects.beginBroadcast(effect)).toBeTrue();
    expect(await first.context.effects.beginBroadcast(effect)).toBeFalse();
    await code(db.complete(first.lease, { state: { ok: true } }), "PENDING_CHAIN");
    advance(db.leaseSeconds);
    await code(first.context.effects.settle(effect, "confirmed", {}), "STALE_REVISION");
    const reclaimed = await lease(db, first.lease.operationId);
    expect(reclaimed.context.resuming).toBeTrue();
    expect((await reclaimed.context.effects.reserve(effect)).attempt).toEqual(attempt);
    expect(await reclaimed.context.effects.beginBroadcast(effect)).toBeFalse();
    await code(db.complete(first.lease, { state: {} }), "STALE_REVISION");
    expect((await db.fail(reclaimed.lease, "PROCESSING_FAILED")).status).toBe("pending");
    expect(await db.take(first.lease.operationId)).toBeNull();
    advance(10);
    const resumed = await lease(db, first.lease.operationId);
    await resumed.context.effects.settle(effect, "confirmed", { hash: attempt.reference });
    await db.complete(resumed.lease, { state: { charge: "confirmed" } });
    const last = await lease(db, other.operationId);
    expect((await last.context.effects.reserve(effect)).phase).toBe("reserved");
    await code(last.context.effects.prepare(effect, attempt), "ALREADY_APPLIED");
    await db.fail(last.lease, "ALREADY_APPLIED");
    expect((await db.getOperation(actor, first.lease.operationId)).status).toBe("succeeded");
  },
);

scenario(
  "T02 / T21 · pause only stops starts, due close survives session loss and purged records",
  async (db, advance) => {
    const { actor, token } = await db.createSession();
    const operation = await db.enqueue(actor, start);
    const job = await lease(db, operation.operationId);
    await db.complete(job.lease, {
      state: { payload: privateNote },
      closeAt: db.now() + 900,
      receipt: { publicId: "public-one", bundle: { paid: "750000000" } },
    });
    await db.setPaused(true);
    expect((await db.health()).paused).toBeTrue();
    expect((await db.enqueue(actor, start)).operationId).toBe(operation.operationId);
    await code(db.enqueue(actor, { ...start, key: "blocked-start" }), "SPONSOR_PAUSED");
    advance(899);
    expect(await db.getSession(token)).toBeNull();
    expect(await db.take()).toBeNull();
    advance(1);
    const due = await lease(db);
    expect(due.context.kind).toBe("close");
    expect(due.context.runId).toBe(operation.runId);
    expect(due.context.current).toEqual({ payload: privateNote });
    expect(await db.take()).toBeNull();
    await db.complete(due.lease, { state: { payload: privateNote } });
    expect(await db.take()).toBeNull();
    advance(30);
    const retried = await lease(db);
    expect(retried.context.kind).toBe("close");
    await db.complete(retried.lease, {
      terminal: true,
      state: { payload: privateNote },
      receipt: { publicId: "public-two", bundle: { refunded: "250000000" } },
    });
    expect(await db.take()).toBeNull();
    advance(86400);
    expect(await db.purge()).toBe(1);
    expect(await db.purge()).toBe(0);
    expect(await db.getReceipt("public-one")).toEqual({ paid: "750000000" });
    expect(await db.getReceipt("public-two")).toEqual({ refunded: "250000000" });
  },
  { sessionSeconds: 120 },
);

scenario("T04 · conflicting receipt rolls back the state, event and operation as a unit", async (db) => {
  const { actor } = await db.createSession();
  const operation = await db.enqueue(actor, start);
  const job = await lease(db);
  const receipt = { publicId: "collision", bundle: { revision: 1 } };
  await db.complete(job.lease, { state: { before: true }, receipt });
  const next = await db.enqueue(actor, {
    kind: "finish",
    runId: operation.runId,
    key: "finish-it",
    input: {},
  });
  const second = await lease(db);
  await code(
    db.complete(second.lease, {
      state: { before: false },
      events: [{ type: "should-rollback" }],
      receipt,
    }),
    "ALREADY_APPLIED",
  );
  expect((await db.getOperation(actor, next.operationId)).status).toBe("running");
  expect((await db.getRun(actor, operation.runId)).state).toEqual({ before: true });
  expect(await db.getEvents(actor, operation.runId)).toEqual([]);
  await db.fail(second.lease, "ALREADY_APPLIED");
});

scenario(
  "T13 · verify a principal, invalidate previous session, and return to the verified workspace",
  async (db) => {
    const initial = await db.createSession();
    const first = await db.upgradeSession(initial.actor, owner);
    expect(first.actor.workspaceId).toBe(initial.actor.workspaceId);
    expect(first.token).not.toBe(initial.token);
    expect(await db.getSession(initial.token)).toBeNull();
    await code(db.listRuns(initial.actor), "NO_SESSION");
    await code(db.enqueue(first.actor, start), "NOT_AUTHORIZED");
    const approval = {
      owner,
      nonce: "1".repeat(64),
      expires: db.now() + 60,
      func: "YQ==",
      auth: ["YQ=="] as [string],
    };
    const command = { ...start, input: { ...start.input, approval } };
    await code(
      db.enqueue(first.actor, {
        ...start,
        input: { ...start.input, approval: { ...approval, owner: secondOwner } },
      }),
      "NOT_AUTHORIZED",
    );
    await code(
      db.enqueue(first.actor, {
        ...start,
        input: { ...start.input, approval: { ...approval, expires: db.now() } },
      }),
      "EXPIRED",
    );
    const operation = await db.enqueue(first.actor, command);
    await code(db.enqueue(first.actor, { ...command, key: "reuse-approval" }), "ALREADY_APPLIED");
    const other = await db.createSession();
    const recovered = await db.upgradeSession(other.actor, owner);
    expect((await db.getOperation(recovered.actor, operation.operationId)).runId).toBe(operation.runId);
    await db.revokeSessions(owner);
    expect(await db.getSession(first.token)).toBeNull();
    expect(await db.getSession(recovered.token)).toBeNull();
    const last = await db.createSession();
    const fresh = await db.upgradeSession(last.actor, secondOwner);
    expect(await db.listRuns(fresh.actor)).toHaveLength(0);
  },
);

scenario(
  "T21 · concurrent caps cannot be oversubscribed and failed starts release their slot",
  async (db) => {
    const { actor } = await db.createSession();
    const other = await db.createSession();
    const all = await Promise.allSettled([actor, other.actor].map((a) => db.enqueue(a, start)));
    expect(all.filter((item) => item.status === "fulfilled")).toHaveLength(1);
    const first = await lease(db);
    await db.fail(first.lease, "EXPIRED");
    const op = await db.enqueue(actor, { ...start, key: "fresh-key" });
    expect(op.status).toBe("queued");
  },
  { limits: { activeGlobal: 1 } },
);

scenario(
  "T11 · duplicate event ingestion and stale cursor cannot replay or corrupt the projection",
  async (db) => {
    const one = { identity: "contract/tx/1", payload: { message: privateNote } };
    expect(await db.getCursor("core")).toBeNull();
    expect(await db.commitPage("core", null, "a", [one, one])).toBe(1);
    await code(db.commitPage("core", null, "c", [one]), "STALE_REVISION");
    expect(await db.commitPage("core", "a", "b", [one])).toBe(0);
    expect(await db.getCursor("core")).toBe("b");
    expect(await db.readRecord("core", one.identity)).toEqual(one.payload);
  },
);

test("T20 / T22 · private evidence survives a full process reopen but cannot appear in cleartext on disk", async () => {
  const dir = mkdtempSync(join(tmpdir(), "steed-local-"));
  const sqlitePath = join(dir, "test.sqlite");
  try {
    const first = await openStore({ sqlitePath });
    const session = await first.createSession();
    const queued = await first.enqueue(session.actor, start);
    const job = await lease(first);
    await first.complete(job.lease, {
      state: { privateNote },
      events: [{ type: "note", payload: privateNote }],
    });
    await first.close();
    expect(statSync(sqlitePath + ".key").mode & 0o777).toBe(0o600);
    const raw = new Database(sqlitePath, { readonly: true });
    for (const table of ["steed_run", "steed_operation", "steed_session", "steed_event"]) {
      const rows = JSON.stringify(raw.query("SELECT * FROM " + table).all());
      expect(rows).not.toContain(privateNote);
      expect(rows).not.toContain(session.token);
      expect(rows).not.toContain(session.view.csrfToken);
    }
    raw.close();
    await expect(
      openStore({ sqlitePath, encryptionKey: crypto.getRandomValues(new Uint8Array(32)) }),
    ).rejects.toThrow("does not match");
    const restored = await openStore({ sqlitePath });
    try {
      expect((await restored.getRun(session.actor, queued.runId)).state).toEqual({ privateNote });
      expect((await restored.enqueue(session.actor, start)).status).toBe("succeeded");
    } finally {
      await restored.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

scenario(
  "An unattended mission reaches handoff once, then refunds on its own deadline",
  async (db, advance) => {
    const { actor } = await db.createSession();
    const op = await db.enqueue(actor, start);
    const first = await lease(db, op.operationId);
    await db.complete(first.lease, {
      state: { started: true },
      finishAt: db.now() + 18,
      closeAt: db.now() + 900,
    });
    advance(17);
    expect(await db.take()).toBeNull();
    advance(1);
    const finish = await lease(db);
    expect(finish.context.kind).toBe("finish");
    expect(finish.context.runId).toBe(op.runId);
    expect(await db.take()).toBeNull();
    await db.complete(finish.lease, { state: { finished: true } });
    advance(880);
    expect(await db.take()).toBeNull();
    advance(2);
    const close = await lease(db);
    expect(close.context.kind).toBe("close");
    await db.complete(close.lease, { state: { returned: true }, terminal: true });
    expect(await db.take()).toBeNull();
  },
);

scenario(
  "T20 · only an expired confirmed approval with no transmitted funding can release a failed start",
  async (db, advance) => {
    const session = await db.createSession();
    const { actor } = await db.upgradeSession(session.actor, owner);
    const signed = {
      owner,
      nonce: "2".repeat(64),
      expires: db.now() + 120,
      func: "YQ==",
      auth: ["YQ=="] as [string],
    };
    const op = await db.enqueue(actor, { ...start, input: { ...start.input, approval: signed } });
    const grant = { ...effect, name: `core.${"3".repeat(64)}.approve` };
    const fund = { ...effect, name: `core.${"3".repeat(64)}.fund` };
    const first = await lease(db, op.operationId);
    const effects = first.context.effects;
    await effects.reserve(grant);
    await effects.prepare(grant, attempt);
    await effects.beginBroadcast(grant);
    await effects.settle(grant, "confirmed", { hash: "verified-approval" });
    await effects.reserve(fund);
    const draft = { ...attempt, reference: "private-funding-attempt" };
    await effects.prepare(fund, draft);
    expect((await db.fail(first.lease, "EXPIRED")).status).toBe("pending");
    advance(121);
    const next = await lease(db, op.operationId);
    await code(effects.progress!(), "STALE_REVISION");
    const observed = await next.context.effects.progress!();
    expect(observed).toEqual([
      { name: grant.name, phase: "confirmed", result: { hash: "verified-approval" } },
      { name: fund.name, phase: "prepared" },
    ]);
    expect(JSON.stringify(observed)).not.toContain(privateNote);
    expect((await db.fail(next.lease, "EXPIRED")).status).toBe("failed");
    expect((await db.getRun(actor, op.runId)).terminal).toBeTrue();
    const nextApproval = { ...signed, nonce: "4".repeat(64), expires: db.now() + 60 };
    const started = await db.enqueue(actor, {
      ...start,
      key: "resume-new-mandate",
      input: { ...start.input, approval: nextApproval },
    });
    const another = await lease(db, started.operationId);
    const payer = another.context.effects;
    for (const item of [grant, fund]) {
      await payer.reserve(item);
      await payer.prepare(item, { ...attempt, reference: crypto.randomUUID() });
      await payer.beginBroadcast(item);
      if (item === grant) await payer.settle(item, "confirmed", { hash: "second-approval" });
    }
    advance(61);
    const pending = await lease(db, started.operationId);
    expect((await db.fail(pending.lease, "EXPIRED")).status).toBe("pending");
    expect((await db.getRun(actor, started.runId)).terminal).toBeFalse();
  },
);

scenario(
  "T20 · atomic recovery retires only unsent work and cannot erase a broadcast",
  async (db, advance) => {
    const { actor } = await db.createSession();
    const op = await db.enqueue(actor, { ...start, input: { kind: "payments" } });
    const first = await lease(db, op.operationId);
    await db.complete(first.lease, { state: { records: 0 }, closeAt: db.now() + 30 });
    const cmd = await db.enqueue(actor, {
      kind: "finish",
      runId: op.runId,
      key: "close-prefix",
      input: {},
    });
    const work = await lease(db, cmd.operationId);
    const prep = work.context.effects;
    const pending = { ...effect, name: "payout.01", source: "worker" };
    const report = { ...effect, name: "report.v1", source: "report-buyer" };
    for (const item of [pending, report]) {
      await prep.reserve(item);
      await prep.prepare(item, { ...attempt, reference: crypto.randomUUID() });
    }
    await prep.beginBroadcast(pending);
    await code(db.complete(work.lease, { state: {}, abandonUnsent: [report.name] }), "NOT_AUTHORIZED");
    advance(db.leaseSeconds + 35);
    const resumed = await lease(db, cmd.operationId);
    await code(
      db.complete(resumed.lease, { state: {}, abandonUnsent: [report.name, pending.name] }),
      "PENDING_CHAIN",
    );
    const journal = resumed.context.effects;
    expect((await journal.progress!()).map(({ phase }) => phase)).toEqual(["broadcast", "prepared"]);
    await journal.settle(pending, "confirmed", { hash: "payout-1" });
    await db.complete(resumed.lease, { state: { records: 1 }, abandonUnsent: [report.name] });
    const close = await lease(db);
    expect(close.context.kind).toBe("close");
    expect(close.context.current).toEqual({ records: 1 });
    expect((await close.context.effects.reserve(report)).phase).toBe("reserved");
    expect((await close.context.effects.reserve(pending)).phase).toBe("confirmed");
  },
);

scenario(
  "T20 · a rejected refund frees its slot while its exact transaction hash stays reserved",
  async (db, advance) => {
    const { actor } = await db.createSession();
    const opening = await db.enqueue(actor, start);
    const active = await lease(db, opening.operationId);
    await db.complete(active.lease, { state: { held: 25 }, closeAt: db.now() + 1 });
    advance(2);
    const close = await lease(db);
    const intent = { ...effect, name: `core.${"9".repeat(64)}.close` };
    const first = { ...attempt, reference: "a".repeat(64) };
    const submitting = close.context.effects;
    await submitting.reserve(intent);
    await submitting.prepare(intent, first);
    await submitting.beginBroadcast(intent);
    await submitting.settle(intent, "rejected", { hash: first.reference, reason: "txBadSeq" });
    expect((await db.fail(close.lease, "PROCESSING_FAILED")).status).toBe("failed");
    expect(await db.take()).toBeNull();
    advance(31);
    const retry = await lease(db);
    const journal = retry.context.effects;
    expect(retry.context.kind).toBe("close");
    expect(
      (await journal.reserve({ ...intent, name: `${intent.name}.${close.lease.operationId}` })).result,
    ).toEqual({ hash: first.reference, reason: "txBadSeq" });
    expect((await journal.reserve(intent)).phase).toBe("reserved");
    await code(journal.prepare(intent, first), "ALREADY_APPLIED");
    await journal.prepare(intent, { ...first, reference: "b".repeat(64) });
    expect(await journal.beginBroadcast(intent)).toBeTrue();
  },
);
