import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  openStore,
  publicSponsorship,
  type RunKind,
  type Sponsorship,
  type Store,
} from "../src/index.ts";
import { testDatabase } from "./database.ts";

function start(kind: RunKind, key: string = crypto.randomUUID()) {
  return { kind: "start", input: { kind }, key } as const;
}
const exhausted = (result: Promise<unknown>) =>
  expect(result).rejects.toMatchObject({ code: "LIMIT_EXCEEDED" });

async function database() {
  const dir = mkdtempSync(join(tmpdir(), "steed-sponsorship-"));
  const connection = testDatabase(join(dir, "case.sqlite"));
  const epoch = crypto.randomUUID();
  const encryptionKey = crypto.getRandomValues(new Uint8Array(32));
  const stores = new Set<Store>();
  let time = 1_800_000_000;
  return {
    async open(caps?: Partial<Sponsorship>, id = epoch) {
      const store = await openStore({
        ...connection,
        epoch: id,
        network: "testnet",
        encryptionKey,
        clock: () => time,
        sessionSeconds: 2 * 86_400,
        sponsorship: caps && { ...publicSponsorship, ...caps },
      });
      stores.add(store);
      return store;
    },
    advance(seconds: number) {
      time += seconds;
    },
    async stop() {
      for (const store of stores) await store.close();
      stores.clear();
    },
    async dispose() {
      await this.stop();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("public sponsorship · concurrent replicas share one idempotent reservation and exact mixed cap", async () => {
  const f = await database();
  try {
    const a = await f.open({ epochXlm: 144, feesXlm: 4 });
    const b = await f.open();
    const { actor } = await a.createSession();
    const initial = start("mission");
    const accepted = await Promise.all([a, b, b, a].map((db) => db.enqueue(actor, initial)));
    expect(new Set(accepted.map((op) => op.operationId)).size).toBe(1);
    await expect(b.enqueue(actor, start("payments", initial.key))).rejects.toMatchObject({
      code: "IDEMPOTENCY_CONFLICT",
    });
    await exhausted(a.enqueue(actor, start("mission")));
    const attempts = await Promise.allSettled([a, b].map((db) => db.enqueue(actor, start("payments"))));
    expect(attempts.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(attempts.find((r) => r.status === "rejected")?.reason.code).toBe("LIMIT_EXCEEDED");
    expect((await b.health()).paused).toBeTrue();
    expect(await b.enqueue(actor, initial)).toEqual(accepted[0]!);
    expect(await b.listRuns(actor)).toHaveLength(2);
  } finally {
    await f.dispose();
  }
});

test("public sponsorship · the accepted reserve and encrypted worker input use the same snapshot", async () => {
  const f = await database();
  try {
    const db = await f.open({ epochXlm: 44 });
    const { actor } = await db.createSession();
    const input: { kind: RunKind } = { kind: "payments" };
    const key = crypto.randomUUID();
    const pending = db.enqueue(actor, { kind: "start", key, input });
    input.kind = "mission";
    const saved = await pending;
    expect(await db.enqueue(actor, start("payments", key))).toEqual(saved);
    expect((await db.take(saved.operationId))!.context.input).toEqual({ kind: "payments" });
    expect((await db.health()).paused).toBeTrue();
  } finally {
    await f.dispose();
  }
});

test("admission · reject forged or expired sessions and keep global health independent", async () => {
  const f = await database();
  try {
    const store = await f.open({ workspaceHourXlm: 44 });
    const { actor } = await store.createSession();
    const other = await store.createSession();
    const self = { admissionFor: actor };
    const baseline = { available: true, paused: false, admission: { mission: false, payments: true } };
    expect(await store.health(self)).toEqual(baseline);
    const input = start("payments");
    const started = await store.enqueue(actor, input);
    expect(await store.health(self)).toEqual({
      ...baseline,
      admission: { mission: false, payments: false },
    });
    expect(await store.health({ admissionFor: null })).toEqual(baseline);
    expect(await store.health({ admissionFor: other.actor })).toEqual(baseline);
    await expect(
      store.health({ admissionFor: { ...actor, workspaceId: other.actor.workspaceId } }),
    ).rejects.toMatchObject({ code: "NO_SESSION" });
    await f.stop();
    const fresh = await f.open();
    expect((await fresh.health(self)).admission?.payments).toBeFalse();
    expect(await fresh.enqueue(actor, input)).toEqual(started);
    f.advance(3600);
    expect(await fresh.health(self)).toEqual(baseline);
    f.advance(2 * 86400);
    await expect(fresh.health(self)).rejects.toMatchObject({ code: "NO_SESSION" });
  } finally {
    await f.dispose();
  }
});

test("admission · command and active-run limits apply independently of the XLM allowance", async () => {
  let clock = 1_800_000_000;
  const store = await openStore({
    ...testDatabase(),
    network: "testnet",
    epoch: crypto.randomUUID(),
    encryptionKey: crypto.getRandomValues(new Uint8Array(32)),
    clock: () => clock,
    limits: { commandsPerMinute: 1, activePerWorkspace: 2, activeGlobal: 3 },
  });
  try {
    const { actor } = await store.createSession();
    const options = { admissionFor: actor };
    const blocked = { mission: false, payments: false };
    const open = { mission: true, payments: true };
    await store.enqueue(actor, start("payments"));
    expect((await store.health(options)).admission).toEqual(blocked);
    await exhausted(store.enqueue(actor, start("mission")));
    clock += 60;
    expect((await store.health(options)).admission).toEqual(open);
    await store.enqueue(actor, start("mission"));
    clock += 60;
    expect((await store.health(options)).admission).toEqual(blocked);
    expect((await store.health({ admissionFor: null })).admission).toEqual(open);
    await exhausted(store.enqueue(actor, start("payments")));
    await store.enqueue((await store.createSession()).actor, start("payments"));
    expect((await store.health({ admissionFor: null })).admission).toEqual(blocked);
    await exhausted(store.enqueue((await store.createSession()).actor, start("mission")));
  } finally {
    await store.close();
  }
});

test("public sponsorship · rolling hour and lifetime workspace bounds coexist with the epoch cap", async () => {
  const f = await database();
  try {
    const store = await f.open({ hourXlm: 144, workspaceEpochXlm: 144, workspaceHourXlm: 100 });
    const { actor: first } = await store.createSession();
    const { actor: second } = await store.createSession();
    await store.enqueue(first, start("mission"));
    await exhausted(store.enqueue(first, start("payments")));
    await store.enqueue(second, start("payments"));
    f.advance(3599);
    await exhausted(store.enqueue((await store.createSession()).actor, start("payments")));
    expect((await store.health()).paused).toBeTrue();
    f.advance(1);
    expect((await store.health()).paused).toBeFalse();
    await exhausted(store.enqueue(first, start("mission")));
    await store.enqueue(first, start("payments"));
    await store.enqueue(second, start("mission"));
    f.advance(3600);
    await exhausted(store.enqueue(first, start("payments")));
    await exhausted(store.enqueue(second, start("payments")));
  } finally {
    await f.dispose();
  }
});

test("public sponsorship · failed starts release gross once, retain the fee allowance and survive cleanup", async () => {
  const f = await database();
  try {
    const store = await f.open({ epochXlm: 100, feesXlm: 4 });
    const { actor } = await store.createSession();
    for (let i = 0; i < 2; i++) {
      const request = start("mission");
      const op = await store.enqueue(actor, request);
      const job = (await store.take(op.operationId))!;
      await store.fail(job.lease, "NOT_AUTHORIZED");
      expect(await store.enqueue(actor, request)).toMatchObject({
        operationId: op.operationId,
        status: "failed",
      });
    }
    f.advance(86_400);
    expect(await store.purge()).toBe(2);
    await f.stop();
    const restarted = await f.open();
    await exhausted(restarted.enqueue((await restarted.createSession()).actor, start("payments")));
  } finally {
    await f.dispose();
  }
});

test("public sponsorship · interrupted work can resume, claim, repair and refund while starts are paused", async () => {
  const f = await database();
  try {
    const store = await f.open({ epochXlm: 44 });
    const { actor } = await store.createSession();
    const input = start("payments");
    const op = await store.enqueue(actor, input);
    const { runId, operationId } = op;
    const leased = (await store.take(operationId))!;
    await store.fail(leased.lease, "SERVICE_UNAVAILABLE");
    await exhausted(store.enqueue(actor, start("payments")));
    await store.setPaused(true);
    await f.stop();
    f.advance(2);
    const db = await f.open();
    expect(await db.readyOperation(actor, runId)).toBe(operationId);
    expect((await db.enqueue(actor, input)).operationId).toBe(operationId);
    const resumed = (await db.take(operationId))!;
    expect(resumed.context.resuming).toBeTrue();
    await db.complete(resumed.lease, { state: {}, finishAt: db.now() + 1, closeAt: db.now() + 20 });
    f.advance(1);
    const finish = (await db.take())!;
    expect(finish.context.kind).toBe("finish");
    await db.complete(finish.lease, { state: {} });
    const claim = await db.enqueue(actor, {
      runId,
      key: crypto.randomUUID(),
      kind: "claims",
      input: {
        revision: 0,
        publicSignals: [],
        proof: { protocol: "groth16", curve: "bn128", pi_a: [], pi_b: [], pi_c: [] },
      },
    });
    await db.complete((await db.take(claim.operationId))!.lease, { state: {} });
    const repair = await db.enqueue(actor, {
      runId,
      key: crypto.randomUUID(),
      kind: "repair",
      input: {},
    });
    await db.complete((await db.take(repair.operationId))!.lease, { state: {} });
    f.advance(20);
    const refund = (await db.take())!;
    expect(refund.context.kind).toBe("close");
    await db.complete(refund.lease, { state: {}, terminal: true });
    await db.setPaused(false);
    f.advance(86_400);
    expect(await db.purge()).toBe(1);
    await exhausted(db.enqueue((await db.createSession()).actor, start("payments")));
    expect((await db.health()).paused).toBeTrue();
  } finally {
    await f.dispose();
  }
});

test("public sponsorship · prior starts count, looser or missing settings cannot reset a live epoch", async () => {
  const f = await database();
  try {
    const existing = await f.open();
    const { actor } = await existing.createSession();
    await existing.enqueue(actor, start("mission"));
    const strict = await f.open({ epochXlm: 144 });
    await exhausted(existing.enqueue(actor, start("mission")));
    await strict.enqueue(actor, start("payments"));
    await f.stop();
    const restarted = await f.open({ epochXlm: 500 });
    await exhausted(restarted.enqueue((await restarted.createSession()).actor, start("payments")));
    const separate = await f.open({ epochXlm: 144 }, crypto.randomUUID());
    await separate.enqueue((await separate.createSession()).actor, start("mission"));
  } finally {
    await f.dispose();
  }
});
