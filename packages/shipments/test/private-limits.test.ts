import { expect, test } from "bun:test";
import { tokenDigest } from "@steed/sdk/private";
import {
  accept,
  DAY,
  EVERYBODY,
  facts,
  fault,
  invitation,
  invite,
  lock,
  locked,
  newOrder,
  type Order,
  REFUSED,
  random,
  report,
  type Side,
  served,
  started,
  taking,
  termsFor,
  waybillOf,
  whole,
} from "./private-world.ts";
import { address, create, DRAFT, sql, type Who, type World, world } from "./world.ts";

const count = async (w: World, table: string, where = sql`1 = 1`) => {
  const [row] = await w.query<{ n: number }>(
    sql`SELECT COUNT(*) AS n FROM ${sql.raw(`steed_private_${table}`)} WHERE scope = ${w.scope} AND ${where}`,
  );
  return Number(row?.n);
};
const today = (w: World) => Math.floor(w.now() / DAY);
const spend = (w: World, bucket: string, spent: number) =>
  w.query(sql`INSERT INTO steed_ship_limit(scope, bucket, day, spent)
    VALUES (${w.scope}, ${bucket}, ${today(w)}, ${spent})
    ON CONFLICT(scope, bucket, day) DO UPDATE SET spent = ${spent}`);
const spentOn = async (w: World, bucket: string) => {
  const [row] = await w.query<{ spent: number }>(
    sql`SELECT spent FROM steed_ship_limit WHERE scope = ${w.scope} AND bucket = ${bucket} AND day = ${today(w)}`,
  );
  return Number(row?.spent ?? 0);
};
const twenty = async (work: (n: number) => Promise<unknown>) => {
  const all = await Promise.all(Array.from({ length: 20 }, (_, n) => fault(work(n))));
  for (const one of all) expect(["done", REFUSED.full]).toContain(one);
  return all.filter((one) => one === "done").length;
};
const full = async (o: Order, revision: number, steps: number) => ({
  full: { revision, box: await locked(`full|${o.ref}`, steps) },
});

test("a company makes 10 orders a day, of both kinds together, and everybody 500", async () => {
  await using w = await world();
  const side = served(w);
  for (let n = 0; n < 4; n++) await create(w);
  expect(await twenty(() => started(side))).toBe(6);
  expect(await count(w, "order")).toBe(6);
  expect((await w.post("shipper", "/shipments", DRAFT)).status).toBe(429);
  await spend(w, "new|all", 497);
  const who: Who[] = ["hub", "depot", "clinic"];
  expect(await twenty((n) => started(side, who[n % 3]))).toBe(3);
  await side.wait(DAY);
  await started(side);
});

test("one network makes 40 orders and 6,000 page writes a day, whoever it signs in as", async () => {
  await using w = await world();
  const from = { "x-forwarded-for": "203.0.113.9, 10.0.0.1" };
  const make = (who: Who) => {
    const o = newOrder();
    return w
      .post(who, "/private/orders", { ref: o.ref, read: tokenDigest(o.key) }, from)
      .then((r) => ({ o, r }));
  };
  const { o, r } = await make("shipper");
  expect(r.status).toBe(201);
  const page = async (revision: number, headers = from) =>
    (await w.post("shipper", `/private/orders/${o.ref}/pages`, await full(o, revision, 1), headers))
      .status;
  expect(await page(1)).toBe(200);
  const nets = await w.query<{ bucket: string }>(
    sql`SELECT bucket FROM steed_ship_limit WHERE scope = ${w.scope} AND bucket LIKE '%|net|%' ORDER BY bucket`,
  );
  expect(nets.map((n) => n.bucket.split("|")[0])).toEqual(["new", "page"]);
  expect(JSON.stringify(nets)).not.toContain("203.0.113.9");
  await spend(w, nets[0]?.bucket ?? "", 39);
  expect((await make("hub")).r.status).toBe(201);
  expect((await make("depot")).r.status).toBe(429);
  await spend(w, nets[1]?.bucket ?? "", 5_999);
  expect([await page(2), await page(3), await page(3, { "x-forwarded-for": "203.0.113.10" })]).toEqual([
    200, 429, 200,
  ]);
});

test("a company makes 200 changes and 600 page writes a day, counted apart", async () => {
  await using w = await world();
  const side = served(w);
  const s = side.wire("shipper");
  const o = await started(side);
  await spend(w, `change|${address("shipper")}`, 199);
  await invite(side, o, ["stop:0"]);
  const before = await facts(side, o);
  expect(await fault(invite(side, o, ["stop:1"]))).toBe(REFUSED.full);
  expect(await fault(s.uninvite(o.ref, "stop:0", 1))).toBe(REFUSED.full);
  expect(await fault(s.remove(o.ref))).toBe(REFUSED.full);
  // A refused change leaves everything as it was.
  expect(await facts(side, o)).toEqual(before);
  await s.pages(o.ref, await full(o, 1, 1));
  await spend(w, `page|${address("shipper")}`, 599);
  await s.pages(o.ref, await full(o, 2, 1));
  expect(await fault(s.pages(o.ref, await full(o, 3, 1)))).toBe(REFUSED.full);
  expect((await facts(side, o)).fullRevision).toBe(2);
  await spend(w, `change|${address("hub")}`, 200);
  expect(await fault(side.wire("hub").accept(await taking(o, "stop:0")))).toBe(REFUSED.full);
  expect((await facts(side, o)).seats?.[0]?.company).toBeNull();
});

test("a repeated request costs nothing, whatever it asks for", async () => {
  await using w = await world();
  const side = served(w);
  const s = side.wire("shipper");
  const o = newOrder();
  const order = { ref: o.ref, read: tokenDigest(o.key) };
  const at = { position: 1, attempt: 0 };
  const costs = async () => [
    await spentOn(w, `new|${address("shipper")}`),
    await spentOn(w, `change|${address("shipper")}`),
    await spentOn(w, `page|${address("shipper")}`),
    await spentOn(w, `change|${address("hub")}`),
  ];
  const twice = async (work: () => Promise<unknown>, cost: number[]) => {
    const start = await costs();
    await work();
    const once = await costs();
    expect(once.map((n, i) => n - (start[i] ?? 0))).toEqual(cost);
    const { revision } = await facts(side, o);
    await work();
    await work();
    expect(await costs()).toEqual(once);
    expect((await facts(side, o)).revision).toBe(revision);
  };
  await twice(() => s.create(order), [1, 0, 0, 0]);
  // A refused one costs nothing either.
  for (const wrong of [
    { ...order, read: random() },
    { ...order, ref: newOrder().ref },
  ])
    expect(await fault(s.create(wrong))).not.toBe("done");
  expect(await costs()).toEqual([1, 0, 0, 0]);
  const invites = await Promise.all(EVERYBODY.map(([slot]) => invitation(o, slot)));
  await twice(() => s.invite(o.ref, invites), [0, 1, 0, 0]);
  const answer = await taking(o, "stop:1");
  await twice(() => side.wire("hub").accept(answer), [0, 0, 0, 1]);
  await twice(() => side.wire("hub").open(answer.token), [0, 0, 0, 0]);
  for (const [slot, who] of EVERYBODY) if (slot !== "stop:1") await accept(side, o, slot, who);
  o.places.set("stop:1", { slot: "stop:1", who: "hub", round: 1, signs: null });
  const pages = await full(o, 4, 2);
  await twice(() => s.pages(o.ref, pages), [0, 0, 1, 0]);
  await twice(() => s.uninvite(o.ref, "carrier:3", 1), [0, 1, 0, 0]);
  const terms = termsFor(side, o, at);
  const waybill = waybillOf(side, at, terms);
  await twice(() => s.waybill(o.ref, waybill), [0, 1, 0, 0]);
  await twice(() => s.forgetWaybill(o.ref, { ...at, was: waybill.waybillId }), [0, 1, 0, 0]);
  const id = await lock(side, o, at);
  const words = await report(o, at, id);
  await twice(() => side.wire("hub").report(o.ref, words), [0, 0, 0, 1]);
  const result = { digest: random(), box: await locked("result"), trips: 3 };
  await twice(() => s.result(o.ref, result), [0, 1, 0, 0]);
  await twice(() => side.wire("hub").forgetName(), [0, 0, 0, 0]);
});

/** An order whose own pages leave room for exactly so many characters. */
async function heavy(side: Side) {
  const o = await started(side);
  const s = side.wire("shipper");
  const slots = EVERYBODY.map(([slot]) => slot);
  await invite(side, o, slots);
  return { o, s, slots };
}
test("the boxes of one order hold 300,000 characters and not one more", async () => {
  await using w = await world();
  const side = served(w);
  const { o, s, slots } = await heavy(side);
  // 60,114 of the full page, and nine places of 27,346 each, would be 306,228.
  await invite(side, o, ["stop:4", "stop:5"]);
  await s.pages(o.ref, await full(o, 1, 44));
  const page = async (slot: string, steps: number, revision: number) => ({
    seats: [{ slot, round: 1, revision, box: await locked(`seat|${o.ref}|${slot}|1`, steps) }],
  });
  for (const slot of [...slots, "stop:4"]) await s.pages(o.ref, await page(slot, 20, 2));
  const total = async () => {
    const [row] = await w.query<{
      n: number;
    }>(sql`SELECT (SELECT SUM(LENGTH(page_box) + COALESCE(LENGTH(reply_box), 0)
        + COALESCE(LENGTH(kept_box), 0)) FROM steed_private_seat WHERE scope = ${w.scope} AND ref = ${o.ref})
      + (SELECT LENGTH(full_box) + COALESCE(LENGTH(result_box), 0) FROM steed_private_order
        WHERE scope = ${w.scope} AND ref = ${o.ref}) AS n`);
    return Number(row?.n);
  };
  expect(await total()).toBe(60_114 + 8 * 27_346 + 1_404);
  const before = await facts(side, o);
  // 19,714 are left. A page takes the place of the one before it.
  expect(await fault(s.pages(o.ref, await page("stop:5", 20, 2)))).toBe(REFUSED.full);
  await s.pages(o.ref, await page("stop:5", 14, 2));
  expect(await total()).toBeLessThanOrEqual(300_000);
  expect((await facts(side, o)).revision).toBe(before.revision + 1);
  // Everything that is locked text counts: an answer, an invitation, the result.
  const left = 300_000 - (await total());
  expect(left).toBeLessThan(6_866);
  const reply = await locked(`reply|${o.ref}|stop:1|1`, 5);
  expect(await fault(side.wire("hub").accept({ token: o.token("stop:1"), reply }))).toBe(REFUSED.full);
  expect((await facts(side, o)).seats?.find((x) => x.slot === "stop:1")?.company).toBeNull();
  const big = { ...(await invitation(o, "stop:6")), box: await locked(`seat|${o.ref}|stop:6|1`, 5) };
  expect(await fault(s.invite(o.ref, [big]))).toBe(REFUSED.full);
  const result = { digest: random(), box: await locked("result", 5), trips: 6 };
  expect(await fault(s.result(o.ref, result))).toBe(REFUSED.full);
  expect((await facts(side, o)).seats?.map((x) => x.slot)).not.toContain("stop:6");
});

test("a report counts among the characters too", async () => {
  await using w = await world();
  const side = served(w);
  const o = await whole(side);
  const at = { position: 1, attempt: 0 };
  const id = await lock(side, o, at);
  const [start] = await w.query<{ n: number }>(sql`SELECT SUM(LENGTH(page_box) + LENGTH(reply_box)) AS n
    FROM steed_private_seat WHERE scope = ${w.scope} AND ref = ${o.ref}`);
  // As if the full page were so long that one report and no second one has room.
  const room = 300_000 - Number(start?.n) - 6_866 - 100;
  await w.query(sql`UPDATE steed_private_order SET full_box = ${"A".repeat(room)}, full_revision = 1
    WHERE scope = ${w.scope} AND ref = ${o.ref}`);
  await side.wire("hub").report(o.ref, await report(o, at, id));
  expect(await fault(side.wire("factory").report(o.ref, await report(o, at, id)))).toBe(REFUSED.full);
  expect(await count(w, "report")).toBe(1);
});

test("an order has 60 invitations, every round of every place counted", async () => {
  await using w = await world();
  const side = served(w);
  const o = await started(side);
  const slots = [
    ...[0, 1, 2, 3, 4, 5, 6].map((n) => `stop:${n}`),
    "carrier:1",
    "carrier:2",
    "carrier:3",
  ];
  for (let round = 1; round <= 5; round++) await invite(side, o, slots, round);
  await invite(side, o, slots.slice(0, 9), 6);
  // One is left, and a request that needs two gets none.
  expect(await fault(invite(side, o, ["carrier:4", "carrier:5"]))).toBe(REFUSED.full);
  expect(await count(w, "seat")).toBe(59);
  await invite(side, o, ["carrier:4"]);
  expect(await fault(invite(side, o, ["carrier:5"]))).toBe(REFUSED.full);
  expect(await count(w, "seat")).toBe(60);
});

test("an order has 12 tries", async () => {
  await using w = await world();
  const side = served(w);
  const s = side.wire("shipper");
  const o = await whole(side);
  const at = { position: 1, attempt: 0 };
  const terms = termsFor(side, o, at);
  await s.waybill(o.ref, waybillOf(side, at, terms));
  for (let n = 0; n < 10; n++)
    await w.query(sql`INSERT INTO steed_private_trip(scope, ref, position, attempt, waybill_id, carrier, giver,
        receiver, registered_at)
      SELECT scope, ref, ${3 + Math.floor(n / 5)}, ${n % 5}, ${random()}, carrier, giver, receiver, registered_at
      FROM steed_private_trip WHERE scope = ${w.scope} AND ref = ${o.ref} AND position = 1`);
  const two = { position: 2, attempt: 0 };
  const last = waybillOf(side, two, termsFor(side, o, two));
  await s.waybill(o.ref, last);
  expect(await count(w, "trip")).toBe(12);
  const five = { position: 5, attempt: 0 };
  const more = { ...waybillOf(side, two, termsFor(side, o, two)), ...five, waybillId: random() };
  expect(await fault(s.waybill(o.ref, more))).toBe(REFUSED.full);
  // Another waybill for a try that is there is no new try.
  const changed = waybillOf(side, two, termsFor(side, o, two, { bonus: "5" }));
  await s.waybill(o.ref, { ...changed, was: last.waybillId });
  expect(await count(w, "trip")).toBe(12);
});

test("an address files 4 reports about a waybill, and an order holds 24", async () => {
  await using w = await world();
  const side = served(w);
  const o = await whole(side);
  const at = { position: 1, attempt: 0 };
  const id = await lock(side, o, at);
  const file = async (who: Who) => fault(side.wire(who).report(o.ref, await report(o, at, id)));
  for (let n = 0; n < 4; n++) expect(await file("hub")).toBe("done");
  expect(await file("hub")).toBe(REFUSED.full);
  expect(await file("factory")).toBe("done");
  await w.query(sql`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 18)
    INSERT INTO steed_private_report(scope, ref, id, position, attempt, waybill_id, signer, company, box, created_at)
    SELECT r.scope, r.ref, 'filler-' || n.i, r.position, r.attempt, 'other', r.signer, r.company, 'A', 1
    FROM n, (SELECT * FROM steed_private_report WHERE scope = ${w.scope} ORDER BY id LIMIT 1) r`);
  expect(await count(w, "report")).toBe(23);
  expect(await file("factory")).toBe("done");
  expect(await file("factory")).toBe(REFUSED.full);
  expect(await count(w, "report")).toBe(24);
});

test("an idle order is not served after 7 days, and the next new one deletes it, whichever kind it is", async () => {
  await using w = await world();
  const side = served(w);
  const o = await started(side);
  await invite(side, o, ["stop:1", "stop:2"]);
  await side.wait(DAY);
  // Any change begins the seven days anew.
  await accept(side, o, "stop:1", "hub");
  await side.wait(7 * DAY - 1);
  expect((await facts(side, o)).expiresAt).toBe(side.now() + 1);
  const second = await started(side, "depot");
  await side.wait(1);
  expect(await fault(facts(side, o))).toBe(REFUSED.none);
  expect((await side.wire("shipper").list()).orders).toEqual([]);
  expect((await side.wire("hub").list()).orders).toEqual([]);
  expect(await fault(side.wire("hub").open(o.token("stop:1")))).toBe(REFUSED.none);
  expect(await fault(side.reader.invite(o.token("stop:1")))).toBe(REFUSED.none);
  expect(await fault(invite(side, o, ["stop:3"]))).toBe(REFUSED.none);
  expect(await count(w, "order")).toBe(2);
  // Made again under its old name before anything is cleaned up, it is a new order.
  await started(side, "shipper", o.root);
  expect(await count(w, "seat")).toBe(0);
  await side.wait(7 * DAY);
  // A new private order also cleans up the older kind.
  const old = await create(w, "hub");
  await side.wait(7 * DAY);
  await started(side, "clinic");
  const [left] = await w.query<{ n: number }>(
    sql`SELECT COUNT(*) AS n FROM steed_ship_shipment WHERE scope = ${w.scope} AND id = ${old.id}`,
  );
  expect(Number(left?.n)).toBe(0);
  expect(await count(w, "order", sql`ref = ${second.ref}`)).toBe(0);
  expect(await count(w, "order")).toBe(1);
});

test("a waybill on the ledger keeps an order 30 days past the last time one can close", async () => {
  await using w = await world();
  const side = served(w);
  const s = side.wire("shipper");
  const o = await whole(side);
  const [near, far] = [side.now() + 2 * DAY, side.now() + 9 * DAY];
  await lock(
    side,
    o,
    { position: 2, attempt: 0 },
    { terms: { ...termsFor(side, o, { position: 2, attempt: 0 }), deliver_by: far } },
  );
  await lock(
    side,
    o,
    { position: 1, attempt: 0 },
    { terms: { ...termsFor(side, o, { position: 1, attempt: 0 }), deliver_by: near } },
  );
  await side.wait(3);
  const end = far + 7200 + 30 * DAY;
  expect((await facts(side, o)).expiresAt).toBe(end);
  // A later change does not shorten that.
  await s.uninvite(o.ref, "carrier:3", 1);
  await s.pages(o.ref, await full(o, 1, 1));
  expect((await facts(side, o)).expiresAt).toBe(end);
  await side.wait(end - side.now() - 1);
  expect((await facts(side, o)).expiresAt).toBe(end);
  await side.wait(1);
  expect(await fault(facts(side, o))).toBe(REFUSED.none);
  await w.ships.sweep();
  expect(await count(w, "order")).toBe(0);
});

test("an order whose waybill nobody saw land is looked up before it is deleted", async () => {
  await using w = await world();
  const side = served(w);
  const o = await whole(side);
  const at = { position: 1, attempt: 0 };
  const terms = termsFor(side, o, at, { deliver_by: side.now() + 6 * DAY });
  await side.wire("shipper").waybill(o.ref, waybillOf(side, at, terms));
  w.chain.open(terms);
  w.wait(7 * DAY);
  w.chain.answer("down");
  await w.ships.sweep();
  expect(await count(w, "order")).toBe(1);
  w.chain.answer("up");
  await side.wait(3);
  await w.ships.sweep();
  expect((await facts(side, o)).trips[0]?.state).toBe("open");
});

test("an order that ended goes, also when one waybill left the ledger and another was never on it", async () => {
  await using w = await world();
  const side = served(w);
  const o = await whole(side);
  const id = await lock(side, o, { position: 1, attempt: 0 });
  const two = { position: 2, attempt: 0 };
  await side.wire("shipper").waybill(o.ref, waybillOf(side, two, termsFor(side, o, two)));
  await side.wait(3);
  const { expiresAt } = await facts(side, o);
  w.chain.forget(id);
  await side.wait(expiresAt - side.now());
  await w.ships.sweep();
  expect(await count(w, "order")).toBe(0);
});

test("at 1,500 orders a new one takes the place of the oldest idle draft, and of nothing on the ledger", async () => {
  await using w = await world();
  const side = served(w);
  const o = await whole(side);
  await lock(side, o, { position: 1, attempt: 0 });
  await side.wait(3);
  await facts(side, o);
  await w.query(sql`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1497)
    INSERT INTO steed_private_order(scope, ref, shipper, read_digest, created_at, updated_at, expires_at)
    SELECT o.scope, 'filler-' || n.i, o.shipper, 'filler-' || n.i, o.created_at - 9, o.updated_at - 9,
      o.expires_at + 99999 FROM n, steed_private_order o WHERE o.scope = ${w.scope} AND o.ref = ${o.ref}`);
  await w.query(sql`INSERT INTO steed_private_trip(scope, ref, position, attempt, waybill_id, carrier, giver, receiver,
      registered_at, state, terms, logger)
    SELECT scope, ref, 1, 0, ref, 'c', 'g', 'r', 1, 'open', '{}', 'l' FROM steed_private_order
    WHERE scope = ${w.scope} AND ref LIKE 'filler-%'`);
  const older = await started(side, "carrier1");
  await side.wait(1);
  const newer = await started(side, "carrier2");
  expect(await count(w, "order")).toBe(1_500);
  // Nothing has been idle for an hour yet.
  expect(await fault(started(side, "hub"))).toBe(REFUSED.full);
  await side.wait(3_600);
  // A company over its own cap does not push anybody out.
  await spend(w, `new|${address("depot")}`, 10);
  expect(await fault(started(side, "depot"))).toBe(REFUSED.full);
  expect(await count(w, "order")).toBe(1_500);
  // While Stellar is silent, a waybill nobody has seen yet may be there, so its order is not pushed out.
  for (const { ref } of [older, newer])
    await w.query(sql`INSERT INTO steed_private_trip(scope, ref, position, attempt, waybill_id, carrier, giver, receiver,
      registered_at) VALUES (${w.scope}, ${ref}, 1, 0, ${random()}, 'c', 'g', 'r', 1)`);
  w.chain.answer("down");
  expect(await fault(started(side, "hub"))).toBe(REFUSED.full);
  expect(await count(w, "order")).toBe(1_500);
  w.chain.answer("up");
  await started(side, "hub");
  expect(await count(w, "order", sql`ref = ${older.ref}`)).toBe(0);
  expect(await count(w, "order", sql`ref = ${newer.ref}`)).toBe(1);
  await started(side, "hub");
  expect(await fault(started(side, "hub"))).toBe(REFUSED.full);
  expect(await count(w, "order", sql`ref LIKE 'filler-%' OR ref = ${o.ref}`)).toBe(1_498);
});
