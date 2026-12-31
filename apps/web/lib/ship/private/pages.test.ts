import { expect, test } from "bun:test";
import {
  boxLength,
  orderKey,
  pageKey,
  refOf,
  replyKey,
  reportKey,
  resultSecret,
  sealBox,
  seatSecret,
} from "@steed/sdk/private";
import type { FullPage, Reply, ReportBox, ResultPage, SeatPage } from "@steed/sdk/private-wire";
import { carrierSeed } from "@steed/sdk/shipment";
import type { Statement } from "@steed/sdk/stop-address";
import { ORDER_FILE, SEATS, STOPS, TRIPS } from "../sample";
import type { WrittenSeat, WrittenTrip } from "./book";
import {
  fullPageOf,
  holderOf,
  openFull,
  openReply,
  openReport,
  openResult,
  openSeat,
  type PrivateOrder,
  readText,
  resultPageOf,
  seatPageOf,
} from "./pages";

const root = "5e".repeat(32);
const key = orderKey(root);
const ref = refOf(key);
const who = (name: string) => SEATS.find((s) => s.key === name) ?? SEATS[0]!;
const at = (name: string) => who(name).address;
const shipper = { address: at("shipper"), name: "Alder Vale Medical" };
/** The hub and the depot sign with addresses of their own here. */
const MADE = { hub: at("carrier2b"), depot: "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H" };
const text = JSON.stringify({
  ...JSON.parse(ORDER_FILE),
  stops: STOPS.map(({ name, place }) => ({ name, place })),
});
const signature = `${"A".repeat(86)}==`;
const statementOf = (name: string, address: string, round = 1): Statement => ({
  round,
  company: at(name),
  name: who(name).name,
  address,
  byCompany: `p1.${"a".repeat(900)}`,
  byAddress: signature,
});
function replyOf(slot: string, name: string, round = 1): Reply {
  const address = MADE[name as keyof typeof MADE] ?? at(name);
  return {
    v: 1,
    ref,
    slot,
    round,
    company: { address: at(name), name: who(name).name },
    address,
    statement: address === at(name) ? null : statementOf(name, address, round),
  };
}
const seat = (slot: string, name: string | null, round = 1, end?: "gone" | "past"): WrittenSeat => ({
  slot,
  round,
  label: `for ${slot}`,
  expiresAt: 1_800_100_000,
  reply: name === null ? null : replyOf(slot, name, round),
  acceptedAt: name === null ? null : 1_800_000_000 + round,
  ...(end && { end }),
});
const trip = (n: number, change: Partial<WrittenTrip> = {}): WrittenTrip => {
  const { mode, pickupFee, deliveryFee, bonus, pickupBy, deliverBy, proveSecs } = TRIPS[n - 1]!;
  return {
    position: n,
    attempt: 0,
    live: true,
    mode,
    from: "stop",
    terms: { pickupFee, deliveryFee, bonus, pickupBy, deliverBy, proveSecs },
    waybillId: null,
    carrier: null,
    giver: null,
    receiver: null,
    ...change,
  };
};
const named = (n: number, carrier: string, giver: string, receiver: string): Partial<WrittenTrip> => ({
  waybillId: String(n).repeat(64),
  carrier,
  giver,
  receiver,
});
const seats = [
  seat("stop:0", "factory"),
  seat("stop:1", "hub"),
  seat("stop:2", "depot"),
  seat("stop:3", "clinic"),
  seat("carrier:1", "carrier1"),
  seat("carrier:2", "carrier2"),
  seat("carrier:3", "carrier3"),
];
const order = (trips: WrittenTrip[], all: WrittenSeat[] = seats): PrivateOrder => ({
  ref,
  text,
  shipper,
  written: {
    company: shipper.address,
    request: "x",
    sent: true,
    createdAt: 1,
    editedAt: 1,
    edits: 0,
    revision: 0,
    trips,
    seats: all,
    wrote: {},
  },
});
const plan = order([trip(1), trip(2), trip(3)]);
const places = (page: { places: { position: number }[] }) => page.places.map((p) => p.position);
const tries = (page: { trips: { position: number; attempt: number }[] }) =>
  page.trips.map((t) => `${t.position}/${t.attempt}`);
const pageFor = (o: PrivateOrder, slot: string, round = 1) => {
  const found = o.written.seats.find((s) => s.slot === slot && s.round === round);
  if (!found) throw Error("No such seat");
  return seatPageOf(o, found, root);
};
const sealSeat = (slot: string, round: number, page: unknown, of = root) =>
  sealBox(pageKey(seatSecret(of, slot, round)), `seat|${ref}|${slot}|${round}`, page);
const openAs = (slot: string, box: string, round = 1) =>
  openSeat(seatSecret(root, slot, round), { ref, slot, round }, box);

test("a stop reads its own stop, the two beside it and the tries where it hands over or receives", () => {
  expect([places(pageFor(plan, "stop:0")), tries(pageFor(plan, "stop:0"))]).toEqual([[0, 1], ["1/0"]]);
  expect([places(pageFor(plan, "stop:1")), tries(pageFor(plan, "stop:1"))]).toEqual([
    [0, 1, 2],
    ["1/0", "2/0"],
  ]);
  expect([places(pageFor(plan, "stop:3")), tries(pageFor(plan, "stop:3"))]).toEqual([[2, 3], ["3/0"]]);
  expect(pageFor(plan, "stop:1")).toEqual({
    v: 1,
    ref,
    slot: "stop:1",
    round: 1,
    label: "for stop:1",
    number: "204",
    goods: JSON.parse(ORDER_FILE).goods,
    shipper,
    tripCount: 3,
    places: [
      {
        position: 0,
        name: "Sorrel Biologics",
        place: "West pier",
        company: { address: at("factory"), name: "Sorrel Biologics" },
      },
      {
        position: 1,
        name: "Pier 9 Cold Store",
        place: "East dock",
        company: { address: MADE.hub, name: "Pier 9 Cold Store" },
      },
      {
        position: 2,
        name: "Bayline Depot",
        place: "East shore",
        company: { address: MADE.depot, name: "Bayline Depot" },
      },
    ],
    trips: [1, 2].map((n) => ({
      position: n,
      attempt: 0,
      live: true,
      mode: TRIPS[n - 1]!.mode,
      from: "stop",
      terms: trip(n).terms,
      waybillId: null,
      carrier: { address: at(`carrier${n}`), name: who(`carrier${n}`).name },
      giver:
        n === 1
          ? { address: at("factory"), name: "Sorrel Biologics" }
          : { address: MADE.hub, name: "Pier 9 Cold Store" },
      receiver:
        n === 1
          ? { address: MADE.hub, name: "Pier 9 Cold Store" }
          : { address: MADE.depot, name: "Bayline Depot" },
    })),
    seeds: {},
    reportKeys: {},
  });
});

test("a carrier reads its own trip, with what its two stops signed about their addresses", () => {
  const page = pageFor(plan, "carrier:2");
  expect([places(page), tries(page)]).toEqual([[1, 2], ["2/0"]]);
  expect(page.places.map((p) => p.statement?.address)).toEqual([MADE.hub, MADE.depot]);
  // A stop with its usual address signs nothing about it.
  expect(pageFor(plan, "carrier:1").places.map((p) => p.statement !== undefined)).toEqual([false, true]);
  expect(page.seeds).toEqual({});
});

test("nobody accepted yet: the page shows the plan and no company", () => {
  const page = pageFor(order(plan.written.trips, [seat("stop:1", null)]), "stop:1");
  expect(page.places.map((p) => p.company)).toEqual([null, null, null]);
  expect(page.trips.map((t) => [t.carrier, t.giver, t.receiver])).toEqual([
    [null, null, null],
    [null, null, null],
  ]);
  // An answer that did not check counts as none.
  const bad = { ...seat("stop:0", null), reply: "bad" as const };
  expect(
    pageFor(order(plan.written.trips, [seat("stop:1", null), bad]), "stop:1").places[0]?.company,
  ).toBeNull();
  const gone = seat("stop:0", "factory", 1, "gone");
  expect(
    pageFor(order(plan.written.trips, [seat("stop:1", null), gone]), "stop:1").places[0]?.company,
  ).toBeNull();
});

test("report keys and a carrier's seed come with a waybill, each to the companies on that trip", () => {
  const o = order([trip(1, named(1, at("carrier1"), at("factory"), MADE.hub)), trip(2), trip(3)]);
  const only = { "1/0": reportKey(key, 1, 0) };
  for (const slot of ["stop:0", "stop:1", "carrier:1"])
    expect([slot, pageFor(o, slot).reportKeys]).toEqual([slot, only]);
  for (const slot of ["stop:2", "stop:3", "carrier:2", "carrier:3"])
    expect([slot, pageFor(o, slot).reportKeys]).toEqual([slot, {}]);
  for (const { slot } of seats)
    expect([slot, pageFor(o, slot).seeds]).toEqual([
      slot,
      slot === "carrier:1" ? { "1/0": carrierSeed(root, 1, 0, at("carrier1")) } : {},
    ]);
});

test("after a refund each carrier reads the tries that it carries, and never the other one's", () => {
  const o = order(
    [
      trip(1),
      trip(2, { ...named(2, at("carrier2"), MADE.hub, MADE.depot), live: false }),
      trip(2, { attempt: 1, ...named(3, at("carrier3"), MADE.hub, MADE.depot) }),
      trip(3),
    ],
    [
      ...seats.filter((s) => s.slot !== "carrier:2"),
      seat("carrier:2", "carrier2", 1, "past"),
      seat("carrier:2", "carrier3", 2),
    ],
  );
  const [past, now] = [pageFor(o, "carrier:2", 1), pageFor(o, "carrier:2", 2)];
  expect([tries(past), tries(now)]).toEqual([["2/0"], ["2/1"]]);
  expect(past.seeds).toEqual({ "2/0": carrierSeed(root, 2, 0, at("carrier2")) });
  expect(now.seeds).toEqual({ "2/1": carrierSeed(root, 2, 1, at("carrier3")) });
  expect(JSON.stringify(past)).not.toContain(at("carrier3"));
  expect(JSON.stringify(now)).not.toContain(at("carrier2"));
  expect([Object.keys(past.reportKeys), Object.keys(now.reportKeys)]).toEqual([["2/0"], ["2/1"]]);
  // The stops on both sides read both.
  expect(tries(pageFor(o, "stop:2"))).toEqual(["2/0", "2/1", "3/0"]);
});

test("a carrier that still has the box sees the try that starts with it, without its seed", () => {
  const all = [...seats.filter((s) => s.slot !== "carrier:2"), seat("carrier:2", "carrier2", 1, "past")];
  const first = trip(2, { ...named(2, at("carrier2"), MADE.hub, MADE.depot), live: false });
  // Only planned so far: nobody has the place yet, and the giver is known.
  const planned = order(
    [trip(1), first, trip(2, { attempt: 1, from: "carrier", giver: at("carrier2") }), trip(3)],
    [...all, seat("carrier:2", null, 2)],
  );
  const page = pageFor(planned, "carrier:2", 1);
  expect(tries(page)).toEqual(["2/0", "2/1"]);
  expect(page.trips[1]).toMatchObject({
    from: "carrier",
    carrier: null,
    giver: { address: at("carrier2"), name: who("carrier2").name },
    receiver: { address: MADE.depot },
  });
  // The stop that handed it over once does not hand this one over.
  expect(tries(pageFor(planned, "stop:1"))).toEqual(["1/0", "2/0"]);
  const locked = order(
    [
      trip(1),
      first,
      trip(2, { attempt: 1, from: "carrier", ...named(3, at("carrier3"), at("carrier2"), MADE.depot) }),
      trip(3),
    ],
    [...all, seat("carrier:2", "carrier3", 2)],
  );
  const old = pageFor(locked, "carrier:2", 1);
  expect(tries(old)).toEqual(["2/0", "2/1"]);
  expect(Object.keys(old.seeds)).toEqual(["2/0"]);
  expect(Object.keys(old.reportKeys)).toEqual(["2/0", "2/1"]);
  expect(Object.keys(pageFor(locked, "carrier:2", 2).seeds)).toEqual(["2/1"]);
});

test("a third carrier does not read the try that passed between the two before it", () => {
  const o = order(
    [
      trip(2, { ...named(2, at("carrier2"), MADE.hub, MADE.depot), live: false }),
      trip(2, {
        attempt: 1,
        from: "carrier",
        ...named(3, at("carrier3"), at("carrier2"), MADE.depot),
        live: false,
      }),
      trip(2, { attempt: 2, from: "carrier", ...named(4, at("carrier1"), at("carrier3"), MADE.depot) }),
    ],
    [
      ...seats.filter((s) => s.slot.startsWith("stop")),
      seat("carrier:2", "carrier2", 1, "past"),
      seat("carrier:2", "carrier3", 2, "past"),
      seat("carrier:2", "carrier1", 3),
    ],
  );
  expect([1, 2, 3].map((round) => tries(pageFor(o, "carrier:2", round)))).toEqual([
    ["2/0", "2/1"],
    ["2/1", "2/2"],
    ["2/2"],
  ]);
  expect(JSON.stringify(pageFor(o, "carrier:2", 3))).not.toContain(at("carrier2"));
});

test("a company is called what it said last, however its answers are listed", () => {
  const renamed = (round: number, name: string): WrittenSeat => {
    const reply = replyOf("carrier:2", "carrier2", round);
    return {
      ...seat("carrier:2", "carrier2", round),
      reply: { ...reply, company: { ...reply.company, name } },
    };
  };
  const [old, now] = [renamed(1, "Old name"), renamed(2, "New name")];
  for (const all of [
    [old, now],
    [now, old],
  ])
    expect(fullPageOf(order(plan.written.trips, all)).trips[1]?.carrier?.name).toBe("New name");
});

test("a try from the shipper names the shipper, and a waybill's own companies stay on it", () => {
  const o = order([
    trip(1, { from: "shipper" }),
    trip(2, { ...named(2, at("carrier2"), at("factory"), at("clinic")), live: false }),
    trip(3),
  ]);
  expect(pageFor(o, "carrier:1").trips[0]?.giver).toEqual(shipper);
  expect(tries(pageFor(o, "stop:0"))).toEqual([]);
  // It still reads which companies the two stops are.
  expect(pageFor(o, "stop:0").places.map((p) => p.company?.address)).toEqual([at("factory"), MADE.hub]);
  // Nobody has answered for stop 0 yet. The trip that starts with the shipper is not for it either.
  const asked = order(o.written.trips, [seat("stop:0", null)]);
  expect(tries(pageFor(asked, "stop:0"))).toEqual([]);
  // The hub and the depot have the places now. The waybill of trip 2 names two others.
  expect(tries(pageFor(o, "stop:1"))).toEqual(["1/0"]);
  expect(tries(pageFor(o, "stop:2"))).toEqual(["3/0"]);
  expect(fullPageOf(o).trips[1]).toMatchObject({
    giver: { address: at("factory") },
    receiver: { address: at("clinic") },
  });
});

test("no page holds what is not for its reader", () => {
  const o = order([
    trip(1, named(1, at("carrier1"), at("factory"), MADE.hub)),
    trip(2, named(2, at("carrier2"), MADE.hub, MADE.depot)),
    trip(3),
  ]);
  const { note, needBy, deliverTo } = JSON.parse(ORDER_FILE);
  const usual = [at("hub"), at("depot")];
  for (const { slot } of seats) {
    const page = JSON.stringify(pageFor(o, slot));
    for (const secret of [
      root,
      key,
      resultSecret(root),
      note,
      needBy,
      deliverTo,
      ...seats.map((s) => seatSecret(root, s.slot, 1)),
    ])
      expect([slot, secret, page.includes(secret)]).toEqual([slot, secret, false]);
    // Only what a stop signed names its usual address, and only its carriers read that.
    const inside = usual.filter((address) => page.includes(address));
    const want =
      { "carrier:1": [at("hub")], "carrier:2": usual, "carrier:3": [at("depot")] }[slot] ?? [];
    expect([slot, inside]).toEqual([slot, want]);
    for (const other of seats.filter((s) => s.slot !== slot))
      expect(page).not.toContain(`for ${other.slot}`);
  }
  const full = JSON.stringify(fullPageOf(o));
  for (const secret of [
    root,
    key,
    "for stop",
    "for carrier",
    carrierSeed(root, 1, 0, at("carrier1")),
    reportKey(key, 1, 0),
  ])
    expect(full).not.toContain(secret);
});

test("the full page has every stop, every try and the text that is hashed", () => {
  const page = fullPageOf(plan);
  expect(page.order).toBe(text);
  expect([places(page), tries(page)]).toEqual([
    [0, 1, 2, 3],
    ["1/0", "2/0", "3/0"],
  ]);
  expect(page.places.map((p) => p.statement?.company)).toEqual([
    undefined,
    at("hub"),
    at("depot"),
    undefined,
  ]);
  expect(Object.keys(page).sort()).toEqual(["order", "places", "ref", "shipper", "trips", "v"]);
});

test("the holder of a place is the newest company that answered well and was not let go", () => {
  const of = (...all: WrittenSeat[]) => holderOf(order([], all).written, "carrier:2")?.reply.address;
  expect(of()).toBeUndefined();
  expect(of(seat("carrier:2", null))).toBeUndefined();
  expect(of(seat("carrier:2", "carrier2", 1, "past"), seat("carrier:2", null, 2))).toBeUndefined();
  expect(of(seat("carrier:2", "carrier3", 2), seat("carrier:2", "carrier2", 1, "past"))).toBe(
    at("carrier3"),
  );
  expect(of(seat("carrier:2", "carrier2", 1, "gone"))).toBeUndefined();
});

test("every page opens as it was written, for its own reader", async () => {
  const o = order([trip(1, named(1, at("carrier1"), at("factory"), MADE.hub)), trip(2), trip(3)]);
  for (const { slot } of seats) {
    const page: SeatPage = { ...pageFor(o, slot), revision: 3 };
    expect(await openAs(slot, await sealSeat(slot, 1, page))).toEqual(page);
  }
  const full: FullPage = { ...fullPageOf(o), revision: 4 };
  expect(await openFull(key, ref, await sealBox(pageKey(key), `full|${ref}`, full))).toEqual(full);
  const reply = replyOf("stop:1", "hub");
  const seal = (slot: string, value: unknown) =>
    sealBox(replyKey(seatSecret(root, slot, 1)), `reply|${ref}|${slot}|1`, value);
  const open = (slot: string, box: string) =>
    openReply(seatSecret(root, slot, 1), { ref, slot, round: 1 }, box);
  expect(await open("stop:1", await seal("stop:1", reply))).toEqual(reply);
  const plain = replyOf("carrier:1", "carrier1");
  expect(await open("carrier:1", await seal("carrier:1", plain))).toEqual(plain);
  const report: ReportBox = { v: 1, text: "Steed stop report 1", signature, note: "One box was wet." };
  const place = { ref, position: 1, attempt: 0, waybillId: "1".repeat(64) };
  const about = `report|${ref}|1|0|${place.waybillId}`;
  expect(
    await openReport(reportKey(key, 1, 0), place, await sealBox(reportKey(key, 1, 0), about, report)),
  ).toEqual(report);
  const result: ResultPage = resultPageOf(o);
  // The order's number stands on papers and in the full link. A result has none.
  expect(result).toEqual({
    v: 1,
    goods: JSON.parse(ORDER_FILE).goods,
    to: { name: "Harbor Street Clinic", place: "North point" },
    shipper: "Alder Vale Medical",
  });
  const secret = resultSecret(root);
  expect(await openResult(secret, await sealBox(pageKey(secret), "result", result))).toEqual(result);
});

test("a box in another place, round, order or try does not open, and neither does a changed one", async () => {
  const page: SeatPage = { ...pageFor(plan, "stop:1"), revision: 1 };
  const box = await sealSeat("stop:1", 1, page);
  const S = seatSecret(root, "stop:1", 1);
  const here = { ref, slot: "stop:1", round: 1 };
  expect(await openSeat(S, here, box)).toEqual(page);
  for (const [secret, there] of [
    [S, { ...here, slot: "stop:2" }],
    [S, { ...here, round: 2 }],
    [S, { ...here, ref: `p${"0".repeat(32)}` }],
    [seatSecret(root, "stop:2", 1), here],
    [seatSecret(root, "stop:1", 2), here],
    [seatSecret("22".repeat(32), "stop:1", 1), here],
    [key, here],
  ] as const)
    expect(await openSeat(secret, there, box)).toBeNull();
  expect(await openFull(S, ref, box)).toBeNull();
  expect(await openReply(S, here, box)).toBeNull();
  for (const n of [0, 1, 2, 17, 40, box.length - 20, box.length - 1]) {
    const changed = `${box.slice(0, n)}${box[n] === "A" ? "B" : "A"}${box.slice(n + 1)}`;
    expect([n, await openSeat(S, here, changed)]).toEqual([n, null]);
  }
  for (const wrong of ["", "x", box.slice(0, -4), `${box}AAAA`])
    expect(await openSeat(S, here, wrong)).toBeNull();
  // A page that was locked for one place and says that it is for another.
  for (const lie of [{ slot: "stop:2" }, { round: 2 }, { ref: `p${"0".repeat(32)}` }, { v: 2 }])
    expect([lie, await openAs("stop:1", await sealSeat("stop:1", 1, { ...page, ...lie }))]).toEqual([
      lie,
      null,
    ]);
  const report = { v: 1, text: "x", signature, note: "" };
  const place = { ref, position: 1, attempt: 0, waybillId: "1".repeat(64) };
  const K = reportKey(key, 1, 0);
  const filed = await sealBox(K, `report|${ref}|1|0|${place.waybillId}`, report);
  expect(await openReport(K, place, filed)).toEqual({ ...report, v: 1 });
  for (const there of [
    { ...place, position: 2 },
    { ...place, attempt: 1 },
    { ...place, waybillId: "2".repeat(64) },
  ])
    expect(await openReport(K, there, filed)).toBeNull();
  expect(await openReport(reportKey(key, 1, 1), place, filed)).toBeNull();
});

/** Sets one field deep inside a copy. */
function put<T>(value: T, path: (string | number)[], to: unknown): T {
  const copy = structuredClone(value);
  let spot: Record<string | number, unknown> = copy as Record<string | number, unknown>;
  for (const step of path.slice(0, -1)) spot = spot[step] as Record<string | number, unknown>;
  const last = path.at(-1) ?? "";
  if (to === undefined) delete spot[last];
  else spot[last] = to;
  return copy;
}
const long = (n: number) => "x".repeat(n);
/** What can be wrong with a list of places and a list of tries, in the full page and in a seat's. */
const wrongInside = [
  [["places", 0, "extra"], 1],
  [["places", 0, "name"], 7],
  [["places", 0, "name"], ""],
  [["places", 0, "name"], long(61)],
  [["places", 0, "place"], long(81)],
  [["places", 0, "place"], undefined],
  [["places", 0, "position"], 9],
  [["places", 0, "position"], 1],
  [["places", 0, "position"], 0.5],
  [["places", 0, "company"], {}],
  [["places", 0, "company", "address"], "GABC"],
  [["places", 0, "company", "address"], `${at("factory").slice(0, -1)}A`],
  [["places", 0, "company", "name"], "two\nlines"],
  [["places", 0, "company", "name"], " Sorrel "],
  [["places", 0, "company", "usual"], at("factory")],
  [["trips", 0, "extra"], 1],
  [["trips", 0, "position"], 0],
  [["trips", 0, "position"], "1"],
  [["trips", 0, "attempt"], 5],
  [["trips", 0, "attempt"], -1],
  [["trips", 0, "live"], 1],
  [["trips", 0, "mode"], "train"],
  [["trips", 0, "from"], "sea"],
  [["trips", 0, "terms", "pickupFee"], 100],
  [["trips", 0, "terms", "pickupFee"], "01"],
  [["trips", 0, "terms", "pickupFee"], "-1"],
  [["trips", 0, "terms", "pickupFee"], "1.5"],
  [["trips", 0, "terms", "deliveryFee"], "0"],
  [["trips", 0, "terms", "bonus"], "9".repeat(19)],
  [["trips", 0, "terms", "pickupBy"], 0],
  [["trips", 0, "terms", "deliverBy"], 4_102_444_801],
  [["trips", 0, "terms", "deliverBy"], 659],
  [["trips", 0, "terms", "proveSecs"], 59],
  [["trips", 0, "terms", "proveSecs"], 86_401],
  [["trips", 0, "terms", "extra"], 1],
  [["trips", 0, "waybillId"], "ab"],
  [["trips", 0, "waybillId"], "A".repeat(64)],
  [["trips", 0, "carrier"], undefined],
  [["shipper"], null],
  [["shipper", "address"], ""],
  [["revision"], 0],
  [["revision"], 1.5],
  [["revision"], "1"],
  [["extra"], true],
  [["v"], "1"],
  [["ref"], undefined],
  [["places"], {}],
  [["trips"], null],
] as const satisfies readonly (readonly [readonly (string | number)[], unknown])[];

test("a page of a place that is not exactly what it must be is as if it had not opened", async () => {
  const o = order([trip(1, named(1, at("carrier1"), at("factory"), MADE.hub)), trip(2), trip(3)]);
  const page: SeatPage = { ...pageFor(o, "stop:1"), revision: 1 };
  const carrier: SeatPage = { ...pageFor(o, "carrier:2"), revision: 1 };
  const refused = async (slot: string, value: unknown, why: unknown) =>
    expect([why, await openAs(slot, await sealSeat(slot, 1, value))]).toEqual([why, null]);
  const [goods] = page.goods;
  const [first, second] = page.trips;
  for (const [path, to] of [
    ...wrongInside,
    [["label"], ""],
    [["label"], long(61)],
    [["number"], ""],
    [["number"], 204],
    [["tripCount"], 0],
    [["tripCount"], 7],
    [["goods"], []],
    [["goods"], Array(21).fill(goods)],
    [["goods", 0, "quantity"], 0],
    [["goods", 0, "quantity"], 1.5],
    [["goods", 0, "quantity"], 4_294_967_296],
    [
      ["goods"],
      [
        { ...goods, quantity: 4_294_967_295 },
        { ...goods, quantity: 1 },
      ],
    ],
    [["goods", 0, "price"], "1"],
    [["places"], []],
    // Another company's part of the order, a list that is too long, and one that says a thing twice.
    [["places", 0, "position"], 3],
    [["places", 1], undefined],
    [["trips", 1, "position"], 3],
    [["trips"], [first, first]],
    [["trips"], [first, second, { ...second, attempt: 1 }]],
    [["trips"], [first, second, { ...second, live: false }]],
    [["trips"], [first, { ...second, live: false }, { ...second, live: false }]],
    [["trips"], Array(13).fill(first)],
    // Only a carrier reads what a stop signed, and only a carrier has a seed.
    [["places", 1, "statement"], statementOf("hub", MADE.hub)],
    [["seeds"], { "1/0": "ab".repeat(32) }],
    [["seeds"], null],
    [["seeds"], []],
    [["revision"], 1_000_001],
    [["reportKeys"], {}],
    [["reportKeys"], { "1/0": "ab" }],
    [["reportKeys"], { "1/0": "ab".repeat(32), "2/0": "ab".repeat(32) }],
    [["reportKeys"], { "2/0": "ab".repeat(32) }],
    // A waybill always names three companies.
    [["trips", 0, "giver"], null],
  ] as const)
    await refused("stop:1", put(page, [...path], to), [path, to]);
  const locked = { ...pageFor(o, "carrier:1"), revision: 1 };
  expect(await openAs("carrier:1", await sealSeat("carrier:1", 1, locked))).toEqual(locked);
  for (const [value, path, to] of [
    [carrier, ["places", 0, "statement"], null],
    [carrier, ["places", 0, "statement"], statementOf("depot", MADE.depot)],
    [carrier, ["places", 0, "statement", "extra"], 1],
    [carrier, ["places", 0, "statement", "round"], 0],
    [carrier, ["places", 0, "statement", "byAddress"], "x"],
    [carrier, ["places", 0, "statement", "byCompany"], `p1.${"a".repeat(3001)}`],
    [carrier, ["places", 0, "statement", "company"], MADE.hub],
    [carrier, ["places", 0, "company"], null],
    [carrier, ["seeds"], { "2/0": "ab".repeat(32) }],
    [locked, ["seeds"], {}],
    [locked, ["seeds"], { "1/0": "ab".repeat(32), "1/1": "ab".repeat(32) }],
    [locked, ["seeds"], { "1/0": "AB".repeat(32) }],
  ] as const)
    await refused(value.slot, put(value, [...path], to), [path, to]);
  for (const nothing of [null, 1, "page", [], [page]]) await refused("stop:1", nothing, nothing);
});

test("the smallest and the largest values that the plan allows are let in", async () => {
  const page: SeatPage = { ...pageFor(plan, "carrier:2"), revision: 1 };
  const [goods] = page.goods;
  for (const [path, to] of [
    [["revision"], 1_000_000],
    [["goods", 0, "quantity"], 1],
    [["goods", 0, "quantity"], 4_294_967_295],
    [
      ["goods"],
      [
        { ...goods, quantity: 4_294_967_294 },
        { ...goods, quantity: 1, unit: "" },
      ],
    ],
    [["places", 0, "place"], ""],
    [["places", 0, "statement", "round"], 60],
    [["trips"], []],
    [["trips", 0, "terms", "pickupFee"], "0"],
    [["trips", 0, "terms", "deliveryFee"], "9".repeat(18)],
    [["trips", 0, "terms", "proveSecs"], 60],
    [["trips", 0, "terms", "proveSecs"], 86_400],
    [["trips", 0, "terms"], { ...trip(2).terms, pickupBy: 1, deliverBy: 61 }],
    [["trips", 0, "terms"], { ...trip(2).terms, pickupBy: 4_102_444_740, deliverBy: 4_102_444_800 }],
  ] as const) {
    const changed = put(page, [...path], to);
    expect([path, to, await openAs("carrier:2", await sealSeat("carrier:2", 1, changed))]).toEqual([
      path,
      to,
      changed,
    ]);
  }
  const late = put(page, ["places", 0, "statement", "round"], 61);
  expect(await openAs("carrier:2", await sealSeat("carrier:2", 1, late))).toBeNull();
  // Two stops and one trip.
  const words = JSON.parse(text);
  const short = {
    ...order([trip(1)], seats.slice(0, 2)),
    text: JSON.stringify({ ...words, stops: words.stops.slice(0, 2) }),
  };
  const only: SeatPage = { ...pageFor(short, "stop:1"), revision: 1 };
  expect([only.tripCount, places(only)]).toEqual([1, [0, 1]]);
  expect(await openAs("stop:1", await sealSeat("stop:1", 1, only))).toEqual(only);
});

test("a full page that is not exactly what it must be is as if it had not opened", async () => {
  const page: FullPage = { ...fullPageOf(plan), revision: 1 };
  const open = async (value: unknown) =>
    openFull(key, ref, await sealBox(pageKey(key), `full|${ref}`, value));
  expect(await open(page)).toEqual(page);
  const words = JSON.parse(text);
  for (const [path, to] of [
    ...wrongInside,
    [["order"], ORDER_FILE],
    [["order"], `${text} `],
    [["order"], JSON.stringify({ ...words, extra: 1 })],
    [["order"], JSON.stringify({ stops: words.stops, ...words, number: "204" }).replace('"v":1,', "")],
    [["order"], JSON.stringify({ ...words, note: long(8192) })],
    [["order"], JSON.stringify({ ...words, note: 1 })],
    // The text is hashed into every waybill. A place that says something else is not the one that was sealed.
    [["order"], JSON.stringify({ ...words, stops: words.stops.slice(1) })],
    [["places", 0, "name"], "Another factory"],
    [["places", 0, "place"], "Another pier"],
    [["places"], page.places.slice(1)],
    [["trips", 2, "position"], 4],
    [["trips"], [...page.trips, page.trips[0]]],
    [["reportKeys"], {}],
    [["seeds"], {}],
    [["revision"], 1_000_001],
    [
      ["trips"],
      Array.from({ length: 13 }, (_, n) => ({
        ...page.trips[0],
        position: 1 + (n % 3),
        attempt: Math.floor(n / 3),
        live: false,
      })),
    ],
  ] as const)
    expect([path, to, await open(put(page, [...path], to))]).toEqual([path, to, null]);
});

test("an answer to an invitation has to be about this place, with a statement exactly where one is due", async () => {
  const S = seatSecret(root, "stop:1", 1);
  const here = { ref, slot: "stop:1", round: 1 };
  const reply = replyOf("stop:1", "hub");
  const open = async (value: unknown, place = here) =>
    openReply(
      seatSecret(root, place.slot, 1),
      place,
      await sealBox(replyKey(seatSecret(root, place.slot, 1)), `reply|${ref}|${place.slot}|1`, value),
    );
  expect(await open(reply)).toEqual(reply);
  for (const [path, to] of [
    [["v"], 2],
    [["ref"], `p${"0".repeat(32)}`],
    [["slot"], "stop:2"],
    [["round"], 2],
    [["extra"], 1],
    [["address"], "x"],
    // Another address than the one that the statement is about, or none where one is due.
    [["address"], MADE.depot],
    [["address"], reply.company.address],
    [["statement"], null],
    [["statement"], undefined],
    [["statement", "round"], 2],
    [["statement", "name"], "Pier 10"],
    [["statement", "company"], at("depot")],
    [["statement", "address"], MADE.depot],
    [["company", "name"], "Pier 10"],
    [["company", "name"], "a\u202eb"],
    [["company", "address"], at("depot")],
  ] as const)
    expect([path, to, await open(put(reply, [...path], to))]).toEqual([path, to, null]);
  // A company without a name.
  const unnamed = put(put(reply, ["company", "name"], null), ["statement", "name"], null);
  expect(await open(unnamed)).toEqual(unnamed);
  // A carrier always signs as itself.
  const carrier = { ...reply, slot: "carrier:1" };
  expect(await open(carrier, { ...here, slot: "carrier:1" })).toBeNull();
  expect(await openReply(S, here, "")).toBeNull();
});

test("a report and a result page have their exact fields and sizes", async () => {
  const K = reportKey(key, 1, 0);
  const place = { ref, position: 1, attempt: 0, waybillId: "1".repeat(64) };
  const report = async (value: unknown) =>
    openReport(K, place, await sealBox(K, `report|${ref}|1|0|${place.waybillId}`, value));
  const good = { v: 1, text: long(1000), signature: `p1.${"a".repeat(3000)}`, note: "é".repeat(250) };
  expect(await report(good)).toEqual({ ...good, v: 1 });
  for (const change of [
    { v: 2 },
    { text: long(1001) },
    { text: 1 },
    { signature: "" },
    { signature: `p1.${"a".repeat(399)}` },
    { note: `${"é".repeat(250)}x` },
    { note: null },
    { extra: 1 },
  ])
    expect([change, await report({ ...good, ...change })]).toEqual([change, null]);
  const Q = resultSecret(root);
  const page = resultPageOf(plan);
  const result = async (value: unknown) => openResult(Q, await sealBox(pageKey(Q), "result", value));
  expect(await result({ ...page, shipper: null })).toEqual({ ...page, shipper: null });
  for (const change of [
    { v: 2 },
    { number: "204" },
    { goods: [] },
    { to: { name: "", place: "" } },
    { to: { ...page.to, company: at("clinic") } },
    { shipper: "" },
    { shipper: undefined },
    { waybillId: "1".repeat(64) },
  ])
    expect([change, await result({ ...page, ...change })]).toEqual([change, null]);
});

test("the order's text is read only as Steed writes it", () => {
  expect(readText(text)).toEqual(JSON.parse(text));
  const words = JSON.parse(text);
  for (const wrong of [
    "",
    "{}",
    "null",
    ORDER_FILE,
    JSON.stringify(words, null, 1),
    JSON.stringify({ ...words, v: 2 }),
    JSON.stringify({ ...words, stops: [words.stops[0]] }),
    JSON.stringify({ ...words, stops: Array(8).fill(words.stops[0]) }),
    JSON.stringify({ ...words, goods: [{ ...words.goods[0], extra: 1 }] }),
  ])
    expect([wrong, readText(wrong)]).toEqual([wrong, null]);
  // No name, place, number, unit or note may hold a sign that turns the text beside it round.
  const [turned, line] = ["Kiln \u202EHill", words.goods[0]];
  for (const change of [
    { number: turned },
    { deliverTo: turned },
    { needBy: turned },
    { note: turned },
    { goods: [{ ...line, name: turned }] },
    { goods: [{ ...line, unit: turned }] },
    { stops: [{ ...words.stops[0], name: turned }, ...words.stops.slice(1)] },
    { stops: [{ ...words.stops[0], place: turned }, ...words.stops.slice(1)] },
  ])
    expect([change, readText(JSON.stringify({ ...words, ...change }))]).toEqual([change, null]);
  expect(readText(JSON.stringify({ ...words, note: "Ring first.\nThen wait." }))).not.toBeNull();
  // 8,192 bytes, counted as bytes.
  const room = 8192 - new TextEncoder().encode(JSON.stringify({ ...words, note: "" })).length;
  expect(readText(JSON.stringify({ ...words, note: "x".repeat(room) }))).not.toBeNull();
  expect(readText(JSON.stringify({ ...words, note: `${"x".repeat(room - 1)}é` }))).toBeNull();
});

test("the largest order there can be still fits its boxes", async () => {
  const name = long(60);
  const passkey = `p1.${"a".repeat(3000)}`;
  const slots = ["stop:0", "stop:1", "stop:2", "stop:3", "stop:4", "stop:5", "stop:6", "carrier:1"];
  const all = slots.map((slot): WrittenSeat => {
    const reply = replyOf(slot, "hub");
    const statement = reply.statement && { ...reply.statement, name, byCompany: passkey };
    const plain = { ...reply, address: reply.company.address, statement: null };
    const answer = slot.startsWith("stop") ? { ...reply, statement } : plain;
    return {
      ...seat(slot, null),
      label: name,
      reply: { ...answer, company: { ...reply.company, name } },
    };
  });
  const words = JSON.parse(ORDER_FILE);
  const stops = Array(7).fill({ name, place: long(80) });
  const goods = Array(20).fill({ name: long(140), quantity: 9999, unit: "doses" });
  const big = { ...words, goods, stops };
  const note = long(8192 - new TextEncoder().encode(JSON.stringify({ ...big, note: "" })).length);
  const trips = Array.from({ length: 12 }, (_, n) =>
    trip(1, {
      ...named(1, at("hub"), MADE.hub, MADE.hub),
      position: n < 5 ? 1 : n < 10 ? 2 : n - 7,
      attempt: n < 10 ? n % 5 : 0,
      live: n >= 10,
      terms: {
        pickupFee: "9".repeat(18),
        deliveryFee: "9".repeat(18),
        bonus: "9".repeat(18),
        pickupBy: 4_000_000_000,
        deliverBy: 4_000_000_100,
        proveSecs: 86_400,
      },
    }),
  );
  const o = {
    ...order(trips, all),
    text: JSON.stringify({ ...big, note }),
    shipper: { ...shipper, name },
  };
  const full = await sealBox(pageKey(key), `full|${ref}`, { ...fullPageOf(o), revision: 1_000_000 });
  expect(full.length).toBeLessThanOrEqual(boxLength(44));
  expect(await openFull(key, ref, full)).not.toBeNull();
  for (const slot of ["stop:1", "carrier:1"]) {
    const box = await sealSeat(slot, 1, { ...pageFor(o, slot), revision: 1_000_000 });
    expect(box.length).toBeLessThanOrEqual(boxLength(20));
    expect(await openAs(slot, box)).not.toBeNull();
  }
});
