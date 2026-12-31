import { expect, test } from "bun:test";
import type { InvitePreview } from "@steed/sdk/shipment-wire";
import { origin } from "../../../apps/api/test/browser.ts";
import {
  address,
  create,
  DRAFT,
  fill,
  invite,
  key,
  places,
  ready,
  sealed,
  type Who,
  world,
} from "./world.ts";

const code = (r: { status: number; data: { error?: { code: string } } | null }) => [
  r.status,
  r.data?.error?.code,
];
const bad = [400, "BAD_REQUEST"];
const trip = DRAFT.trips[0];

test("the way a trip travels is one of four words, and a fifth is refused", async () => {
  await using w = await world();
  for (const mode of ["boat", "truck", "drone", "other"])
    expect(
      (await create(w, "shipper", { ...DRAFT, trips: [{ ...trip, mode }, ...DRAFT.trips.slice(1)] }))
        .trips[0]?.mode,
    ).toBe(mode as "boat");
  for (const mode of ["train", "Boat", "", null, undefined])
    expect(
      code(
        await w.post("shipper", "/shipments", {
          ...DRAFT,
          trips: [{ ...trip, mode }, ...DRAFT.trips.slice(1)],
        }),
      ),
    ).toEqual(bad);
});

test("a repeated create makes one shipment, and its key cannot name another", async () => {
  await using w = await world();
  const headers = { "idempotency-key": "order-204-first" };
  const all = await Promise.all(
    Array.from({ length: 5 }, () => w.post("shipper", "/shipments", DRAFT, headers)),
  );
  expect(new Set(all.map((r) => r.data.id)).size).toBe(1);
  expect(all.map((r) => r.status)).toEqual([201, 201, 201, 201, 201]);
  const other = { ...DRAFT, stops: DRAFT.stops.map((s) => ({ ...s, place: "Elsewhere" })) };
  expect(code(await w.post("shipper", "/shipments", other, headers))).toEqual([
    409,
    "IDEMPOTENCY_CONFLICT",
  ]);
  // The key is the company's own. Another company may use the same words.
  const own = await w.post("carrier1", "/shipments", DRAFT, headers);
  expect([own.status, own.data.id === all[0]?.data.id]).toEqual([201, false]);
});

test("a draft keeps the order's exact text, and one that does not hold together is refused", async () => {
  await using w = await world();
  const spaced = DRAFT.orderFile.replace('"v":1', '"v" :  1');
  const s = await create(w, "shipper", { ...DRAFT, orderFile: spaced });
  expect(s.orderFile).toBe(spaced);
  expect([s.number, s.revision, s.shipmentId, s.key]).toEqual(["204", 0, null, undefined]);
  const file = JSON.parse(DRAFT.orderFile);
  const again = (change: object) => ({ ...DRAFT, orderFile: JSON.stringify({ ...file, ...change }) });
  for (const draft of [
    { ...DRAFT, stops: DRAFT.stops.slice(1) },
    { ...DRAFT, trips: [], stops: DRAFT.stops.slice(0, 1) },
    { ...DRAFT, orderFile: "not json" },
    { ...DRAFT, orderFile: "null" },
    again({ v: 2 }),
    again({ extra: 1 }),
    again({ goods: [] }),
    again({ goods: [{ name: "Vials", quantity: 1.5, unit: "doses" }] }),
    again({ goods: [{ name: "Vials", quantity: -1, unit: "doses" }] }),
    { ...DRAFT, trips: [{ ...trip, bonus: "0" }, ...DRAFT.trips.slice(1)] },
    { ...DRAFT, trips: [{ ...trip, bonus: "1.5" }, ...DRAFT.trips.slice(1)] },
    { ...DRAFT, trips: [{ ...trip, bonus: 200000000 }, ...DRAFT.trips.slice(1)] },
    { ...DRAFT, trips: [{ ...trip, deliverBy: trip?.pickupBy }, ...DRAFT.trips.slice(1)] },
  ])
    expect(code(await w.post("shipper", "/shipments", draft))).toEqual(bad);
});

test("no text that another company reads may hold a sign that turns the words beside it round", async () => {
  await using w = await world();
  const turned = "Kiln \u202EHill";
  const order = JSON.parse(DRAFT.orderFile);
  for (const draft of [
    { ...DRAFT, stops: [{ name: turned, place: "Brinsford" }, ...DRAFT.stops.slice(1)] },
    { ...DRAFT, stops: [{ name: "Kiln Hill", place: turned }, ...DRAFT.stops.slice(1)] },
    ...[
      { number: turned },
      { deliverTo: turned },
      { note: turned },
      { goods: [{ ...order.goods[0], name: turned }] },
      { goods: [{ ...order.goods[0], unit: turned }] },
    ].map((change) => ({ ...DRAFT, orderFile: JSON.stringify({ ...order, ...change }) })),
  ])
    expect(code(await w.post("shipper", "/shipments", draft))).toEqual(bad);
  expect(code(await w.post("shipper", "/company", { name: turned }))).toEqual(bad);
  const { id } = (await w.post("shipper", "/shipments", DRAFT)).data;
  const invites = [{ slot: "stop:1", label: turned }];
  expect(code(await w.post("shipper", `/shipments/${id}/invites`, { invites }))).toEqual(bad);
});

test("a plan keeps the companies whose place is still there, and an old revision is refused", async () => {
  await using w = await world();
  const { id } = await create(w);
  await fill(w, id, places);
  const at = `/shipments/${id}`;
  const s = (await w.get("shipper", at)).data;
  const shorter = {
    ...DRAFT,
    stops: DRAFT.stops.slice(0, 3),
    trips: DRAFT.trips.slice(0, 2),
  };
  expect(code(await w.post("shipper", `${at}/plan`, { revision: s.revision + 1, ...shorter }))).toEqual([
    409,
    "STALE_REVISION",
  ]);
  const r = await w.post("shipper", `${at}/plan`, { revision: s.revision, ...shorter });
  expect(r.data.trips.map((t: { carrier: { address: string } }) => t.carrier.address)).toEqual([
    address("carrier1"),
    address("carrier2"),
  ]);
  expect(r.data.trips[1].receiver.address).toBe(address("depot"));
  expect(r.data.revision).toBe(s.revision + 1);
  expect((await w.get("clinic", at)).status).toBe(404);
  expect((await w.get("carrier3", at)).status).toBe(404);
  const back = await w.post("shipper", `${at}/plan`, { revision: r.data.revision, ...DRAFT });
  expect(back.data.trips[2].carrier).toBeNull();
  expect(back.data.stops[3].company).toBeNull();
  expect(back.data.stops[2].company.address).toBe(address("depot"));
  expect(back.data.log.map((l: { kind: string }) => l.kind)).toEqual([
    "order.written",
    "invites.sent",
    ...Array(7).fill("invite.accepted"),
    "plan.changed",
    "plan.changed",
  ]);
});

test("sealing needs both ends, the right id and no second key, and then fixes the order", async () => {
  await using w = await world();
  const { id } = await create(w);
  const at = `/shipments/${id}`;
  const seal = { key, shipmentId: sealed() };
  await fill(w, id, places.slice(0, 3));
  expect(code(await w.post("shipper", `${at}/seal`, seal))).toEqual(bad);
  await fill(w, id, places.slice(3));
  for (const wrong of [
    { key: "4c".repeat(32), shipmentId: seal.shipmentId },
    { key, shipmentId: "ab".repeat(32) },
  ])
    expect(code(await w.post("shipper", `${at}/seal`, wrong))).toEqual([409, "SOURCE_MISMATCH"]);
  const s = (await w.post("shipper", `${at}/seal`, seal)).data;
  expect([s.shipmentId, s.key]).toEqual([seal.shipmentId, key]);
  expect((await w.post("shipper", `${at}/seal`, seal)).data).toEqual(s);
  const applied = [409, "ALREADY_APPLIED"];
  expect(
    code(await w.post("shipper", `${at}/seal`, { key: "4c".repeat(32), shipmentId: seal.shipmentId })),
  ).toEqual(applied);
  expect(code(await w.post("shipper", `${at}/delete`))).toEqual(applied);
  const other = { ...DRAFT, orderFile: DRAFT.orderFile.replace("400", "40") };
  expect(code(await w.post("shipper", `${at}/plan`, { revision: s.revision, ...other }))).toEqual(
    applied,
  );
  // The lock writes the real deadlines after sealing.
  const real = DRAFT.trips.map((t) => ({
    ...t,
    pickupBy: t.pickupBy + w.now(),
    deliverBy: t.deliverBy + w.now(),
  }));
  const locked = await w.post("shipper", `${at}/plan`, { revision: s.revision, ...DRAFT, trips: real });
  expect(locked.data.trips[0].terms.pickupBy).toBe(w.now() + 600);
  expect(locked.data.shipmentId).toBe(seal.shipmentId);
  expect((await w.get("carrier1", at)).data).not.toHaveProperty("key");
});

test("only the shipper deletes a draft, and then it is gone", async () => {
  await using w = await world();
  const { id } = await create(w);
  await fill(w, id, places.slice(0, 1));
  expect((await w.post("factory", `/shipments/${id}/delete`)).status).toBe(404);
  expect((await w.post("shipper", `/shipments/${id}/delete`)).data).toEqual({
    me: address("shipper"),
    ok: true,
  });
  expect((await w.get("shipper", `/shipments/${id}`)).status).toBe(404);
  expect((await w.get("factory", `/shipments/${id}`)).status).toBe(404);
});

test("30 · three companies race for one invitation and one gets it", async () => {
  await using w = await world();
  const { id } = await create(w);
  const [token] = await invite(w, id, [["carrier:1", "carrier1"]]);
  const racers: Who[] = ["carrier1", "carrier2", "carrier3"];
  const all = await Promise.all(racers.map((who) => w.post(who, "/invites/accept", { token })));
  expect(all.map((r) => r.status).sort()).toEqual([200, 404, 404]);
  const winner = racers[all.findIndex((r) => r.status === 200)] as Who;
  expect((await w.get("shipper", `/shipments/${id}`)).data.trips[0].carrier.address).toBe(
    address(winner),
  );
  for (const who of racers)
    expect((await w.get(who, `/shipments/${id}`)).status).toBe(who === winner ? 200 : 404);
  expect((await w.post(winner, "/invites/accept", { token })).data).toEqual({ me: address(winner), id });
});

test("31 · a used, expired, replaced or removed invitation is refused", async () => {
  await using w = await world();
  const { id } = await create(w);
  const at = `/shipments/${id}`;
  const accept = (who: Who, token?: string) => w.post(who, "/invites/accept", { token });
  const see = async (token = "") => code(await w.read("invite", { "steed-invite": token }));
  const gone = [404, "NOT_FOUND"];
  const [old] = await invite(w, id, [["carrier:1", "carrier1"]]);
  const [fresh] = await invite(w, id, [["carrier:1", "carrier1"]]);
  expect([await see(old), code(await accept("carrier1", old))]).toEqual([gone, gone]);
  expect((await accept("carrier1", fresh)).status).toBe(200);
  expect([await see(fresh), code(await accept("carrier2", fresh))]).toEqual([gone, gone]);
  // A held place takes no second invitation until the company in it is removed.
  const again = { invites: [{ slot: "carrier:1", label: "Another" }] };
  expect(code(await w.post("shipper", `${at}/invites`, again))).toEqual([409, "ALREADY_APPLIED"]);
  for (const slot of ["stop:6", "stop:4", "carrier:4"]) {
    const nowhere = { invites: [{ slot, label: "Nobody" }] };
    expect([slot, ...code(await w.post("shipper", `${at}/invites`, nowhere))]).toEqual([slot, ...bad]);
  }
  await w.post("shipper", `${at}/invites/remove`, { slot: "carrier:1" });
  expect([await see(fresh), code(await accept("carrier1", fresh))]).toEqual([gone, gone]);
  const [late] = await invite(w, id, [["carrier:1", "carrier1"]]);
  w.wait(72 * 3600);
  await w.signIn("carrier1");
  const over = [409, "EXPIRED"];
  expect([await see(late), code(await accept("carrier1", late))]).toEqual([over, over]);
});

test("a carrier that is the shipper or a stop of its own trip is refused", async () => {
  await using w = await world();
  const { id } = await create(w);
  await fill(w, id, [["stop:1", "hub"]]);
  const refused = async (slot: string, who: Who) => {
    const [token] = await invite(w, id, [[slot, who]]);
    expect(code(await w.post(who, "/invites/accept", { token }))).toEqual(bad);
  };
  await refused("carrier:1", "shipper");
  await refused("carrier:1", "hub");
  await refused("carrier:2", "hub");
  await fill(w, id, [["carrier:3", "hub"]]);
  await refused("stop:2", "hub");
  await refused("stop:3", "hub");
  // The shipper may be a stop, and one company may be a stop and the carrier of another trip.
  await fill(w, id, [["stop:0", "shipper"]]);
  const s = (await w.get("shipper", `/shipments/${id}`)).data;
  expect([s.role, s.trips[0].giver.address]).toEqual(["shipper", address("shipper")]);
});

test("32 · an invitation shows the shipper, the place and a carrier's pay, and nothing else", async () => {
  await using w = await world();
  const { id } = await create(w);
  const [carrier, stop] = await invite(w, id, [
    ["carrier:2", "carrier2"],
    ["stop:3", "clinic"],
  ]);
  const r = await w.read("invite", { "steed-invite": carrier ?? "" });
  expect(r.cookies).toEqual([]);
  const { mode: _, ...terms } = DRAFT.trips[1] as (typeof DRAFT.trips)[number];
  expect(r.data).toEqual({
    shipper: { address: address("shipper"), name: null },
    label: "for carrier2",
    role: "carrier",
    position: 2,
    tripCount: 3,
    from: DRAFT.stops[1] ?? null,
    to: DRAFT.stops[2] ?? null,
    terms,
    shipperSigns: null,
    expiresAt: w.now() + 72 * 3600,
  } satisfies InvitePreview);
  const s = await w.read("invite", { "steed-invite": stop ?? "" });
  expect(s.data).toMatchObject({
    role: "stop",
    position: 3,
    terms: null,
    from: DRAFT.stops[2],
    to: null,
  });
  for (const secret of ["Vaccine", "doses", "204", id, DRAFT.trips[0]?.deliveryFee ?? "", key])
    for (const text of [r.text, s.text]) expect(text).not.toContain(secret);
  for (const token of ["", "x", "0".repeat(64)])
    expect(code(await w.read("invite", { "steed-invite": token }))).toEqual([404, "NOT_FOUND"]);
});

test("a carrier reads before it accepts whether the shipper signs for its delivery", async () => {
  await using w = await world();
  const { id } = await create(w);
  const [first, second, stop] = await invite(w, id, [
    ["carrier:1", "carrier1"],
    ["carrier:2", "carrier2"],
    ["stop:0", "factory"],
  ]);
  const says = async (token = "") =>
    (await w.read("invite", { "steed-invite": token })).data.shipperSigns;
  expect([await says(first), await says(second), await says(stop)]).toEqual([null, null, null]);
  await fill(w, id, [
    ["stop:1", "hub"],
    ["stop:2", "shipper"],
  ]);
  expect([await says(first), await says(second), await says(stop)]).toEqual([false, true, null]);
});

test("a body over 16,384 bytes is refused", async () => {
  await using w = await world();
  const r = await w.app.request("/api/v1/shipments", {
    method: "POST",
    headers: {
      origin,
      "content-type": "application/json",
      cookie: [...w.browser.jar].map(([k, v]) => `${k}=${v}`).join("; "),
      "steed-seat": "1",
      "x-csrf-token": w.browser.tokens.get(1) ?? "",
      "idempotency-key": "a-large-body",
    },
    body: JSON.stringify({ ...DRAFT, note: "x".repeat(16_384) }),
  });
  expect(r.status).toBe(400);
});

test("a finished setup reads the same for every company that is part of it", async () => {
  await using w = await world();
  const s = await ready(w);
  for (const who of ["factory", "hub", "depot", "clinic", "carrier1", "carrier2", "carrier3"] as Who[]) {
    const r = (await w.get(who, `/shipments/${s.id}`)).data;
    expect([r.me, r.number, r.shipmentId]).toEqual([address(who), "204", s.shipmentId]);
  }
});
