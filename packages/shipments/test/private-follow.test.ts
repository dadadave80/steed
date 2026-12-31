import { expect, test } from "bun:test";
import { tripNonce } from "@steed/sdk/shipment";
import {
  facts,
  fault,
  lock,
  type Order,
  REFUSED,
  random,
  type Side,
  served,
  started,
  termsFor,
  waybillOf,
  whole,
} from "./private-world.ts";
import { address, sql, world } from "./world.ts";

const at = { position: 1, attempt: 0 };
const first = async (side: Side, o: Order) => (await facts(side, o)).trips[0];

test("a try is told by the ledger, from the lock to the end", async () => {
  await using w = await world();
  const side = served(w);
  const o = await whole(side);
  const terms = termsFor(side, o, at);
  await side.wire("shipper").waybill(o.ref, waybillOf(side, at, terms));
  const id = w.chain.open(terms);
  await side.wait(3);
  const seen = await first(side, o);
  // What was locked, as the ledger has it. The plan's own times and money play no part.
  expect(seen).toMatchObject({
    waybillId: id,
    state: "open",
    logger: "a1".repeat(32),
    terms: {
      pickupFee: "300000000",
      deliveryFee: "700000000",
      bonus: "200000000",
      pickupBy: terms.pickup_by,
      deliverBy: terms.deliver_by,
      proveSecs: 7200,
    },
    seenLedger: w.chain.at.ledger,
  });
  const steps = [
    { state: "moving", picked: 100 },
    { state: "delivered", delivered: 200, root: "cd".repeat(32) },
    { state: "cold", closed: 300 },
  ] as const;
  for (const step of steps) {
    w.chain.set(id, step);
    await side.wait(3);
    expect((await first(side, o))?.state).toBe(step.state);
  }
  expect(await first(side, o)).toMatchObject({
    pickedAt: 100,
    deliveredAt: 200,
    closedAt: 300,
    root: "cd".repeat(32),
  });
  // Nothing changes a waybill after its end, so nobody asks about it again.
  await side.wait(3);
  const calls = w.chain.calls.length;
  await facts(side, o);
  expect(w.chain.calls.length).toBe(calls);
});

test("a waybill of another shipper or with other companies is not this try, and the row goes", async () => {
  await using w = await world();
  const side = served(w);
  const o = await whole(side);
  const terms = termsFor(side, o, at);
  const waybill = waybillOf(side, at, terms);
  for (const change of [
    { sponsor: address("hub") },
    { carrier: address("carrier2") },
    { giver: address("depot") },
    { receiver: address("depot") },
  ]) {
    // The id on the ledger is the one that was registered, and the waybill under it says something else.
    const id = w.chain.open({ ...terms, ...change });
    await side.wire("shipper").waybill(o.ref, { ...waybill, waybillId: id });
    await side.wait(3);
    expect([change, (await facts(side, o)).trips]).toEqual([change, []]);
  }
  // Its nonce is another matter. The server has no key to check it, and says nothing about it.
  const odd = { ...terms, nonce: tripNonce(o.key, random(), 1, 0) };
  const id = w.chain.open(odd);
  await side.wire("shipper").waybill(o.ref, waybillOf(side, at, odd));
  await side.wait(3);
  expect(await first(side, o)).toMatchObject({ waybillId: id, state: "open" });
});

test("news is taken from a newer ledger only, and never after the end", async () => {
  await using w = await world();
  const side = served(w);
  const o = await whole(side);
  const id = await lock(side, o, at, { state: "moving", picked: 100 });
  await side.wait(3);
  const before = await first(side, o);
  // A server that is behind says that the box was not picked up yet.
  w.chain.set(id, { state: "open", picked: 0 });
  w.chain.at.ledger = (before?.seenLedger ?? 0) - 5;
  await side.wait(3);
  expect(await first(side, o)).toEqual(before);
  w.chain.set(id, { state: "refunded", picked: 100, closed: 200 });
  w.chain.at.ledger = (before?.seenLedger ?? 0) + 5;
  await side.wait(3);
  expect((await first(side, o))?.state).toBe("refunded");
  w.chain.set(id, { state: "cold" });
  await side.wait(3);
  expect((await first(side, o))?.state).toBe("refunded");
});

test("a waybill that is not found any more keeps its state, and the answer says that it is old", async () => {
  await using w = await world();
  const side = served(w);
  const o = await whole(side);
  const id = await lock(side, o, at, { state: "delivered", picked: 100, delivered: 200 });
  await side.wait(3);
  await facts(side, o);
  w.chain.forget(id);
  await side.wait(3);
  const f = await facts(side, o);
  expect([f.trips[0]?.state, f.ledger.stale]).toEqual(["delivered", true]);
  // Nobody can take it back or put another one there meanwhile.
  const other = waybillOf(side, at, termsFor(side, o, at, { bonus: "7" }));
  const s = side.wire("shipper");
  expect(await fault(s.waybill(o.ref, other))).toBe(REFUSED.silent);
  expect(await fault(s.forgetWaybill(o.ref, at))).toBe(REFUSED.silent);
  expect(await fault(s.uninvite(o.ref, "carrier:1", 1))).toBe(REFUSED.silent);
});

test("every change of an order raises its number by one, and a read raises nothing", async () => {
  await using w = await world();
  const side = served(w);
  const o = await whole(side);
  const { revision } = await facts(side, o);
  // One for the invitations and one for each of the seven answers.
  expect(revision).toBe(8);
  await facts(side, o, "hub");
  await side.wire("shipper").list();
  expect((await facts(side, o)).revision).toBe(8);
  await lock(side, o, at);
  await side.wait(3);
  expect((await facts(side, o)).revision).toBe(10);
  const [row] = await w.query<{ updated_at: number }>(
    sql`SELECT updated_at FROM steed_private_order WHERE scope = ${w.scope} AND ref = ${o.ref}`,
  );
  expect(Number(row?.updated_at)).toBe(side.now());
});

test("a page of orders brings all of them up to date with one question to the ledger", async () => {
  await using w = await world();
  const side = served(w);
  const all: Order[] = [];
  for (let n = 0; n < 5; n++) {
    const o = await whole(side);
    all.push(o);
    await lock(side, o, at, { state: "moving", picked: 5 });
  }
  await started(side);
  await side.wait(3);
  const calls = w.chain.calls.length;
  const page = await side.wire("shipper").list();
  expect(w.chain.calls.length).toBe(calls + 1);
  expect(page.orders.map((f) => f.trips[0]?.state ?? null).sort()).toEqual([
    "moving",
    "moving",
    "moving",
    "moving",
    "moving",
    null,
  ]);
  expect(new Set(page.orders.flatMap((f) => (f.trips.length ? [f.ref] : [])))).toEqual(
    new Set(all.map((o) => o.ref)),
  );
});
