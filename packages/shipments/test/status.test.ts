import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { readToken } from "@steed/sdk/shipment";
import type { Shipment, Trip } from "@steed/sdk/shipment-wire";
import { rpc } from "@stellar/stellar-sdk";
import { ledgerReader, waybillId } from "../src/ledger.ts";
import { type ChainTerms, fakeLedger, termsOf, termsValue } from "./ledger.ts";
import {
  address,
  create,
  DRAFT,
  fill,
  invite,
  key,
  planned,
  ready,
  START,
  sealed,
  sql,
  vectors,
  type Who,
  type World,
  world,
} from "./world.ts";

const code = (r: { status: number; data: { error?: { code: string } } | null }) => [
  r.status,
  r.data?.error?.code,
];
const none = [404, "NOT_FOUND"];
const applied = [409, "ALREADY_APPLIED"];
const at = (s: Shipment, n = 0) => s.trips.filter((t) => t.live)[n] as Trip;
const see = async (w: World, id: string, who: Who = "shipper") =>
  (await w.get(who, `/shipments/${id}`)).data as Shipment;
const register = (w: World, s: Shipment, position: number, waybillId: string, attempt = 0) =>
  w.post("shipper", `/shipments/${s.id}/trips/${position}/waybill`, { attempt, waybillId });

/** Registers one trip's waybill and puts it on the ledger. */
async function lock(w: World, s: Shipment, n = 0, change: Partial<ChainTerms> = {}) {
  const t = at(s, n);
  const terms = termsOf(s, t, change);
  const id = w.chain.idOf(terms);
  const r = await register(w, s, t.position, id, t.attempt);
  if (r.status !== 200) throw Error(r.text);
  w.chain.open(terms);
  w.wait(3);
  return id;
}

test("the server's waybill id and nonces are the protocol's own", () => {
  for (const t of vectors.trips) {
    expect(Buffer.from(termsValue(t.terms).toXdr()).toString("hex")).toBe(t.terms_xdr);
    expect(waybillId(vectors.contract.address, termsValue(t.terms))).toBe(t.waybill_id);
  }
});

test("9 · a waybill with another sponsor, company or nonce is dropped and logged", async () => {
  await using w = await world();
  const s = await planned(w);
  const other = address("carrier2b");
  for (const change of [
    { sponsor: other },
    { carrier: other },
    { giver: other },
    { receiver: other },
    { nonce: "cd".repeat(32) },
  ]) {
    await lock(w, s, 0, change);
    const now = await see(w, s.id);
    expect([at(now).waybillId, at(now).status, at(now).logger]).toEqual([null, "planned", null]);
    expect(now.log?.at(-1)).toMatchObject({ kind: "waybill.refused", position: 1 });
  }
  const id = await lock(w, s);
  expect(at(await see(w, s.id))).toMatchObject({
    waybillId: id,
    status: "open",
    logger: "a1".repeat(32),
  });
});

test("10 · a real waybill of the same shipper's other shipment is dropped", async () => {
  await using w = await world();
  const s = await planned(w);
  // The same companies, order and terms. Only the key differs, so only the nonce does.
  const secret = "4c".repeat(32);
  const twin = { ...s, key: secret, shipmentId: sealed(DRAFT.orderFile, secret) };
  for (const terms of [
    termsOf(twin, at(s)),
    termsOf(s, at(s, 1)),
    termsOf(s, { ...at(s), attempt: 1 }),
  ]) {
    const id = w.chain.open(terms);
    expect((await register(w, s, 1, id)).data.trips[0]).toMatchObject({
      waybillId: null,
      status: "planned",
    });
  }
});

test("11 · a waybill registered before it exists waits, then links by itself", async () => {
  await using w = await world();
  const s = await planned(w);
  const terms = termsOf(s, at(s));
  const id = w.chain.idOf(terms);
  const r = await register(w, s, 1, id);
  expect(at(r.data)).toMatchObject({ waybillId: id, status: "waiting", seenLedger: null });
  // Until it lands, the id can be replaced. A repeated request changes nothing.
  expect((await register(w, s, 1, id)).data.revision).toBe(r.data.revision);
  expect(at((await register(w, s, 1, "ab".repeat(32))).data).waybillId).toBe("ab".repeat(32));
  await register(w, s, 1, id);
  w.chain.open(terms);
  w.wait(3);
  expect(at(await see(w, s.id, "carrier1"))).toMatchObject({
    status: "open",
    waybillId: id,
    seenLedger: 1001,
  });
  expect(code(await register(w, s, 1, "ab".repeat(32)))).toEqual(applied);
  expect(code(await register(w, s, 2, "ab".repeat(32), 1))).toEqual([400, "BAD_REQUEST"]);
  expect(code(await register(w, s, 4, "ab".repeat(32)))).toEqual([400, "BAD_REQUEST"]);
  // The plan is fixed now, and so are the companies on this waybill.
  const plan = { revision: (await see(w, s.id)).revision, ...DRAFT };
  expect(code(await w.post("shipper", `/shipments/${s.id}/plan`, plan))).toEqual(applied);
  const remove = (slot: string) => w.post("shipper", `/shipments/${s.id}/invites/remove`, { slot });
  expect(code(await remove("carrier:1"))).toEqual(applied);
  expect(code(await remove("stop:1"))).toEqual(applied);
  expect((await remove("stop:2")).status).toBe(200);
});

test("a waybill needs a sealed shipment and a company in all three places", async () => {
  await using w = await world();
  const { id } = await create(w);
  const body = { attempt: 0, waybillId: "ab".repeat(32) };
  expect(code(await w.post("shipper", `/shipments/${id}/trips/1/waybill`, body))).toEqual([
    400,
    "BAD_REQUEST",
  ]);
  const s = await ready(w);
  await w.post("shipper", `/shipments/${s.id}/invites/remove`, { slot: "stop:1" });
  expect(code(await register(w, s, 1, "ab".repeat(32)))).toEqual([400, "BAD_REQUEST"]);
  expect((await register(w, s, 3, "ab".repeat(32))).status).toBe(200);
});

test("the ledger's time comes from getHealth, never from this server's clock", async () => {
  await using w = await world();
  const s = await planned(w);
  await lock(w, s);
  w.chain.at.time = w.now() - 40;
  const clocks = w.chain.health();
  const now = await see(w, s.id);
  expect(now.ledger).toEqual({
    stale: false,
    reason: null,
    ledger: w.chain.at.ledger,
    at: w.now() - 40,
  });
  expect(at(now).seenAt).toBe(w.now() - 40);
  expect(w.chain.health()).toBe(clocks + 1);
});

test("a company named by a registered waybill stays until the waybill is seen or replaced", async () => {
  await using w = await world();
  const s = await planned(w);
  const terms = termsOf(s, at(s));
  await register(w, s, 1, w.chain.idOf(terms));
  const remove = (slot: string) => w.post("shipper", `/shipments/${s.id}/invites/remove`, { slot });
  for (const slot of ["carrier:1", "stop:1"]) expect(code(await remove(slot))).toEqual(applied);
  expect((await remove("carrier:3")).status).toBe(200);
  w.chain.open(terms);
  w.wait(3);
  expect(at(await see(w, s.id)).status).toBe("open");
});

test("a company is invited only to a place that a trip still has open", async () => {
  await using w = await world();
  const s = await planned(w);
  const invites = (slot: string) =>
    w.post("shipper", `/shipments/${s.id}/invites`, { invites: [{ slot, label: "new" }] });
  const plan = (position: number, giver: string) =>
    w.post("shipper", `/shipments/${s.id}/trips/${position}/plan`, {
      attempt: 1,
      terms: at(s, position - 1).terms,
      newCarrier: false,
      giver,
    });
  for (const n of [0, 1]) {
    const id = await lock(w, s, n);
    w.chain.set(id, { state: "refunded", picked: START + 1, closed: START + 50 });
  }
  w.wait(3);
  for (const slot of ["carrier:2", "stop:1"])
    expect((await w.post("shipper", `/shipments/${s.id}/invites/remove`, { slot })).status).toBe(200);
  // Both trips next to stop 1 are over, so a company that took a place now would be on no trip.
  for (const slot of ["carrier:2", "stop:1"]) expect(code(await invites(slot))).toEqual(applied);
  // The shipper itself hands over the new try of trip 2, so that try has no use for stop 1.
  expect((await plan(2, "shipper")).status).toBe(200);
  expect(code(await invites("stop:1"))).toEqual(applied);
  await fill(w, s.id, [["carrier:2", "carrier2b"]]);
  expect((await see(w, s.id, "carrier2b")).trips.map((t) => [t.position, t.attempt])).toEqual([[2, 1]]);
  expect((await plan(1, "stop")).status).toBe(200);
  await fill(w, s.id, [["stop:1", "hub"]]);
  expect((await see(w, s.id, "hub")).trips.map((t) => [t.position, t.attempt])).toContainEqual([1, 1]);
});

test("a company that left does not learn who took its stop", async () => {
  await using w = await world();
  const s = await planned(w);
  const id = await lock(w, s, 1);
  w.chain.set(id, { state: "refunded", closed: START + 50 });
  w.wait(3);
  await w.post("shipper", `/shipments/${s.id}/invites/remove`, { slot: "stop:1" });
  await fill(w, s.id, [["stop:1", "carrier2b"]]);
  expect(at(await see(w, s.id)).receiver?.address).toBe(address("carrier2b"));
  const old = await see(w, s.id, "carrier2");
  expect(old.stops.map((stop) => [stop.position, stop.company?.address ?? null])).toEqual([
    [1, null],
    [2, address("depot")],
  ]);
  expect(JSON.stringify(old)).not.toContain(address("carrier2b"));
});

test("a waybill's id is worked out from its stored terms, whatever key Stellar answers it under", async () => {
  await using w = await world();
  const s = await planned(w);
  const id = "ab".repeat(32);
  await register(w, s, 1, id);
  const real = w.chain.open(termsOf(s, at(s)));
  // The right terms under the wrong key.
  w.chain.set(id, w.chain.stored(real));
  w.wait(3);
  const now = await see(w, s.id);
  expect([at(now).waybillId, at(now).status]).toEqual([null, "planned"]);
  expect(now.log?.at(-1)).toMatchObject({ kind: "waybill.refused", position: 1 });
});

test("12 · locked terms are shown as locked, with the plan beside them", async () => {
  await using w = await world();
  const s = await planned(w);
  await lock(w, s, 0, { delivery_fee: "400000000" });
  await lock(w, s, 1);
  const now = await see(w, s.id, "hub");
  expect(now.trips[0]?.terms.deliveryFee).toBe("400000000");
  expect(now.trips[0]?.planned).toEqual(at(s).terms);
  expect(now.trips[1]?.terms).toEqual(at(s, 1).terms);
  expect(now.trips[1]).not.toHaveProperty("planned");
});

test("13 · a trip that finished while nobody looked shows its end and its times", async () => {
  await using w = await world();
  const s = await planned(w);
  const id = await lock(w, s);
  const [picked, delivered, closed] = [START + 100, START + 700, START + 900];
  w.chain.set(id, { state: "cold", picked, delivered, closed, root: "be".repeat(32) });
  w.wait(3 * 86_400);
  await w.signIn("shipper");
  const now = await see(w, s.id);
  expect(at(now)).toMatchObject({
    status: "cold",
    pickedAt: picked,
    deliveredAt: delivered,
    closedAt: closed,
    root: "be".repeat(32),
  });
  expect(now.log?.filter((l) => l.kind.startsWith("trip.")).map((l) => [l.kind, l.at])).toEqual([
    ["trip.picked", picked],
    ["trip.delivered", delivered],
    ["trip.closed", closed],
  ]);
  // The end is final, so the ledger is not asked again.
  const asked = w.chain.calls.length;
  w.wait(10);
  expect((await see(w, s.id)).ledger).toEqual({ stale: false, reason: null, ledger: null, at: null });
  expect(w.chain.calls).toHaveLength(asked);
});

test("14 · an answer from an older ledger changes nothing", async () => {
  await using w = await world();
  const s = await planned(w);
  const id = await lock(w, s);
  w.chain.set(id, { state: "delivered", picked: START + 1, delivered: START + 2 });
  const now = at(await see(w, s.id));
  expect(now.status).toBe("delivered");
  w.chain.set(id, { state: "moving", delivered: 0 });
  w.chain.at.ledger = (now.seenLedger ?? 0) - 1;
  w.wait(3);
  expect(at(await see(w, s.id))).toEqual(now);
});

test("a waybill that Stellar no longer finds keeps its last state and is marked stale", async () => {
  await using w = await world();
  const s = await planned(w);
  const id = await lock(w, s);
  const before = at(await see(w, s.id));
  w.chain.forget(id);
  w.wait(3);
  const now = await see(w, s.id);
  expect([at(now), now.ledger.stale]).toEqual([before, true]);
});

test("15 · each waybill is asked for once, in groups of up to 200", async () => {
  const chain = fakeLedger(vectors.contract.address);
  const read = ledgerReader({
    source: chain.source,
    contract: vectors.contract.address,
    now: () => START,
  });
  const ids = Array.from({ length: 201 }, (_, n) => n.toString(16).padStart(64, "0"));
  const all = await Promise.all([read([...ids, ...ids]), read(ids)]);
  for (const r of all) expect(r).toMatchObject({ stale: false, reason: null, ledger: 1000, at: START });
  expect(chain.calls.map((c) => c.length)).toEqual([200, 1]);
  expect(chain.health()).toBe(1);
  await read(ids.slice(0, 1), true);
  expect(chain.calls).toHaveLength(3);
});

test("15 · companies that look at the same moment share one read", async () => {
  await using w = await world();
  const s = await planned(w);
  await lock(w, s);
  const [asked, clocks] = [w.chain.calls.length, w.chain.health()];
  await Promise.all([
    see(w, s.id),
    see(w, s.id, "hub"),
    see(w, s.id, "carrier1"),
    w.get("shipper", "/shipments"),
    w.read(sealed(), { "steed-read": readToken(key) }),
  ]);
  expect([w.chain.calls.length, w.chain.health()]).toEqual([asked + 1, clocks + 1]);
});

test("16 · with Stellar busy or down, reads answer with the last state and changes answer 503", async () => {
  await using w = await world();
  const s = await planned(w);
  await lock(w, s);
  const before = await see(w, s.id);
  for (const mode of ["busy", "down"] as const) {
    w.chain.answer(mode);
    w.wait(3);
    const now = await see(w, s.id);
    expect(now.ledger).toEqual({ ...before.ledger, stale: true, reason: mode });
    expect(now.trips).toEqual(before.trips);
    expect((await w.get("shipper", "/shipments")).data.ledger).toMatchObject({
      stale: true,
      reason: mode,
    });
    const link = await w.read(sealed(), { "steed-read": readToken(key) });
    expect([link.status, link.data.ledger.stale]).toEqual([200, true]);
    const plan = { attempt: 1, terms: at(s).terms, newCarrier: false, giver: "stop" };
    for (const r of [
      await w.post("shipper", `/shipments/${s.id}/invites/remove`, { slot: "carrier:3" }),
      await w.post("shipper", `/shipments/${s.id}/trips/1/plan`, plan),
      await register(w, s, 1, "ab".repeat(32)),
    ])
      expect(code(r)).toEqual([503, "PENDING_CHAIN"]);
  }
  w.chain.answer("up");
  w.wait(3);
  const after = await see(w, s.id);
  expect({ ...after, ledger: 0 }).toEqual({ ...before, ledger: 0 });
});

test("16 · a Stellar server that never answers costs less than 5 seconds", async () => {
  // A real server that takes the request and says nothing.
  const silent = Bun.serve({ port: 0, idleTimeout: 30, fetch: () => new Promise<Response>(() => {}) });
  try {
    const source = new rpc.Server(silent.url.href, { allowHttp: true });
    await using w = await world({ rpc: source });
    const s = await planned(w);
    await w.query(
      sql`UPDATE steed_ship_trip SET waybill_id = ${"ab".repeat(32)} WHERE shipment_id = ${s.id}`,
    );
    const start = performance.now();
    const [read, change] = await Promise.all([
      w.get("shipper", `/shipments/${s.id}`),
      w.post("shipper", `/shipments/${s.id}/invites/remove`, { slot: "carrier:1" }),
    ]);
    expect(performance.now() - start).toBeLessThan(5_000);
    expect([read.status, read.data.ledger]).toEqual([
      200,
      { stale: true, reason: "down", ledger: null, at: null },
    ]);
    expect(code(change)).toEqual([503, "PENDING_CHAIN"]);
  } finally {
    await silent.stop(true);
  }
}, 15_000);

test("17 · nothing here simulates, signs or sends a transaction", () => {
  const folder = join(import.meta.dir, "../src");
  const files = readdirSync(folder, { recursive: true, encoding: "utf8" }).filter((f) =>
    /\.ts$/.test(f),
  );
  const source = files.map((f) => readFileSync(join(folder, f), "utf8"));
  expect(source.length).toBeGreaterThan(5);
  for (const word of [
    "simulateTransaction",
    "sendTransaction",
    "prepareTransaction",
    "TransactionBuilder",
    "Keypair.fromSecret",
    "Keypair.fromRawEd25519Seed",
    "Keypair.random",
    ".sign(",
    "signMessage",
  ])
    expect([word, source.filter((text) => text.includes(word)).length]).toEqual([word, 0]);
});

test("6 · a refunded trip is replaced once, and the old carrier keeps its own trip", async () => {
  await using w = await world();
  const s = await planned(w);
  const id = await lock(w, s, 1);
  const terms = { ...at(s, 1).terms, deliveryFee: "600000000" };
  const plan = (attempt: number, more: object = {}) =>
    w.post("shipper", `/shipments/${s.id}/trips/2/plan`, {
      attempt,
      terms,
      newCarrier: true,
      giver: "stop",
      ...more,
    });
  // Withdraw first, open second. The money of the first try is still locked here.
  expect(code(await plan(1))).toEqual(applied);
  expect(code(await plan(0))).toEqual(applied);
  w.chain.set(id, { state: "refunded", closed: START + 50 });
  expect(code(await plan(2))).toEqual(applied);
  expect(code(await plan(1, { giver: "carrier" }))).toEqual([400, "BAD_REQUEST"]);
  const r = await plan(1);
  expect(r.status).toBe(200);
  const tries = (r.data as Shipment).trips.filter((t) => t.position === 2);
  expect(tries.map((t) => [t.attempt, t.live, t.status, t.carrier?.address ?? null])).toEqual([
    [0, false, "refunded", address("carrier2")],
    [1, true, "planned", null],
  ]);
  expect(tries[1]).toMatchObject({ mode: at(s, 1).mode, terms });
  expect(r.data.log.some((l: { kind: string }) => l.kind === "trip.replaced")).toBeTrue();
  await fill(w, s.id, [["carrier:2", "carrier2b"]]);
  const old = await see(w, s.id, "carrier2");
  expect(old.trips.map((t) => [t.position, t.attempt])).toEqual([[2, 0]]);
  const fresh = await see(w, s.id, "carrier2b");
  expect(fresh.trips.map((t) => [t.position, t.attempt])).toEqual([[2, 1]]);
  expect(JSON.stringify(old)).not.toContain(address("carrier2b"));
  // The new try links by its own nonce.
  const now = await see(w, s.id);
  await lock(w, { ...now, trips: now.trips.filter((t) => t.live) }, 1);
  expect((await see(w, s.id, "carrier2b")).trips[0]?.status).toBe("open");
});

test("a new carrier can take the box from the last one, and a late trip can be planned again", async () => {
  await using w = await world();
  const s = await planned(w);
  const id = await lock(w, s);
  w.chain.set(id, { state: "refunded", picked: START + 5, closed: START + 50 });
  const later = { ...at(s).terms, pickupBy: w.now() + 900, deliverBy: w.now() + 1800 };
  const url = `/shipments/${s.id}/trips/1/plan`;
  const body = { attempt: 1, terms: later, newCarrier: true, giver: "carrier" };
  // The carrier that has the box cannot hand it to itself.
  expect(code(await w.post("shipper", url, { ...body, newCarrier: false }))).toEqual([
    400,
    "BAD_REQUEST",
  ]);
  const r = await w.post("shipper", url, body);
  expect(at(r.data)).toMatchObject({
    attempt: 1,
    giver: { address: address("carrier1") },
    carrier: null,
  });
  const [token] = await invite(w, s.id, [["carrier:1", "carrier1"]]);
  expect(code(await w.post("carrier1", "/invites/accept", { token }))).toEqual([400, "BAD_REQUEST"]);
  await fill(w, s.id, [["carrier:1", "carrier2b"]]);
  // Not on the ledger yet, so the same try is edited. A make-up has no pickup fee and a bonus of one stroop.
  await register(w, s, 1, "ab".repeat(32), 1);
  const makeUp = { ...later, pickupFee: "0", bonus: "1", mode: "drone" };
  const again = await w.post("shipper", url, {
    attempt: 1,
    terms: makeUp,
    newCarrier: false,
    giver: "shipper",
  });
  const { mode, ...terms } = makeUp;
  expect(at(again.data)).toMatchObject({
    attempt: 1,
    waybillId: null,
    status: "planned",
    mode,
    terms,
    giver: { address: address("shipper") },
    carrier: { address: address("carrier2b") },
  });
  expect(again.data.trips.filter((t: Trip) => t.position === 1)).toHaveLength(2);
});

test("a trip is tried five times at most", async () => {
  await using w = await world();
  let s = await planned(w);
  for (let attempt = 0; attempt < 5; attempt++) {
    const id = await lock(w, { ...s, trips: s.trips.filter((t) => t.live) });
    w.chain.set(id, { state: "refunded", closed: w.now() });
    const r = await w.post("shipper", `/shipments/${s.id}/trips/1/plan`, {
      attempt: attempt + 1,
      terms: at(s).terms,
      newCarrier: false,
      giver: "stop",
    });
    if (attempt === 4) expect(r.status).toBe(400);
    else {
      expect(r.status).toBe(200);
      s = r.data;
    }
  }
});

test("a draft's trip plan is changed with the whole plan, and not here", async () => {
  await using w = await world();
  const { id, trips } = await create(w);
  const body = { attempt: 0, terms: trips[0]?.terms, newCarrier: false, giver: "stop" };
  expect(code(await w.post("shipper", `/shipments/${id}/trips/1/plan`, body))).toEqual([
    400,
    "BAD_REQUEST",
  ]);
  expect(code(await w.post("shipper", `/shipments/${id}/trips/9/plan`, body))).toEqual(none);
});
