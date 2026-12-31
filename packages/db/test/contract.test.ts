import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  openStore,
  type PaymentProgress,
  type ServiceError,
  type Store,
  type StoreOptions,
} from "../src/index.ts";
import { vault } from "../src/private.ts";
import { testDatabase } from "./database.ts";

const owner = "G" + "A".repeat(55);
const secondOwner = "C" + "B".repeat(55);
const start = { kind: "start", input: { kind: "mission" }, key: "new-flight" } as const;
const privateNote = "private-fixture-c5bc9923eb";
const effect = { name: "charge.v1", fingerprint: "scope/price/asset", source: "payer-a" };
const attempt = { reference: "opaque-operation", validUntil: 1_900_000_000, material: privateNote };
const route = {
  address: "CDEG76MOE44XJSM7TTW73JUEZG4MEPWFZBX3A4HPDPOWXUBS3J263CW2",
  wasmHash: "0a".repeat(32),
  policyHash: "ab".repeat(32),
};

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
  "T20 · only the first accepted start selects the sponsor route across leases and retries",
  async (db, advance) => {
    const { actor } = await db.createSession();
    const choice = { ...route };
    const submitting = db.enqueue(actor, start, choice);
    choice.policyHash = "df".repeat(32);
    const first = await submitting;
    expect(await db.enqueue(actor, start)).toEqual(first);
    expect(await db.enqueue(actor, start, choice)).toEqual(first);
    expect(await db.findStart(actor, start.key)).toEqual(first);
    expect(JSON.stringify(first)).not.toContain(route.policyHash);
    await code(
      db.enqueue(actor, { ...start, input: { kind: "payments" } }, route),
      "IDEMPOTENCY_CONFLICT",
    );
    const take = await lease(db);
    expect(take.context.input).toEqual(start.input);
    expect(take.context.fundingRoute).toEqual(route);
    advance(db.leaseSeconds);
    const retry = await lease(db, first.operationId);
    expect(retry.context.fundingRoute).toEqual(route);
    await db.complete(retry.lease, { state: {}, closeAt: db.now() + 1 });
    advance(1);
    const refund = await lease(db);
    expect(refund.context.kind).toBe("close");
    expect(refund.context.fundingRoute).toBeUndefined();
    await db.complete(refund.lease, { state: {}, terminal: true });
    const direct = { ...start, key: "original-direct" };
    const legacy = await db.enqueue(actor, direct);
    expect(await db.enqueue(actor, direct, route)).toEqual(legacy);
    expect((await lease(db)).context.fundingRoute).toBeNull();
  },
  { network: "testnet" },
);

test("T20 · pre-upgrade workers can read direct starts but cannot decode pinned ones as direct", async () => {
  const dir = mkdtempSync(join(tmpdir(), "steed-start-"));
  const options = {
    sqlitePath: join(dir, "store.sqlite"),
    encryptionKey: crypto.getRandomValues(new Uint8Array(32)),
    network: "testnet" as const,
    epoch: crypto.randomUUID(),
  };
  try {
    const db = await openStore(options);
    const { actor } = await db.createSession();
    const direct = await db.enqueue(actor, start);
    const pinned = await db.enqueue(actor, { ...start, key: "queued-by-new-api" }, route);
    await db.close();
    const raw = new Database(options.sqlitePath, { readonly: true });
    const read = raw.query<{ input_box: string }, [string]>(
      "SELECT input_box FROM steed_operation WHERE id = ?",
    );
    const encrypted = read.get(pinned.operationId)!.input_box;
    const old = vault(options.encryptionKey, options.epoch);
    expect(old.open("input", direct.operationId, read.get(direct.operationId)!.input_box)).toEqual(
      start.input,
    );
    expect(encrypted).not.toContain(route.policyHash);
    expect(() => old.open("input", pinned.operationId, encrypted)).toThrow();
    expect(() =>
      old.open("input", pinned.operationId, encrypted.slice(encrypted.indexOf(":") + 1)),
    ).toThrow();
    raw.close();
    const restored = await openStore(options);
    try {
      expect((await lease(restored, pinned.operationId)).context.fundingRoute).toEqual(route);
      expect((await lease(restored, direct.operationId)).context.fundingRoute).toBeNull();
    } finally {
      await restored.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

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

for (const phase of ["reserved", "prepared", "broadcast"] as const) {
  scenario(
    `T20 / T21 · sponsor pause after approval, funding ${phase}`,
    async (db, advance) => {
      const session = await db.createSession();
      const { actor } = await db.upgradeSession(session.actor, owner);
      const approval = {
        owner,
        nonce: "2d".repeat(32),
        expires: db.now() + 120,
        func: "YQ==",
        auth: ["YQ=="] as [string],
      };
      const op = await db.enqueue(actor, { ...start, input: { ...start.input, approval } }, route);
      const job = await lease(db, op.operationId);
      const effects = job.context.effects;
      const id = "3".repeat(64);
      const grant = { ...effect, name: `core.${id}.approve`, source: "relay" };
      const fund = { ...effect, name: `core.${id}.fund` };
      await effects.reserve(grant);
      await effects.prepare(grant, attempt);
      await effects.beginBroadcast(grant);
      await effects.settle(grant, "confirmed", {});
      await effects.reserve(fund);
      if (phase !== "reserved") await effects.prepare(fund, { ...attempt, reference: "fund-attempt" });
      if (phase === "broadcast") await effects.beginBroadcast(fund);
      expect((await db.fail(job.lease, "SPONSOR_PAUSED")).status).toBe("pending");
      const guest = await db.createSession();
      const other = await db.enqueue(guest.actor, start);
      const newJob = await lease(db, other.operationId);
      const next = newJob.context.effects.reserve(effect);
      if (phase === "reserved") expect((await next).phase).toBe("reserved");
      else await code(next, "OPERATION_PENDING");
      await db.fail(newJob.lease, "EXPIRED");
      advance(121);
      const resumed = await lease(db, op.operationId);
      expect(resumed.context.fundingRoute).toEqual(route);
      expect((await db.fail(resumed.lease, "EXPIRED")).status).toBe(
        phase === "broadcast" ? "pending" : "failed",
      );
    },
    { network: "testnet" },
  );
}

scenario(
  "T20 · only an expired confirmed approval with no transmitted funding can release a failed start",
  async (db, advance) => {
    const session = await db.createSession();
    const { actor } = await db.upgradeSession(session.actor, owner);
    const signed = {
      owner,
      nonce: "2d".repeat(32),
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

for (const [kind, method] of [
  ["close", "close"],
  ["finish", "close"],
  ["close", "claim.0"],
] as const) {
  scenario(
    `T20 · only an exact live lease can retire an unused refund (${kind} / ${method})`,
    async (db, advance) => {
      const { actor } = await db.createSession();
      const { runId, operationId } = await db.enqueue(actor, start);
      const first = await lease(db, operationId);
      const deadline = db.now() + 25;
      await db.complete(first.lease, { state: { held: 100 }, closeAt: deadline });
      // Inject an early attempt to check the journal's independent filing guard.
      const command = { kind, runId, key: "manual-close", input: {} };
      const op = await db.enqueue(actor, command);
      const job = await lease(db, op.operationId);
      const journal = job.context.effects;
      const intent = { ...effect, name: `core.${"8".repeat(64)}.${method}` };
      const hash = "7".repeat(64);
      const original = { reference: hash, material: "test-only", validUntil: deadline + 1 };
      await journal.reserve(intent);
      await journal.prepare(intent, original);
      await journal.beginBroadcast(intent);
      const marker = { hash, reason: "EXPIRED_UNUSED_SEQUENCE", createdAt: deadline + 2, ledger: 782 };
      advance(15);
      await code(
        journal.settle(intent, "rejected", { ...marker, createdAt: db.now() }),
        "PENDING_CHAIN",
      );
      advance(12);
      if (kind !== "close" || method !== "close") {
        await code(journal.settle(intent, "rejected", marker), "PENDING_CHAIN");
        expect((await journal.reserve(intent)).attempt).toEqual(original);
        expect((await db.fail(job.lease, "PROCESSING_FAILED")).status).toBe("pending");
        return;
      }
      for (const wrong of [
        { hash: "9".repeat(64) },
        { createdAt: original.validUntil },
        { createdAt: deadline - 1 },
        { createdAt: db.now() + 1 },
        { createdAt: String(deadline + 1) },
        { ledger: 0 },
        { ledger: 100.5 },
        { ledger: 0x1_0000_0000 },
        { reason: "NOT_FOUND" },
        { reason: "txSuccess" },
        { reason: "txFailed", hash: "a".repeat(64) },
      ]) {
        await code(journal.settle(intent, "rejected", { ...marker, ...wrong }), "PENDING_CHAIN");
      }
      await code(journal.settle(intent, "confirmed", marker), "PENDING_CHAIN");
      expect((await journal.reserve(intent)).attempt).toEqual(original);
      advance(db.leaseSeconds);
      const fresh = await lease(db, op.operationId);
      await code(journal.settle(intent, "rejected", marker), "STALE_REVISION");
      await code(db.fail(job.lease, "PROCESSING_FAILED"), "STALE_REVISION");
      expect((await fresh.context.effects.reserve(intent)).phase).toBe("broadcast");
      // A matching transaction failure is still archived on its existing path.
      await fresh.context.effects.settle(intent, "rejected", { hash, reason: "txFailed" });
      const failed = await db.fail(fresh.lease, "PROCESSING_FAILED");
      expect(await db.enqueue(actor, command)).toEqual(failed);
      advance(30);
      const following = await lease(db);
      expect(following.context.kind).toBe("close");
      expect(following.lease.operationId).not.toBe(op.operationId);
      const archived = { ...intent, name: `${intent.name}.${op.operationId}` };
      expect((await following.context.effects.reserve(archived)).result).toEqual({
        hash,
        reason: "txFailed",
      });
      expect((await following.context.effects.reserve(intent)).phase).toBe("reserved");
    },
    { network: "testnet" },
  );
}

const report = { name: "report.v1", fingerprint: "fixed-report", source: "service-buyer" };
const reportReference = `report:${"c".repeat(64)}`;

async function pendingReport(
  db: Store,
  options: {
    kind?: "mission" | "payments";
    name?: string;
    action?: "finish" | "close";
    prepared?: boolean;
  } = {},
) {
  const { actor } = await db.createSession();
  const { runId, operationId } = await db.enqueue(actor, {
    ...start,
    input: { kind: options.kind ?? "payments" },
  });
  const initial = await lease(db, operationId);
  const closeAt = db.now() + 60;
  await db.complete(initial.lease, { state: { records: 0 }, closeAt });
  const op = await db.enqueue(actor, {
    kind: options.action ?? "finish",
    runId,
    key: "start-report",
    input: {},
  });
  const job = await lease(db, op.operationId);
  const effects = job.context.effects;
  const effect = { ...report, name: options.name ?? report.name };
  const signed = { reference: reportReference, validUntil: closeAt, material: privateNote };
  await effects.reserve(effect);
  await effects.prepare(effect, signed);
  if (!options.prepared) expect(await effects.beginBroadcast(effect)).toBeTrue();
  const observation = {
    reference: reportReference,
    validUntil: closeAt,
    signatureExpirationLedger: 640,
    observedLedger: 641,
    observedAt: closeAt + 1,
  };
  const completion = {
    state: { records: 3 },
    closeAt,
    finishAt: null,
    quarantineReport: observation,
  };
  return { actor, runId, job, effect, signed, completion };
}

scenario(
  "T19 / T20 · a late report never releases a pending principal or settlement lock",
  async (db, advance) => {
    const { actor, job, runId, completion, effect, signed } = await pendingReport(db);
    const { operationId } = job.lease;
    await code(db.complete(job.lease, completion), "NOT_AUTHORIZED");
    const principal = {
      name: `core.${"a".repeat(64)}.pay_once.2`,
      source: "recipient-signer",
      fingerprint: "third",
    };
    const settlement = {
      name: `core.${"a".repeat(64)}.claim`,
      source: "settlement-signer",
      fingerprint: "first",
    };
    for (const protectedEffect of [principal, settlement]) {
      await job.context.effects.reserve(protectedEffect);
      await job.context.effects.prepare(protectedEffect, { ...attempt, reference: crypto.randomUUID() });
      await job.context.effects.beginBroadcast(protectedEffect);
    }
    advance(60);
    const work = await lease(db, operationId);
    await code(db.complete(job.lease, completion), "STALE_REVISION");
    await code(db.complete(work.lease, completion), "PENDING_CHAIN");
    advance(1);
    const other = await db.enqueue(actor, {
      ...start,
      key: "another-case",
      input: { kind: "payments" },
    });
    const next = await lease(db, other.operationId);
    const buyer = next.context.effects;
    for (const locked of [principal, settlement, effect])
      await code(buyer.reserve(locked), "OPERATION_PENDING");
    for (const protectedEffect of [principal, settlement]) {
      // A failed commit must roll back the quarantine as well, including the source lane.
      await code(db.complete(work.lease, completion), "PENDING_CHAIN");
      expect(await db.quarantinedReport(runId)).toBeNull();
      await code(buyer.reserve(effect), "OPERATION_PENDING");
      await work.context.effects.settle(protectedEffect, "confirmed", { hash: "fixed" });
    }
    for (const invalid of [
      { reference: `report:${"d".repeat(64)}` },
      { observedAt: db.now() - 1 },
      { observedAt: db.now() + 1 },
      { observedLedger: 640 },
      { observedLedger: 0x1_0000_0000 },
      { signatureExpirationLedger: 0 },
      { validUntil: db.now() - 2 },
    ]) {
      await code(
        db.complete(work.lease, {
          ...completion,
          quarantineReport: { ...completion.quarantineReport, ...invalid },
        }),
        "PENDING_CHAIN",
      );
    }
    await code(db.complete(work.lease, { ...completion, closeAt: db.now() - 2 }), "PENDING_CHAIN");
    await code(db.complete(work.lease, { ...completion, terminal: true }), "NOT_AUTHORIZED");
    expect((await work.context.effects.reserve(effect)).attempt).toEqual(signed);
    await db.complete(work.lease, completion);
    const observed = await db.quarantinedReport(runId);
    expect(observed).toEqual({ ...completion.quarantineReport, operationId, quarantinedAt: db.now() });
    expect(JSON.stringify(observed)).not.toContain(privateNote);
    // The old effect remains unavailable from a later operation on the same run.
    const close = await lease(db);
    expect(close.context.kind).toBe("close");
    await code(close.context.effects.reserve(effect), "PENDING_CHAIN");
    await code(close.context.effects.beginBroadcast(effect), "PENDING_CHAIN");
    await db.complete(close.lease, { state: { closed: true }, terminal: true });
    // A fresh case can use this buyer with a distinct credential. The old auth ID stays unique.
    expect((await buyer.reserve(effect)).phase).toBe("reserved");
    await code(buyer.prepare(effect, { ...signed, validUntil: db.now() + 60 }), "ALREADY_APPLIED");
    await buyer.prepare(effect, {
      ...signed,
      reference: `report:${"e".repeat(64)}`,
      validUntil: db.now() + 60,
    });
    expect(await buyer.beginBroadcast(effect)).toBeTrue();
    expect(await buyer.beginBroadcast(effect)).toBeFalse();
    await buyer.settle(effect, "confirmed", { hash: "independent" });
    await db.complete(next.lease, { state: {}, terminal: true });
    advance(86401);
    expect(await db.purge()).toBe(2);
    expect(await db.quarantinedReport(runId)).toEqual(observed);
  },
  { network: "testnet" },
);

for (const [reason, options] of [
  ["mission", { kind: "mission" }],
  ["other service", { name: "report.v2" }],
  ["non-report transfer", { name: `core.${"a".repeat(64)}.pay_once.1` }],
  ["close operation", { action: "close" }],
  ["never broadcast", { prepared: true }],
] as const) {
  scenario(
    `T19 · quarantine rejects ${reason}`,
    async (db, advance) => {
      const { runId, job, completion, effect, signed } = await pendingReport(db, options);
      advance(61);
      const resumed = await lease(db, job.lease.operationId);
      await code(db.complete(resumed.lease, completion), "PENDING_CHAIN");
      expect(await db.quarantinedReport(runId)).toBeNull();
      expect((await resumed.context.effects.reserve(effect)).attempt).toEqual(signed);
    },
    { network: "testnet" },
  );
}

test("T20 · quarantine keeps the original encrypted broadcast across reopen and private-data expiry", async () => {
  const dir = mkdtempSync(join(tmpdir(), "steed-unknown-charge-"));
  const sqlitePath = join(dir, "recovery.sqlite");
  let now = 1_800_000_000;
  const options: StoreOptions = {
    sqlitePath,
    clock: () => now,
    network: "testnet",
    epoch: crypto.randomUUID(),
    encryptionKey: crypto.getRandomValues(new Uint8Array(32)),
  };
  const inspect = () => {
    const file = new Database(sqlitePath, { readonly: true });
    try {
      return file
        .query(
          "SELECT phase, reference, attempt_box, result_box, report_quarantine_box FROM steed_effect WHERE name = 'report.v1'",
        )
        .get() as {
        phase: string;
        reference: string;
        attempt_box: string;
        result_box: string | null;
        report_quarantine_box: string | null;
      };
    } finally {
      file.close();
    }
  };
  let db = await openStore(options);
  try {
    const { runId, job, completion } = await pendingReport(db);
    const original = inspect();
    expect(original.phase).toBe("broadcast");
    expect(original.attempt_box).not.toContain(privateNote);
    expect(original.report_quarantine_box).toBeNull();
    await db.close();
    now += 61;
    db = await openStore(options);
    const work = await lease(db, job.lease.operationId);
    await db.complete(work.lease, completion);
    const close = await lease(db);
    await db.complete(close.lease, { state: { closed: true }, terminal: true });
    now += 86401;
    expect(await db.purge()).toBe(1);
    await db.close();
    db = await openStore(options);
    expect((await db.quarantinedReport(runId))?.reference).toEqual(reportReference);
    const saved = inspect();
    expect(saved).toMatchObject({ ...original, report_quarantine_box: expect.any(String) });
    expect(saved.result_box).toBeNull();
    expect(saved.report_quarantine_box).not.toContain(reportReference);
  } finally {
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

const ticket = (index: number) => ({
  name: `core.${"e".repeat(64)}.pay_once.${index}`,
  source: "testnet-agent",
  fingerprint: `sealed-intent-${index}`,
});

scenario(
  "T19 / T20 · a payment poll reads only confirmed tickets across retries and repair",
  async (db, advance) => {
    const { actor } = await db.createSession();
    const { runId, operationId } = await db.enqueue(actor, {
      ...start,
      input: { kind: "payments" },
    });
    const read = async () => {
      const detail = await db.getRun(actor, runId);
      expect(detail).not.toHaveProperty("settling");
      return detail.progress;
    };
    const first = await lease(db, operationId);
    const state = { transfers: [0, 1, 2, 3], report: "confirmed" };
    await db.complete(first.lease, { state, finishAt: db.now() + 1 });
    expect(await read()).toBeUndefined();
    advance(1);
    const finish = await db.readyOperation(actor, runId);
    if (!finish) throw new Error("Missing scheduled finish");
    const queued: PaymentProgress = {
      action: "finish",
      status: "queued",
      transfers: [],
      report: "awaiting",
    };
    expect(await read()).toEqual(queued);
    const job = await lease(db, finish);
    const running: PaymentProgress = { ...queued, status: "running" };
    const journal = job.context.effects;
    const signed = () => ({ ...attempt, reference: crypto.randomUUID() });
    await journal.reserve(ticket(2));
    await journal.prepare(ticket(2), signed());
    expect(await read()).toEqual(running);
    await journal.beginBroadcast(ticket(2));
    expect(await read()).toEqual(running);
    await code(db.complete(job.lease, { state }), "PENDING_CHAIN");
    await code(journal.reserve(ticket(1)), "OPERATION_PENDING");
    await journal.settle(ticket(2), "confirmed", { privateNote });
    await journal.settle(ticket(2), "confirmed", { privateNote });
    expect(await read()).toEqual({ ...running, transfers: [2] });
    for (const item of [
      ticket(0),
      ticket(4),
      { ...ticket(1), name: "core.short.pay_once.1" },
      { ...ticket(1), name: `${ticket(1).name}.suffix` },
      { ...ticket(1), name: ticket(1).name.replace("_", "x") },
      { ...ticket(1), name: ticket(1).name.replace("pay_once", "observe") },
      { ...ticket(1), name: ticket(1).name.replace("e".repeat(64), "g".repeat(64)) },
    ]) {
      await journal.reserve(item);
      await journal.prepare(item, signed());
      await journal.beginBroadcast(item);
      await journal.settle(item, "confirmed", { privateNote });
    }
    await journal.reserve(ticket(1));
    await journal.prepare(ticket(1), signed());
    await journal.beginBroadcast(ticket(1));
    const pending: PaymentProgress = { ...running, status: "pending", transfers: [0, 2] };
    advance(db.leaseSeconds);
    expect(await read()).toEqual(pending);
    await code(journal.settle(ticket(1), "confirmed", {}), "STALE_REVISION");
    const retry = await lease(db, finish);
    expect(await read()).toEqual({ ...pending, status: "running" });
    const replay = retry.context.effects;
    await replay.settle(ticket(1), "confirmed", { privateNote });
    const paid = { ...running, transfers: [0, 1, 2] };
    await replay.reserve(report);
    await replay.prepare(report, signed());
    expect(await read()).toEqual(paid);
    await replay.beginBroadcast(report);
    const checking: PaymentProgress = { ...paid, report: "confirming" };
    expect(await read()).toEqual(checking);
    await db.fail(retry.lease, "PENDING_CHAIN");
    expect(await read()).toEqual({ ...checking, status: "pending" });
    expect(await db.readyOperation(actor, runId)).toBeNull();
    advance(4);
    const final = await lease(db, finish);
    await final.context.effects.settle(report, "confirmed", { privateNote });
    const confirmed: PaymentProgress = { ...paid, report: "confirmed" };
    expect(await read()).toEqual(confirmed);
    await db.complete(final.lease, { state: { count: 3 } });
    expect(await db.getRun(actor, runId)).toMatchObject({ revision: 2, state: { count: 3 } });
    expect(await read()).toBeUndefined();

    const repair = await db.enqueue(actor, { runId, key: "repair-task", kind: "repair", input: {} });
    expect(await read()).toEqual({ ...confirmed, action: "repair", status: "queued" });
    const fix = await lease(db, repair.operationId);
    const updates = fix.context.effects;
    expect((await updates.reserve(report)).phase).toBe("confirmed");
    await updates.reserve(ticket(3));
    await updates.prepare(ticket(3), signed());
    await updates.beginBroadcast(ticket(3));
    expect(await read()).toEqual({ ...confirmed, action: "repair" });
    await updates.settle(ticket(3), "confirmed", { privateNote });
    expect(await read()).toEqual({ ...confirmed, action: "repair", transfers: [0, 1, 2, 3] });
    await db.complete(fix.lease, { state: { count: 4 } });
    expect(await read()).toBeUndefined();
    expect(await db.getRun(actor, runId)).toMatchObject({ revision: 3, state: { count: 4 } });
  },
  { network: "testnet" },
);

scenario(
  "T12 / T19 · blocked and rejected effects grant no progress and no read authority",
  async (db, advance) => {
    const { actor, runId, job, effect } = await pendingReport(db, { name: ticket(0).name });
    const outsider = await db.createSession();
    const second = await db.enqueue(actor, {
      ...start,
      key: "second-payment",
      input: { kind: "payments" },
    });
    const newer = await lease(db, second.operationId);
    await db.complete(newer.lease, { state: {} });
    const scope = await db.enqueue(actor, {
      kind: "check-scope",
      key: "check-ownership",
      runId: second.runId,
      input: {},
    });
    const check = await lease(db, scope.operationId);
    expect((await db.getRun(actor, second.runId)).progress).toBeUndefined();
    await db.complete(check.lease, { state: {} });
    const next = await db.enqueue(actor, {
      kind: "finish",
      key: "next-finish",
      runId: second.runId,
      input: {},
    });
    const busy = await lease(db, next.operationId);
    await code(busy.context.effects.reserve(effect), "OPERATION_PENDING");
    await db.fail(busy.lease, "OPERATION_PENDING");
    await job.context.effects.settle(effect, "rejected", { privateNote });
    expect((await db.getRun(actor, runId)).progress?.transfers).toEqual([]);
    expect((await db.getRun(actor, second.runId)).progress).toEqual({
      action: "finish",
      status: "pending",
      transfers: [],
      report: "awaiting",
    });
    expect((await db.listRuns(actor)).every((row) => !("progress" in row))).toBeTrue();
    await code(db.getRun(outsider.actor, runId), "NOT_FOUND");
    await db.fail(job.lease, "PROCESSING_FAILED");
    expect((await db.getRun(actor, runId)).progress).toBeUndefined();
    advance(3600);
    await code(db.getRun(actor, second.runId), "NO_SESSION");
  },
  { network: "testnet" },
);

for (const [network, kind] of [
  ["local", "payments"],
  ["testnet", "mission"],
] as const) {
  scenario(
    `T12 · no live payment progress for ${network} ${kind}`,
    async (db) => {
      const { actor, runId, job, effect } = await pendingReport(db, { kind, name: ticket(1).name });
      await job.context.effects.settle(effect, "confirmed", { privateNote });
      expect(await db.getRun(actor, runId)).not.toHaveProperty("progress");
    },
    { network },
  );
}

for (const network of ["testnet", "local"] as const) {
  scenario(
    `T12 / T20 · ${network} scheduled handoff and refund hints follow the active lease and disappear at commit`,
    async (db, advance) => {
      const { actor } = await db.createSession();
      const other = await db.createSession();
      const { runId, operationId } = await db.enqueue(actor, start);
      await db.complete((await lease(db, operationId)).lease, {
        state: { phase: "flight" },
        finishAt: db.now() + 1,
        closeAt: db.now() + 300,
      });
      for (const settling of ["handoff", "refund"] as const) {
        const before = await db.getRun(actor, runId);
        expect(before).not.toHaveProperty("settling");
        advance(settling === "handoff" ? 1 : 300);
        // A deadline alone does not mean any worker is settling the agreement.
        expect(await db.getRun(actor, runId)).toEqual(before);
        const id = await db.readyOperation(actor, runId);
        if (!id) throw new Error("Expected a scheduled operation");
        const active = network === "testnet" ? { ...before, settling } : before;
        expect(await db.getRun(actor, runId)).toEqual(active);
        const job = await lease(db, id);
        expect(await db.getRun(actor, runId)).toEqual(active);
        expect(await db.listRuns(actor)).toEqual([before]);
        await code(db.getRun(other.actor, runId), "NOT_FOUND");
        advance(db.leaseSeconds);
        expect(await db.getRun(actor, runId)).toEqual(active);
        const retry = await lease(db, id);
        await code(db.complete(job.lease, { state: {} }), "STALE_REVISION");
        expect(await db.getRun(actor, runId)).toEqual(active);
        await db.complete(retry.lease, { state: { phase: settling }, terminal: settling === "refund" });
        const after = await db.getRun(actor, runId);
        expect(after.revision).toBe(before.revision + 1);
        expect(after).not.toHaveProperty("settling");
      }
    },
    { network },
  );
}

scenario(
  "T12 / T22 · expiry hides terminal work from a returning owner even before housekeeping",
  async (db, advance) => {
    const session = await db.createSession();
    const { operationId, runId } = await db.enqueue(session.actor, start);
    const job = await lease(db, operationId);
    expect(await db.getRun(session.actor, runId)).not.toHaveProperty("privateUntil");
    await db.complete(job.lease, {
      state: { privateNote },
      events: [{ type: "private", payload: privateNote }],
      receipt: { publicId: "still-public", bundle: { public: "settled" } },
      terminal: true,
    });
    const initial = await db.upgradeSession(session.actor, owner);
    advance(86_399);
    await code(db.getRun(initial.actor, runId), "NO_SESSION");
    const { actor } = await db.upgradeSession((await db.createSession()).actor, owner);
    const detail = await db.getRun(actor, runId);
    expect(detail.state).toEqual({ privateNote });
    expect(detail.privateUntil).toBe(db.now() + 1);
    expect(await db.listRuns(actor)).toEqual([detail]);
    expect(await db.getEvents(actor, runId)).toHaveLength(1);
    expect((await db.getOperation(actor, operationId)).status).toBe("succeeded");
    expect(await db.findStart(actor, start.key)).toMatchObject({ runId });
    advance(1);
    const hidden = async () => {
      expect(await db.listRuns(actor)).toHaveLength(0);
      expect(await db.findStart(actor, start.key)).toBeNull();
      await code(db.getRun(actor, runId), "NOT_FOUND");
      await code(db.getEvents(actor, runId), "NOT_FOUND");
      await code(db.getOperation(actor, operationId), "NOT_FOUND");
      await code(db.readyOperation(actor, runId), "NOT_FOUND");
      await code(db.enqueue(actor, start), "NOT_FOUND");
      expect(await db.getReceipt("still-public")).toEqual({ public: "settled" });
      expect(await db.getReceipt("still-public", "latest")).toEqual({ public: "settled" });
      expect(await db.take()).toBeNull();
    };
    await hidden();
    expect(await db.purge()).toBe(1);
    await hidden();
    expect(await db.purge()).toBe(0);
  },
  { network: "testnet" },
);

scenario(
  "T20 / T21 · overlapping resume and status checks preserve one leased command after a backoff",
  async (db, advance) => {
    const { actor } = await db.createSession();
    const command = await db.enqueue(actor, start);
    const attempt = await lease(db, command.operationId);
    await db.fail(attempt.lease, "SERVICE_UNAVAILABLE");
    expect((await db.getOperation(actor, command.operationId)).error?.code).toBe("SERVICE_UNAVAILABLE");
    expect(await db.readyOperation(actor, command.runId)).toBeNull();
    advance(2);
    const candidates = await Promise.all(
      Array.from({ length: 4 }, () => db.readyOperation(actor, command.runId)),
    );
    expect(new Set(candidates)).toEqual(new Set([command.operationId]));
    const replays = await Promise.all(candidates.map(() => db.take(command.operationId)));
    const winners = replays.filter((current) => current !== null);
    expect(winners).toHaveLength(1);
    const job = winners[0]!;
    expect(job.context.resuming).toBeTrue();
    const status = { ...command, status: "running" as const };
    await db.setPaused(true);
    const reads = await Promise.all([
      db.getOperation(actor, command.operationId),
      db.findStart(actor, start.key),
      db.enqueue(actor, start),
    ]);
    expect(reads).toEqual([status, status, status]);
    expect(await db.readyOperation(actor, command.runId)).toBeNull();
    advance(db.leaseSeconds);
    const stale = { ...command, status: "pending" as const };
    expect(await db.getOperation(actor, command.operationId)).toEqual(stale);
    expect(await db.findStart(actor, start.key)).toEqual(stale);
    expect(await db.enqueue(actor, start)).toEqual(stale);
    await code(db.complete(job.lease, { state: { stale: true } }), "STALE_REVISION");
    const last = await lease(db, command.operationId);
    await db.complete(last.lease, { state: { complete: true }, terminal: true });
    expect((await db.enqueue(actor, start)).status).toBe("succeeded");
    expect(await db.take()).toBeNull();
  },
  { limits: { commandsPerMinute: 1 } },
);

scenario(
  "T20 / T21 · older unsent starts yield to claims, sent confirmations and due refunds",
  async (db, advance) => {
    const { actor } = await db.createSession();
    const enqueue = (key: string) => db.enqueue(actor, { ...start, key });
    const untouched = await enqueue("oldest-queued-start");
    const retry = await enqueue("older-unsent-retry");
    await db.fail((await lease(db, retry.operationId)).lease, "SERVICE_UNAVAILABLE");
    const payable = await enqueue("ready-for-claim");
    await db.complete((await lease(db, payable.operationId)).lease, { state: { stage: "provable" } });
    const overdue = await enqueue("pending-refund");
    await db.complete((await lease(db, overdue.operationId)).lease, {
      state: { stage: "held" },
      closeAt: db.now() + 4,
    });
    advance(1);
    const sent = await enqueue("confirm-by-hash");
    const first = await lease(db, sent.operationId);
    const journal = first.context.effects;
    await journal.reserve(effect);
    await journal.prepare(effect, attempt);
    expect(await journal.beginBroadcast(effect)).toBeTrue();
    await db.fail(first.lease, "PENDING_CHAIN");
    advance(1);
    const claim = await db.enqueue(actor, {
      kind: "claims",
      key: "timely-claim",
      runId: payable.runId,
      input: {
        revision: 0,
        publicSignals: ["1", "2", "3", "4", "5", "6"],
        proof: { protocol: "groth16", curve: "bn128", pi_a: [], pi_b: [], pi_c: [] },
      },
    });
    advance(2);
    const proof = await lease(db);
    expect(proof.context.operationId).toBe(claim.operationId);
    await db.complete(proof.lease, { state: { stage: "paid" }, terminal: true });
    const recovered = await lease(db);
    expect(recovered.context.operationId).toBe(sent.operationId);
    expect((await recovered.context.effects.reserve(effect)).attempt).toEqual(attempt);
    expect(await recovered.context.effects.beginBroadcast(effect)).toBeFalse();
    await recovered.context.effects.settle(effect, "confirmed", { hash: attempt.reference });
    await db.complete(recovered.lease, { state: { stage: "funded" } });
    const refund = await lease(db);
    expect(refund.context).toMatchObject({ runId: overdue.runId, kind: "close" });
    await db.complete(refund.lease, { state: { stage: "returned" }, terminal: true });
    expect((await lease(db)).context.operationId).toBe(untouched.operationId);
    expect((await lease(db)).context.operationId).toBe(retry.operationId);
  },
  { network: "testnet" },
);

scenario(
  "T21 · steady follow-up work cannot starve the oldest already accepted start after pause",
  async (db, advance) => {
    const { actor } = await db.createSession();
    const oldest = await db.enqueue(actor, start);
    const financed = await db.enqueue(actor, { ...start, key: "prior-agreement" });
    await db.complete((await lease(db, financed.operationId)).lease, { state: { stage: "held" } });
    await db.setPaused(true);
    await code(db.enqueue(actor, { ...start, key: "paused-funding" }), "SPONSOR_PAUSED");
    for (let i = 0; i < 5; i++) {
      advance(1);
      const next = await db.enqueue(actor, {
        kind: "claims",
        key: `next-claim-${i}`,
        runId: financed.runId,
        input: {
          revision: 0,
          publicSignals: ["1", "2", "3", "4", "5", "6"],
          proof: { protocol: "groth16", curve: "bn128", pi_a: [], pi_b: [], pi_c: [] },
        },
      });
      if (i === 4) {
        const admitted = await lease(db);
        expect(admitted.context.operationId).toBe(oldest.operationId);
        await db.complete(admitted.lease, { state: { stage: "funded" } });
      }
      const claim = await lease(db);
      expect(claim.context.operationId).toBe(next.operationId);
      await db.fail(claim.lease, "INVALID_PROOF");
    }
  },
);

scenario(
  "T21 · system finish and exhausted start limits leave the last user command for a claim",
  async (db, advance) => {
    const { actor } = await db.createSession();
    const funded = await db.enqueue(actor, start);
    const job = await lease(db, funded.operationId);
    await db.complete(job.lease, {
      state: { stage: "open" },
      finishAt: db.now() + 1,
      closeAt: db.now() + 20,
    });
    await code(db.enqueue(actor, { ...start, key: "second-start" }), "LIMIT_EXCEEDED");
    await db.setPaused(true);
    advance(1);
    const due = await lease(db);
    expect(due.context.kind).toBe("finish");
    await db.complete(due.lease, { state: { stage: "provable" } });
    const claim = await db.enqueue(actor, {
      kind: "claims",
      key: "claim-earned",
      runId: funded.runId,
      input: {
        revision: 0,
        publicSignals: ["1", "2", "3", "4", "5", "6"],
        proof: { protocol: "groth16", curve: "bn128", pi_a: [], pi_b: [], pi_c: [] },
      },
    });
    const proof = await lease(db, claim.operationId);
    await db.complete(proof.lease, { state: { stage: "held" } });
    await code(
      db.enqueue(actor, { kind: "close", key: "extra-command", runId: funded.runId, input: {} }),
      "LIMIT_EXCEEDED",
    );
    advance(20);
    const close = await lease(db);
    expect(close.context.kind).toBe("close");
    await db.complete(close.lease, { state: { stage: "returned" }, terminal: true });
    expect((await db.getOperation(actor, claim.operationId)).status).toBe("succeeded");
  },
  { limits: { commandsPerMinute: 2, startsPerHour: 1, activePerWorkspace: 1 } },
);

test("T11 · an indexer restart keeps its cursor and duplicate-event boundary without queuing work", async () => {
  const dir = mkdtempSync(join(tmpdir(), "steed-indexer-"));
  const connection = testDatabase();
  const options: StoreOptions = {
    ...(connection.postgresUrl ? connection : { sqlitePath: join(dir, "index.sqlite") }),
    epoch: crypto.randomUUID(),
    encryptionKey: crypto.getRandomValues(new Uint8Array(32)),
    network: "testnet",
  };
  let db = await openStore(options);
  try {
    const event = { identity: "contract/hash/0", payload: { privateNote, count: 3 } };
    expect(await db.commitPage("payments", null, "1", [event])).toBe(1);
    await db.close();
    db = await openStore(options);
    expect(await db.getCursor("payments")).toBe("1");
    expect(await db.commitPage("payments", "1", "2", [event, event])).toBe(0);
    await code(db.commitPage("payments", "1", "3", [event]), "STALE_REVISION");
    expect(await db.getCursor("payments")).toBe("2");
    expect(await db.readRecord("payments", event.identity)).toEqual(event.payload);
    expect(await db.take()).toBeNull();
  } finally {
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
