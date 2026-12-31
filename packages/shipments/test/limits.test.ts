import { expect, spyOn, test } from "bun:test";
import { vault } from "@steed/db/private";
import { readToken } from "@steed/sdk/shipment";
import type { Shipment, Trip } from "@steed/sdk/shipment-wire";
import { networkOf } from "../src/limits.ts";
import { termsOf } from "./ledger.ts";
import {
  address,
  create,
  DRAFT,
  encryptionKey,
  invite,
  key,
  pair,
  planned,
  ready,
  sealed,
  sql,
  type World,
  world,
} from "./world.ts";

const DAY = 86_400;
const code = (r: { status: number; data: { error?: { code: string } } | null }) => [
  r.status,
  r.data?.error?.code,
];
const full = [429, "LIMIT_EXCEEDED"];
const bad = [400, "BAD_REQUEST"];
const count = async (w: World, table: string, where = sql`1 = 1`) => {
  const [row] = await w.query<{ n: number }>(
    sql`SELECT COUNT(*) AS n FROM ${sql.raw(`steed_ship_${table}`)} WHERE scope = ${w.scope} AND ${where}`,
  );
  return Number(row?.n);
};
const spend = (w: World, bucket: string, spent: number) =>
  w.query(sql`INSERT INTO steed_ship_limit(scope, bucket, day, spent)
    VALUES (${w.scope}, ${bucket}, ${Math.floor(w.now() / DAY)}, ${spent})
    ON CONFLICT(scope, bucket, day) DO UPDATE SET spent = ${spent}`);
const twenty = <T>(work: (n: number) => Promise<T>) =>
  Promise.all(Array.from({ length: 20 }, (_, n) => work(n)));
const passed = (all: { status: number }[]) => {
  expect(all.every((r) => r.status === 429 || r.status < 300)).toBeTrue();
  return all.filter((r) => r.status < 300).length;
};

test("35 · a company makes 10 shipments and 200 changes a day, also when requests arrive together", async () => {
  await using w = await world();
  expect(passed(await twenty(() => w.post("shipper", "/shipments", DRAFT)))).toBe(10);
  expect(await count(w, "shipment")).toBe(10);
  expect((await w.post("carrier1", "/shipments", DRAFT)).status).toBe(201);
  await spend(w, `change|${address("carrier1")}`, 195);
  expect(passed(await twenty((n) => w.post("carrier1", "/company", { name: `Name ${n}` })))).toBe(5);
  // A refused change costs nothing, and a new day starts at zero.
  expect(code(await w.post("shipper", "/shipments", DRAFT))).toEqual(full);
  w.wait(DAY);
  await w.signIn("shipper");
  expect((await w.post("shipper", "/shipments", DRAFT)).status).toBe(201);
});

test("35 · one network address makes 40 shipments and 2,000 changes a day, whoever it signs in as", async () => {
  await using w = await world();
  const from = { "x-forwarded-for": "203.0.113.9, 10.0.0.1" };
  await w.post("shipper", "/shipments", DRAFT, from);
  await w.post("shipper", "/company", { name: "Alder Vale" }, from);
  const nets = await w.query<{ bucket: string }>(
    sql`SELECT bucket FROM steed_ship_limit WHERE scope = ${w.scope} AND bucket LIKE '%|net|%' ORDER BY bucket`,
  );
  expect(nets).toHaveLength(2);
  expect(JSON.stringify(nets)).not.toContain("203.0.113.9");
  const [change, fresh] = nets.map((n) => n.bucket) as [string, string];
  await spend(w, fresh, 33);
  const companies = ["shipper", "carrier1", "hub"] as const;
  const who = (n: number) => companies[n % 3] ?? "shipper";
  expect(passed(await twenty((n) => w.post(who(n), "/shipments", DRAFT, from)))).toBe(7);
  await spend(w, change, 1995);
  const rename = (n: number) => w.post(who(n), "/company", { name: `Name ${n}` }, from);
  expect(passed(await twenty(rename))).toBe(5);
  const other = { "x-forwarded-for": "203.0.113.10" };
  expect((await w.post("shipper", "/shipments", DRAFT, other)).status).toBe(201);
  expect((await w.post("shipper", "/shipments", DRAFT)).status).toBe(201);
});

test("a request without a network address is counted by the other limits, and the log says so once an hour", async () => {
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    let time = 2_000_000_000;
    const ctx = { vault: vault(encryptionKey, "test"), now: () => time };
    expect(networkOf(ctx, "203.0.113.9")).toMatch(/^[\w-]{43}$/);
    expect(warn).not.toHaveBeenCalled();
    for (const none of [undefined, "", " , 10.0.0.1"]) expect(networkOf(ctx, none)).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0])).toContain("without a network address");
    time += 3_600;
    networkOf(ctx, undefined);
    expect(warn).toHaveBeenCalledTimes(2);
  } finally {
    warn.mockRestore();
  }
});

test("35 · everyone together makes 500 shipments and 3,000 new names a day", async () => {
  await using w = await world();
  await spend(w, "new|all", 495);
  const companies = ["shipper", "carrier1", "hub"] as const;
  expect(passed(await twenty((n) => w.post(companies[n % 3] ?? "hub", "/shipments", DRAFT)))).toBe(5);
  await spend(w, "name|all", 2999);
  expect((await w.post("shipper", "/company", { name: "Alder Vale" })).status).toBe(200);
  expect(code(await w.post("hub", "/company", { name: "Pier 9" }))).toEqual(full);
  // A company that has a name may still change it.
  expect((await w.post("shipper", "/company", { name: "Alder Vale Medical" })).status).toBe(200);
});

test("a repeated create costs nothing", async () => {
  await using w = await world();
  const headers = { "idempotency-key": "order-204-once" };
  for (let n = 0; n < 15; n++)
    expect((await w.post("shipper", "/shipments", DRAFT, headers)).status).toBe(201);
});

test("36 · each size is accepted at its cap and refused at one over", async () => {
  await using w = await world();
  const { id } = await create(w);
  const trip = DRAFT.trips[0] as (typeof DRAFT.trips)[number];
  const stop = DRAFT.stops[0] as (typeof DRAFT.stops)[number];
  const line = { name: "Vials", quantity: 1, unit: "doses" };
  const file = (change: object) => JSON.stringify({ ...JSON.parse(DRAFT.orderFile), ...change });
  const long = (bytes: number) => {
    const short = Buffer.byteLength(file({ note: "" }));
    return file({ note: "x".repeat(bytes - short) });
  };
  const trips = (n: number) => ({
    ...DRAFT,
    trips: Array(n).fill(trip),
    stops: Array(n + 1).fill(stop),
  });
  const first = (change: object) => ({
    ...DRAFT,
    stops: [{ ...stop, ...change }, ...DRAFT.stops.slice(1)],
  });
  for (const [ok, over] of [
    [trips(6), trips(7)],
    [
      { ...DRAFT, orderFile: long(4000) },
      { ...DRAFT, orderFile: long(4001) },
    ],
    [
      { ...DRAFT, orderFile: file({ goods: Array(20).fill(line) }) },
      { ...DRAFT, orderFile: file({ goods: Array(21).fill(line) }) },
    ],
    [first({ name: "n".repeat(60) }), first({ name: "n".repeat(61) })],
    [first({ place: "p".repeat(80) }), first({ place: "p".repeat(81) })],
  ]) {
    expect((await w.post("shipper", "/shipments", ok)).status).toBe(201);
    expect(code(await w.post("shipper", "/shipments", over))).toEqual(bad);
  }
  for (const [n, status] of [
    [60, 200],
    [61, 400],
  ] as const) {
    expect((await w.post("shipper", "/company", { name: "n".repeat(n) })).status).toBe(status);
    const invites = [{ slot: "stop:1", label: "l".repeat(n) }];
    expect((await w.post("shipper", `/shipments/${id}/invites`, { invites })).status).toBe(status);
  }
});

test("36 · the log stops at 100 rows and changes still work", async () => {
  await using w = await world();
  const { id } = await create(w);
  await w.query(sql`UPDATE steed_ship_shipment SET sequence = 99 WHERE id = ${id}`);
  await invite(w, id, [["stop:1", "hub"]]);
  await invite(w, id, [["stop:2", "depot"]]);
  expect(await count(w, "log", sql`shipment_id = ${id}`)).toBe(2);
  expect((await w.get("shipper", `/shipments/${id}`)).data.invites).toHaveLength(2);
});

test("36 · a shipment has 12 tries in all", async () => {
  await using w = await world();
  const s = await ready(w);
  for (let n = 0; n < 9; n++)
    await w.query(sql`INSERT INTO steed_ship_trip(scope, id, shipment_id, position, attempt, live, pickup_by,
        deliver_by, terms_box)
      SELECT scope, ${`filler-${n}`}, shipment_id, ${4 + Math.floor(n / 5)}, ${n % 5}, 0, 1, 2, terms_box
      FROM steed_ship_trip WHERE shipment_id = ${s.id} AND position = 1`);
  await w.query(sql`UPDATE steed_ship_trip SET waybill_id = ${"ab".repeat(32)}, state = 'refunded'
    WHERE shipment_id = ${s.id} AND position = 1`);
  // The copied rows only fill the count. Their boxes belong to another row, so they are given their own.
  const box = vault(encryptionKey, w.scope);
  const plan = { ...DRAFT.trips[0], mode: undefined };
  for (let n = 0; n < 9; n++)
    await w.query(sql`UPDATE steed_ship_trip
      SET terms_box = ${box.seal("ship-trip", `filler-${n}`, { plan, mode: "boat", from: "stop" })}
      WHERE scope = ${w.scope} AND id = ${`filler-${n}`}`);
  const body = { attempt: 1, terms: s.trips[0]?.terms, newCarrier: false, giver: "stop" };
  expect(code(await w.post("shipper", `/shipments/${s.id}/trips/1/plan`, body))).toEqual(full);
});

test("37 · an idle draft is not served after 7 days, and the next new shipment deletes it", async () => {
  await using w = await world();
  const { id } = await create(w);
  await invite(w, id, [["stop:1", "hub"]]);
  w.wait(7 * DAY);
  await w.signIn("shipper");
  await w.signIn("hub");
  expect((await w.get("shipper", `/shipments/${id}`)).status).toBe(404);
  expect((await w.get("shipper", "/shipments")).data.shipments).toEqual([]);
  expect(await count(w, "shipment")).toBe(1);
  await create(w, "hub");
  for (const table of ["trip", "invite", "log"])
    expect(await count(w, table, sql`shipment_id = ${id}`)).toBe(0);
  expect(await count(w, "shipment")).toBe(1);
  // Counters older than two days went too.
  expect(await count(w, "limit", sql`day < ${Math.floor(w.now() / DAY)}`)).toBe(0);
});

test("37 · a waybill on the ledger keeps a shipment 30 days past its last closing time", async () => {
  await using w = await world();
  const s = await ready(w);
  const trip = s.trips[0] as Trip;
  const deadline = w.now() + 5 * DAY;
  const id = w.chain.open(termsOf(s, trip, { deliver_by: deadline }));
  await w.post("shipper", `/shipments/${s.id}/trips/1/waybill`, { attempt: 0, waybillId: id });
  const end = deadline + trip.terms.proveSecs + 30 * DAY;
  const now = (await w.get("shipper", `/shipments/${s.id}`)).data as Shipment;
  expect([now.trips[0]?.status, now.expiresAt]).toEqual(["open", end]);
  // A later change does not shorten that.
  const removed = await w.post("shipper", `/shipments/${s.id}/invites/remove`, { slot: "carrier:3" });
  expect(removed.data.expiresAt).toBe(end);
  w.wait(end - w.now() - 1);
  await w.signIn("shipper");
  expect((await w.get("shipper", `/shipments/${s.id}`)).data.expiresAt).toBe(end);
  w.wait(1);
  expect((await w.get("shipper", `/shipments/${s.id}`)).status).toBe(404);
  await w.ships.sweep();
  expect(await count(w, "shipment")).toBe(0);
});

test("37 · a shipment whose waybill nobody saw land is looked up before it is deleted", async () => {
  await using w = await world();
  const s = await ready(w);
  const trip = s.trips[0] as Trip;
  const terms = termsOf(s, trip, { deliver_by: w.now() + 6 * DAY });
  await w.post("shipper", `/shipments/${s.id}/trips/1/waybill`, {
    attempt: 0,
    waybillId: w.chain.idOf(terms),
  });
  w.chain.open(terms);
  w.wait(7 * DAY);
  w.chain.answer("down");
  await w.ships.sweep();
  expect(await count(w, "shipment")).toBe(1);
  w.chain.answer("up");
  w.wait(3);
  await w.ships.sweep();
  await w.signIn("shipper");
  expect((await w.get("shipper", `/shipments/${s.id}`)).data.trips[0].status).toBe("open");
});

test("a company name in no shipment goes after 30 days", async () => {
  await using w = await world();
  await w.post("shipper", "/company", { name: "Alder Vale" });
  await w.post("hub", "/company", { name: "Pier 9" });
  w.wait(29 * DAY);
  await w.signIn("shipper");
  await create(w);
  w.wait(DAY);
  await w.ships.sweep();
  expect(await count(w, "company")).toBe(1);
  await w.signIn("shipper");
  expect((await w.get("shipper", "/company")).data.name).toBe("Alder Vale");
});

test("38 · the database holds nothing that was typed in, and no route takes a secret", async () => {
  await using w = await world();
  await w.post("carrier1", "/company", { name: "Brine Line Marine" });
  const s = await ready(w);
  const [token] = await invite(w, (await create(w)).id, [["stop:1", "hub"]]);
  const tables = ["company", "shipment", "trip", "invite", "report", "log", "limit"];
  const dump = JSON.stringify(
    await Promise.all(
      tables.map((t) =>
        w.query(sql`SELECT * FROM ${sql.raw(`steed_ship_${t}`)} WHERE scope = ${w.scope}`),
      ),
    ),
  );
  expect(dump).toContain(address("carrier1"));
  const order = JSON.parse(DRAFT.orderFile);
  for (const secret of [
    "Brine Line",
    "for hub",
    order.goods[0].name,
    order.deliverTo,
    order.note,
    ...DRAFT.stops.flatMap((stop) => [stop.name, stop.place]),
    DRAFT.trips[0]?.deliveryFee ?? "",
    key,
    readToken(key),
    token ?? "",
  ])
    expect([secret, dump.includes(secret)]).toEqual([secret, false]);
  const seed = Buffer.from(pair("hub").rawSecretKey()).toString("hex");
  for (const extra of [
    { secret: seed },
    { logger: seed },
    { readings: [4, 5] },
    { opened: true },
    { seal: 1 },
  ])
    for (const [path, body] of [
      ["/shipments", DRAFT],
      [`/shipments/${s.id}/plan`, { revision: s.revision, ...DRAFT }],
      [`/shipments/${s.id}/seal`, { key, shipmentId: sealed() }],
      [`/shipments/${s.id}/trips/1/waybill`, { attempt: 0, waybillId: key }],
      [
        `/shipments/${s.id}/trips/1/plan`,
        { attempt: 0, terms: s.trips[0]?.terms, newCarrier: false, giver: "stop" },
      ],
      [`/shipments/${s.id}/reports`, { text: "x", signature: `${"A".repeat(86)}==`, note: "" }],
      ["/company", { name: "Alder Vale" }],
    ] as const)
      expect([path, ...code(await w.post("shipper", path, { ...body, ...extra }))]).toEqual([
        path,
        ...bad,
      ]);
});

test("42 · at 2,000 shipments a new one takes the place of the oldest idle draft, and of nothing on the ledger", async () => {
  await using w = await world();
  const s = await planned(w);
  await w.post("shipper", `/shipments/${s.id}/trips/1/waybill`, {
    attempt: 0,
    waybillId: w.chain.open(termsOf(s, s.trips[0] as Trip)),
  });
  await w.query(sql`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1997)
    INSERT INTO steed_ship_shipment(scope, id, shipper, request_key, request_digest, order_box, created_at,
      updated_at, expires_at)
    SELECT s.scope, 'filler-' || n.i, s.shipper, 'filler-' || n.i, s.request_digest, s.order_box, s.created_at - 9,
      s.updated_at - 9, s.expires_at + 99999 FROM n, steed_ship_shipment s WHERE s.id = ${s.id}`);
  await w.query(sql`INSERT INTO steed_ship_trip(scope, id, shipment_id, position, pickup_by, deliver_by, terms_box,
      waybill_id, state)
    SELECT scope, id, id, 1, 1, 2, '', id, 'open' FROM steed_ship_shipment
    WHERE scope = ${w.scope} AND id LIKE 'filler-%'`);
  const older = await create(w, "carrier1");
  w.wait(1);
  const newer = await create(w, "carrier2");
  expect(await count(w, "shipment")).toBe(2000);
  // Nothing has been idle for an hour yet.
  expect(code(await w.post("hub", "/shipments", DRAFT))).toEqual(full);
  w.wait(3600);
  for (const who of ["hub", "depot", "carrier1", "carrier2"] as const) await w.signIn(who);
  await spend(w, `new|${address("depot")}`, 10);
  // A company over its own cap does not push anybody out.
  expect(code(await w.post("depot", "/shipments", DRAFT))).toEqual(full);
  expect(await count(w, "shipment")).toBe(2000);
  // While Stellar is silent, a waybill nobody has seen yet may be there, so its shipment is not pushed out.
  await w.query(sql`UPDATE steed_ship_trip SET waybill_id = ${"ab".repeat(32)}
    WHERE shipment_id IN (${older.id}, ${newer.id}) AND position = 1`);
  w.chain.answer("down");
  expect(code(await w.post("hub", "/shipments", DRAFT))).toEqual(full);
  expect((await w.get("carrier1", `/shipments/${older.id}`)).status).toBe(200);
  w.chain.answer("up");
  w.wait(3);
  expect((await w.post("hub", "/shipments", DRAFT)).status).toBe(201);
  expect((await w.get("carrier1", `/shipments/${older.id}`)).status).toBe(404);
  expect((await w.get("carrier2", `/shipments/${newer.id}`)).status).toBe(200);
  expect((await w.post("hub", "/shipments", DRAFT)).status).toBe(201);
  // Only waybills on the ledger and a draft made just now are left.
  expect(code(await w.post("hub", "/shipments", DRAFT))).toEqual(full);
  expect(await count(w, "shipment", sql`id LIKE 'filler-%' OR id = ${s.id}`)).toBe(1998);
});
