// Two requests at once, against whichever database the run has. Each one is repeated, because a race that is lost once
// in a while looks like a pass.
import { expect, test } from "bun:test";
import { tokenDigest, tokenOf } from "@steed/sdk/private";
import type { OrderFacts } from "@steed/sdk/private-wire";
import {
  accept,
  facts,
  fault,
  invitation,
  invite,
  locked,
  newOrder,
  REFUSED,
  random,
  report,
  served,
  started,
  taking,
  termsFor,
  waybillOf,
  whole,
} from "./private-world.ts";
import { address, sql, type World, world } from "./world.ts";

const count = async (w: World, table: string, ref: string) => {
  const [row] = await w.query<{ n: number }>(
    sql`SELECT COUNT(*) AS n FROM ${sql.raw(`steed_private_${table}`)} WHERE scope = ${w.scope} AND ref = ${ref}`,
  );
  return Number(row?.n);
};
const spent = async (w: World, bucket: string) => {
  const [row] = await w.query<{ spent: number }>(
    sql`SELECT spent FROM steed_ship_limit WHERE scope = ${w.scope} AND bucket = ${bucket}`,
  );
  return Number(row?.spent ?? 0);
};
const times = <T>(n: number, work: (n: number) => Promise<T>) =>
  Promise.all(Array.from({ length: n }, (_, at) => work(at)));

test("one order comes out of many creations at once, and it costs one", async () => {
  await using w = await world();
  const side = served(w);
  const o = newOrder();
  const order = { ref: o.ref, read: tokenDigest(o.key) };
  const all = await times(8, () => side.wire("shipper").create(order));
  expect(new Set(all.map((f) => `${f.ref} ${f.createdAt} ${f.revision}`)).size).toBe(1);
  expect(await count(w, "order", o.ref)).toBe(1);
  expect(await spent(w, `new|${address("shipper")}`)).toBe(1);
  // Two companies that name one order: one has it, and the other is told that there is none.
  const second = newOrder();
  const same = { ref: second.ref, read: tokenDigest(second.key) };
  const two = await Promise.all([
    fault(side.wire("shipper").create(same)),
    fault(side.wire("hub").create(same)),
  ]);
  expect(two.sort()).toEqual([REFUSED.none, "done"]);
});

test("one of two companies that take the same invitation gets it", async () => {
  await using w = await world();
  const side = served(w);
  const o = await started(side);
  for (let n = 0; n < 7; n++) {
    const slot = `stop:${n}`;
    await invite(side, o, [slot]);
    const takers = ["hub", "depot", "clinic", "factory"] as const;
    const answers = await Promise.all(
      takers.map(async (who) => fault(side.wire(who).accept(await taking(o, slot)))),
    );
    expect(answers.sort()).toEqual([REFUSED.none, REFUSED.none, REFUSED.none, "done"]);
    const kept = (await facts(side, o)).seats?.filter((s) => s.slot === slot);
    const winner = takers.find((who) => address(who) === kept?.[0]?.company);
    // Whoever was told "done" is the one that has it.
    expect((await side.wire(winner ?? "hub").open(o.token(slot))).seat.reply).toBe(
      kept?.[0]?.reply ?? "",
    );
  }
});

test("two companies that accept at once never get the same time, so the shipper misses neither", async () => {
  await using w = await world();
  const side = served(w);
  const o = await started(side);
  const slots = ["stop:0", "stop:1", "stop:2", "stop:3"];
  await invite(side, o, slots);
  const who = ["factory", "hub", "depot", "clinic"] as const;
  await Promise.all(slots.map(async (slot, n) => accept(side, o, slot, who[n] ?? "hub")));
  const at = (await facts(side, o)).seats?.map((s) => s.acceptedAt);
  expect(new Set(at).size).toBe(4);
});

test("a stop and a carrier next to it cannot be one company, also when it takes both at once", async () => {
  await using w = await world();
  const side = served(w);
  for (let n = 0; n < 6; n++) {
    const o = await started(side);
    await invite(side, o, ["stop:1", "carrier:1"]);
    const both = await Promise.all(
      ["stop:1", "carrier:1"].map(async (slot) => fault(side.wire("hub").accept(await taking(o, slot)))),
    );
    expect(both.sort()).toEqual([REFUSED.bad, "done"]);
  }
});

test("two tabs that write pages: the higher number stays, whole, and the other is told", async () => {
  await using w = await world();
  const side = served(w);
  const o = await started(side);
  await invite(side, o, ["stop:0", "stop:1"]);
  const write = async (revision: number) => {
    const full = { revision, box: await locked(`full|${o.ref}`, 2) };
    const seats = await Promise.all(
      ["stop:0", "stop:1"].map(async (slot) => ({
        slot,
        round: 1,
        revision,
        box: await locked(`seat|${o.ref}|${slot}|1`, 2),
      })),
    );
    return {
      revision,
      full,
      seats,
      answer: await fault(side.wire("shipper").pages(o.ref, { full, seats })),
    };
  };
  for (let n = 1; n <= 8; n++) {
    // The same number from both, or one that is ahead.
    const all = await Promise.all([write(n * 10), write(n * 10), write(n * 10 + (n % 2))]);
    const rows = await w.query<{ slot: string; page_box: string; page_revision: number }>(
      sql`SELECT slot, page_box, page_revision FROM steed_private_seat
        WHERE scope = ${w.scope} AND ref = ${o.ref} ORDER BY slot`,
    );
    const full = await side.reader.full(tokenOf(o.key));
    const kept = all.find((one) => one.full.box === full.box);
    expect(kept?.answer).toBe("done");
    expect(full.revision).toBe(Math.max(...all.map((one) => one.revision)));
    expect(rows.map((r) => r.page_box)).toEqual(kept?.seats.map((s) => s.box) ?? []);
    expect(rows.map((r) => Number(r.page_revision))).toEqual([full.revision, full.revision]);
    for (const one of all) expect([REFUSED.stale, "done"]).toContain(one.answer);
  }
});

test("a removal beside a write and beside an acceptance leaves the place empty", async () => {
  await using w = await world();
  const side = served(w);
  const s = side.wire("shipper");
  for (let n = 0; n < 8; n++) {
    const o = await started(side, "shipper");
    await invite(side, o, ["stop:1", "stop:2"]);
    const page = { slot: "stop:1", round: 1, revision: 2, box: await locked(`seat|${o.ref}`, 2) };
    const [removed, wrote, took] = await Promise.all([
      fault(s.uninvite(o.ref, "stop:1", 1)),
      fault(s.pages(o.ref, { seats: [page] })),
      fault(side.wire("hub").accept(await taking(o, "stop:1"))),
    ]);
    expect([removed, wrote]).toEqual(["done", "done"]);
    expect(["done", REFUSED.none]).toContain(took ?? "");
    expect((await facts(side, o)).seats?.[0]?.removedAt).not.toBeNull();
    expect(await fault(facts(side, o, "hub"))).toBe(REFUSED.none);
    expect(await fault(side.wire("hub").open(o.token("stop:1")))).toBe(REFUSED.none);
  }
});

test("two new invitations for one place at once: one is written, and one link works", async () => {
  await using w = await world();
  const side = served(w);
  const s = side.wire("shipper");
  const o = await started(side);
  for (let n = 1; n <= 6; n++) {
    const [a, b] = [
      await invitation(o, "stop:1", n),
      { ...(await invitation(o, "stop:1", n)), digest: random() },
    ];
    const both = await Promise.all([fault(s.invite(o.ref, [a])), fault(s.invite(o.ref, [b]))]);
    expect(both.sort()).toEqual([REFUSED.bad, "done"]);
    const open = (await facts(side, o)).seats?.filter((x) => x.removedAt === null);
    expect(open?.map((x) => x.round)).toEqual([n]);
  }
});

test("two waybills for one try at once: one is registered, and the other is told to look again", async () => {
  await using w = await world();
  const side = served(w);
  const s = side.wire("shipper");
  const o = await whole(side);
  const at = { position: 1, attempt: 0 };
  for (let n = 0; n < 8; n++) {
    const [a, b] = [1, 2].map((bonus) =>
      waybillOf(side, at, termsFor(side, o, at, { bonus: String(100 * n + bonus) })),
    );
    if (!a || !b) throw Error("Two waybills");
    // Two tabs of one browser: both know which waybill stands there.
    for (const one of [a, b]) Object.assign(one, { was: (await facts(side, o)).trips[0]?.waybillId });
    const both = await Promise.all([fault(s.waybill(o.ref, a)), fault(s.waybill(o.ref, b))]);
    expect(both).toContain("done");
    for (const one of both) expect(["done", REFUSED.stale]).toContain(one);
    const [trip] = (await facts(side, o)).trips;
    // The one that stands there was told that it does.
    expect(both[trip?.waybillId === a.waybillId ? 0 : 1]).toBe("done");
  }
  // Two copies of the order in two browsers: neither knows the other's waybill, so one of them waits.
  const three = { position: 2, attempt: 0 };
  const copies = ["1", "2"].map((bonus) => waybillOf(side, three, termsFor(side, o, three, { bonus })));
  const [first, second] = await Promise.all(copies.map((one) => fault(s.waybill(o.ref, one))));
  expect([first, second].sort()).toEqual([REFUSED.stale, "done"]);
  const late = copies[first === "done" ? 1 : 0];
  expect(late && (await fault(s.waybill(o.ref, late)))).toBe(REFUSED.going);
  // One waybill for two orders at once. Nobody can say yet whose it is, so neither is kept out by the other.
  const other = await whole(side);
  const id = random();
  const both = await Promise.all(
    [o, other].map((x) =>
      fault(
        s.waybill(x.ref, {
          ...waybillOf(
            side,
            { position: 3, attempt: 0 },
            termsFor(side, x, { position: 3, attempt: 0 }),
          ),
          waybillId: id,
        }),
      ),
    ),
  );
  expect(both).toEqual(["done", "done"]);
});

/** Does work while the next question to Stellar is on its way, as another tab would. */
function meanwhile(w: World, work: () => Promise<unknown>) {
  const { source } = w.chain;
  const ask = source.getLedgerEntries;
  source.getLedgerEntries = async (...keys) => {
    source.getLedgerEntries = ask;
    await work();
    return ask(...keys);
  };
}
test("a waybill that another tab registers during the look at Stellar is not replaced unseen", async () => {
  await using w = await world();
  const side = served(w);
  const s = side.wire("shipper");
  const o = await whole(side);
  const at = { position: 1, attempt: 0 };
  const landed = termsFor(side, o, at, { bonus: "2" });
  const [first, third] = ["1", "3"].map((bonus) =>
    waybillOf(side, at, termsFor(side, o, at, { bonus })),
  );
  const second = waybillOf(side, at, landed);
  if (!first || !third) throw Error("Three waybills");
  const was = first.waybillId;
  for (const late of [
    () => s.waybill(o.ref, { ...third, was }),
    () => s.forgetWaybill(o.ref, { ...at, was }),
  ]) {
    await s.waybill(o.ref, first);
    meanwhile(w, async () => {
      await s.waybill(o.ref, { ...second, was });
      // It is on the ledger already, and nobody has asked for it yet.
      w.chain.open(landed);
    });
    expect(await fault(late())).toBe(REFUSED.stale);
    await side.wait(3);
    expect((await facts(side, o)).trips).toMatchObject([{ waybillId: second.waybillId, state: "open" }]);
    w.chain.forget(second.waybillId);
    await w.query(sql`DELETE FROM steed_private_trip WHERE scope = ${w.scope}`);
    await side.wait(3);
  }
});

test("a draft that somebody changes during the look at Stellar is not pushed out", async () => {
  await using w = await world();
  const side = served(w);
  const o = await whole(side);
  const at = { position: 1, attempt: 0 };
  await side.wire("shipper").waybill(o.ref, waybillOf(side, at, termsFor(side, o, at)));
  await w.query(sql`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1499)
    INSERT INTO steed_private_order(scope, ref, shipper, read_digest, created_at, updated_at, expires_at)
    SELECT o.scope, 'filler-' || n.i, o.shipper, 'filler-' || n.i, o.created_at, o.updated_at + 99999,
      o.expires_at + 99999 FROM n, steed_private_order o WHERE o.scope = ${w.scope} AND o.ref = ${o.ref}`);
  await side.wait(3_600);
  meanwhile(w, () => invite(side, o, ["stop:4"]));
  expect(await fault(started(side, "hub"))).toBe(REFUSED.full);
  expect(await count(w, "order", o.ref)).toBe(1);
  await side.wait(3_600);
  await started(side, "hub");
  expect(await count(w, "order", o.ref)).toBe(0);
});

test("the same report at once is one report, and news from the ledger at once is stored once", async () => {
  await using w = await world();
  const side = served(w);
  const o = await whole(side);
  const at = { position: 1, attempt: 0 };
  const terms = termsFor(side, o, at);
  await side.wire("shipper").waybill(o.ref, waybillOf(side, at, terms));
  const before = (await facts(side, o)).revision;
  const id = side.chain.open(terms);
  await side.wait(3);
  const readers = ["shipper", "hub", "factory", "carrier1"] as const;
  const read = await times(8, (n) => facts(side, o, readers[n % 4]));
  for (const f of read) expect(f.trips[0]?.state).toBe("open");
  expect((await facts(side, o)).revision).toBe(before + 1);
  const words = await report(o, at, id);
  const filed = await times(6, () => side.wire("hub").report(o.ref, words));
  expect(new Set(filed.map((r) => r.id)).size).toBe(1);
  expect(await count(w, "report", o.ref)).toBe(1);
});

test("a deletion beside anything else leaves nothing behind", async () => {
  await using w = await world();
  const side = served(w);
  const s = side.wire("shipper");
  for (let n = 0; n < 6; n++) {
    const o = await started(side);
    await invite(side, o, ["stop:1"]);
    const [gone, ...others] = await Promise.all([
      fault(s.remove(o.ref)),
      fault(invite(side, o, ["stop:2"])),
      fault(side.wire("hub").accept(await taking(o, "stop:1"))),
      fault(s.pages(o.ref, { full: { revision: 1, box: await locked(`full|${o.ref}`) } })),
    ]);
    expect(gone).toBe("done");
    for (const one of others) expect(["done", REFUSED.none]).toContain(one);
    for (const table of ["order", "seat", "trip", "report"])
      expect(await count(w, table, o.ref)).toBe(0);
  }
});

test("clean-ups at once never stand in each other's way", async () => {
  await using w = await world();
  const side = served(w);
  const orders: OrderFacts[] = [];
  for (let n = 0; n < 9; n++) {
    const o = await started(side);
    orders.push(await facts(side, o));
  }
  await side.wait(7 * 86_400);
  await Promise.all([w.ships.sweep(), w.ships.sweep(), started(side, "hub"), started(side, "depot")]);
  for (const { ref } of orders) expect(await count(w, "order", ref)).toBe(0);
});
