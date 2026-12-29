import { expect, test } from "bun:test";
import type { Trip } from "@steed/sdk/shipment-wire";
import { SEATS, SHIPMENT, START } from "../../lib/ship/sample";
import { exampleFacts, type MapFacts, mapFacts } from "./map-facts";

const stops = SHIPMENT.stops;
const [one, two, three] = SHIPMENT.trips as [Trip, Trip, Trip];
const at = (minutes: number) => START + minutes * 60;
// A locked trip's two deadlines are ledger times. The plan's are seconds after the lock.
const open = (trip: Trip): Trip => ({
  ...trip,
  status: "open",
  waybillId: "aa",
  terms: {
    ...trip.terms,
    pickupBy: START + trip.terms.pickupBy,
    deliverBy: START + trip.terms.deliverBy,
  },
});
const moving = (trip: Trip, picked: number): Trip => ({
  ...open(trip),
  status: "moving",
  pickedAt: picked,
});
const delivered = (trip: Trip, picked: number, signed: number): Trip => ({
  ...moving(trip, picked),
  status: "delivered",
  deliveredAt: signed,
});
const ended = (trip: Trip, status: "cold" | "warm" | "refunded", closed: number): Trip => ({
  ...trip,
  status,
  closedAt: closed,
});
const whole = { role: "shipper", tripCount: 3 } as const;
const member = { role: "member", tripCount: 3 } as const;
const facts = (trips: Trip[], now = at(1), focus?: number): MapFacts => {
  const made = mapFacts({ ...whole, stops, trips, now, focus });
  if (!made) throw Error("The sample's stops must give a map");
  return made;
};
const leg = (made: MapFacts, position: number) => {
  const found = made.legs.find((l) => l.position === position);
  if (!found) throw Error(`No trip ${position} on the map`);
  return found;
};

test("the sample's four stops and three trips are on the map before anything is locked", () => {
  const made = facts([one, two, three]);
  expect(made.stops.map((s) => s.place)).toEqual([
    "West pier",
    "East dock",
    "East shore",
    "North point",
  ]);
  expect(made.stops.map((s) => s.short)).toEqual(["Sorrel", "Pier 9", "Bayline", "Harbor Street"]);
  expect(made.legs.map((l) => [l.position, l.mode, l.way, l.at])).toEqual([
    [1, "boat", "plan", "from"],
    [2, "truck", "plan", "from"],
    [3, "drone", "plan", "from"],
  ]);
  expect(made.legs.map((l) => l.plate)).toEqual([
    "Boat · Brine Line Marine",
    "Truck · Kestrel Freight",
    "Drone · Swift Wing Air",
  ]);
  expect(made.box).toBeNull();
  expect(made.boxWords).toBe("Trip 1 is not picked up yet, so no signature says where the box is.");
  expect(leg(made, 1).words).toBe("Trip 1, boat, Brine Line Marine. Planned. Not locked.");
});

test("every state of a trip has its own line, place and money words", () => {
  const picked = at(6);
  const signed = at(12);
  const rows: [string, Trip, number, string, string, string][] = [
    [
      "waiting",
      { ...one, status: "waiting" },
      at(1),
      "plan",
      "from",
      "Locking. Waiting for the ledger.",
    ],
    ["open", open(one), at(1), "open", "from", "Locked. Pick up by 08:10. 80 XLM locked."],
    ["open, late", open(one), at(11), "late", "from", "Expired. Refund waiting. 80 XLM locked."],
    [
      "moving",
      moving(one, picked),
      at(7),
      "moving",
      "way",
      "With Brine Line Marine since 08:06. Due by 08:20. 70 XLM locked. 10 XLM paid.",
    ],
    [
      "moving, late",
      moving(one, picked),
      at(21),
      "late",
      "way",
      "Not delivered. Refund waiting. 70 XLM locked. 10 XLM paid.",
    ],
    [
      "delivered",
      delivered(one, picked, signed),
      at(13),
      "open",
      "to",
      "Signed for at 08:12. Proof due by 08:17. 20 XLM locked. 60 XLM paid.",
    ],
    [
      "delivered, no proof in time",
      delivered(one, picked, signed),
      at(18),
      "late",
      "to",
      "No proof filed. Refund waiting. 20 XLM locked. 60 XLM paid.",
    ],
    [
      "cold",
      ended(delivered(one, picked, signed), "cold", at(13)),
      at(14),
      "cold",
      "to",
      "Proven sealed and cold. 80 XLM paid.",
    ],
    [
      "warm",
      ended(delivered(one, picked, signed), "warm", at(13)),
      at(14),
      "warm",
      "to",
      "Proven opened or out of range. 60 XLM paid. 20 XLM back to the shipper.",
    ],
    [
      "refunded after delivery",
      ended(delivered(one, picked, signed), "refunded", at(18)),
      at(19),
      "unproven",
      "to",
      "No proof filed. 60 XLM paid. 20 XLM back to the shipper.",
    ],
    [
      "refunded, never signed for",
      ended(moving(one, picked), "refunded", at(21)),
      at(22),
      "late",
      "way",
      "Not delivered. 10 XLM paid. 70 XLM back to the shipper.",
    ],
    [
      "withdrawn",
      ended(open(one), "refunded", at(2)),
      at(3),
      "ended",
      "from",
      "Withdrawn. 80 XLM back to the shipper.",
    ],
    [
      "expired",
      ended(open(one), "refunded", at(11)),
      at(12),
      "ended",
      "from",
      "Expired. 80 XLM back to the shipper.",
    ],
  ];
  for (const [name, trip, now, way, where, words] of rows) {
    const made = leg(facts([trip, two, three], now), 1);
    expect([name, made.way, made.at]).toEqual([name, way, where]);
    expect([name, made.words]).toEqual([name, `Trip 1, boat, Brine Line Marine. ${words}`]);
  }
});

test("the box is where the last signature put it, and never between two stops", () => {
  const none = facts([open(one), two, three]);
  expect(none.box).toBeNull();

  const onTrip = facts([moving(one, at(6)), two, three], at(7));
  expect(onTrip.box).toEqual({ leg: 1 });
  expect(onTrip.boxWords).toBe(
    "The box is on trip 1 with Brine Line Marine since 08:06. No record says where on the way.",
  );

  const atHub = facts([ended(delivered(one, at(6), at(12)), "cold", at(13)), open(two), three], at(14));
  expect(atHub.box).toEqual({ stop: 1 });
  expect(atHub.boxWords).toBe("The box is at Pier 9 Cold Store, East dock, since 08:12.");

  const last = facts(
    [
      ended(delivered(one, at(6), at(12)), "cold", at(13)),
      ended(delivered(two, at(16), at(22)), "warm", at(23)),
      ended(delivered(three, at(26), at(32)), "cold", at(33)),
    ],
    at(34),
  );
  expect(last.box).toEqual({ stop: 3 });
  expect(last.boxWords).toBe("The box is at Harbor Street Clinic, North point, since 08:32.");
});

test("a box that was picked up and never signed for is drawn nowhere", () => {
  const lost = facts([ended(moving(one, at(6)), "refunded", at(21)), two, three], at(22));
  expect(lost.box).toBeNull();
  expect(lost.boxWords).toBe(
    "The box left with Brine Line Marine at 08:06. It was never signed for. No record says where it is.",
  );
  expect([leg(lost, 1).at, leg(lost, 1).tag]).toEqual(["way", "Left 08:06. Never signed for"]);

  // The deadline has passed and nobody has pressed the refund: the ledger still has the trip moving.
  const late = facts([moving(one, at(6)), two, three], at(22));
  expect(late.box).toEqual({ leg: 1 });
});

test("a carrier replaced after its pickup: the box is not put on the new carrier's truck", () => {
  const marlow = SEATS.find((s) => s.n === 9);
  if (!marlow) throw Error("The sample has seat 9");
  const old: Trip = { ...ended(moving(two, at(16)), "refunded", at(36)), live: false };
  const next: Trip = {
    ...open(two),
    attempt: 1,
    carrier: { address: marlow.address, name: marlow.name },
  };
  const made = facts([ended(delivered(one, at(6), at(12)), "cold", at(13)), old, next, three], at(37));
  expect(made.box).toBeNull();
  expect(made.boxWords).toBe(
    "The box left with Kestrel Freight at 08:16. It was never signed for. No record says where it is.",
  );
  expect([leg(made, 2).plate, leg(made, 2).at]).toEqual(["Truck · Marlow Haulage", "from"]);

  // Marlow signs its own pickup: now the live try is moving, and the box rides it.
  const again = facts(
    [ended(delivered(one, at(6), at(12)), "cold", at(13)), old, moving(next, at(38)), three],
    at(39),
  );
  expect(again.box).toEqual({ leg: 2 });
  expect(again.boxWords).toBe(
    "The box is on trip 2 with Marlow Haulage since 08:38. No record says where on the way.",
  );
});

test("a member is told only what its own trips show", () => {
  const first = ended(delivered(one, at(6), at(12)), "cold", at(13));
  // Brine Line Marine carries trip 1 and is given nothing else. Trip 2 has been picked up since.
  const brine = mapFacts({ ...member, stops: stops.slice(0, 2), trips: [first], now: at(17), focus: 1 });
  expect(brine?.box).toBeNull();
  expect(brine?.boxWords).toBe(
    "Pier 9 Cold Store signed for the box at 08:12. Your trips do not show where it went after that.",
  );
  expect(brine?.summary.at(-1)).toBe(brine?.boxWords);
  expect(brine?.legs.map((l) => [l.position, l.at, l.tag])).toEqual([[1, "to", "Signed for 08:12"]]);

  // Pier 9 Cold Store is on trips 1 and 2, so its trips do show whether the box has left.
  const pier = { ...member, stops: stops.slice(0, 3), now: at(17) };
  const resting = mapFacts({ ...pier, trips: [first, open(two)] });
  expect(resting?.box).toEqual({ stop: 1 });
  expect(resting?.boxWords).toBe("The box is at Pier 9 Cold Store, East dock, since 08:12.");
  expect(mapFacts({ ...pier, trips: [first, moving(two, at(16))] })?.box).toEqual({ leg: 2 });

  // A try that was replaced does not show what the next carrier did.
  const dead: Trip = { ...ended(open(two), "refunded", at(14)), live: false };
  expect(mapFacts({ ...pier, trips: [first, dead] })?.box).toBeNull();

  // The last stop: no trip follows, so the box is there.
  const clinic = mapFacts({
    ...member,
    stops: stops.slice(2, 4),
    trips: [ended(delivered(three, at(26), at(32)), "cold", at(33))],
    now: at(34),
  });
  expect(clinic?.box).toEqual({ stop: 3 });

  // Swift Wing Air waits for trip 3 while trip 2 is on the way.
  const swift = mapFacts({ ...member, stops: stops.slice(2, 4), trips: [open(three)], now: at(17) });
  expect(swift?.box).toBeNull();
  expect(swift?.boxWords).toBe("Your trip has not started. Your trips do not show where the box is.");

  // Its own trip was never signed for: other trips may know more.
  const lost = mapFacts({
    ...member,
    stops: stops.slice(0, 2),
    trips: [ended(moving(one, at(6)), "refunded", at(21))],
    now: at(22),
  });
  expect(lost?.box).toBeNull();
  expect(lost?.boxWords).toBe(
    "The box left with Brine Line Marine at 08:06. It was never signed for. Your trips do not show where it is.",
  );
});

test("a replaced carrier: only the live try is drawn, with the new carrier's name", () => {
  const marlow = SEATS.find((s) => s.n === 9);
  if (!marlow) throw Error("The sample has seat 9");
  const old: Trip = { ...ended(open(two), "refunded", at(20)), live: false };
  const next: Trip = {
    ...open(two),
    attempt: 1,
    carrier: { address: marlow.address, name: marlow.name },
  };
  const made = facts([ended(delivered(one, at(6), at(12)), "cold", at(13)), old, next, three], at(21));
  expect(made.legs.map((l) => l.position)).toEqual([1, 2, 3]);
  expect(leg(made, 2).plate).toBe("Truck · Marlow Haulage");
  expect(leg(made, 2).words).toBe(
    "Trip 2, truck, Marlow Haulage. Trip 2, second try. Locked. Pick up by 08:25. 115 XLM locked.",
  );
  expect(made.box).toEqual({ stop: 1 });
});

test("a refund is said on the trip it belongs to and nowhere else", () => {
  const made = facts(
    [
      ended(delivered(one, at(6), at(12)), "cold", at(13)),
      ended(delivered(two, at(16), at(22)), "warm", at(23)),
      open(three),
    ],
    at(24),
  );
  expect(made.legs.map((l) => l.words.includes("back to the shipper"))).toEqual([false, true, false]);
  expect(made.legs.map((l) => l.way)).toEqual(["cold", "warm", "open"]);
});

test("stops that are not the sample's give no map", () => {
  const elsewhere = stops.map((s) => (s.position === 2 ? { ...s, place: "Rotterdam" } : s));
  expect(mapFacts({ ...whole, stops: elsewhere, trips: [one, two, three], now: at(1) })).toBeNull();
  const moved = stops.map((s) => ({ ...s, position: 3 - s.position }));
  expect(mapFacts({ ...whole, stops: moved, trips: [one, two, three], now: at(1) })).toBeNull();
  expect(mapFacts({ ...whole, stops: [], trips: [], now: at(1) })).toBeNull();
  expect(mapFacts({ ...whole, stops: stops.slice(0, 1), trips: [one], now: at(1) })).toBeNull();
  const five = [...stops, { position: 4, name: "Far Clinic", place: "South gate", company: null }];
  expect(mapFacts({ ...whole, stops: five, trips: [one, two, three], now: at(1) })).toBeNull();
});

test("a carrier that is given only its own trip's two stops gets those two and that trip", () => {
  const made = mapFacts({
    ...member,
    stops: stops.slice(1, 3),
    trips: [moving(two, at(16))],
    now: at(17),
    focus: 2,
  });
  expect(made?.stops.map((s) => s.position)).toEqual([1, 2]);
  expect(made?.legs.map((l) => l.position)).toEqual([2]);
  expect(made?.focus).toBe(2);
  expect(made?.box).toEqual({ leg: 2 });
});

test("a box that rests at a stop this company was not given is not drawn", () => {
  const made = mapFacts({
    ...member,
    stops: stops.slice(2, 4),
    trips: [ended(delivered(one, at(6), at(12)), "cold", at(13)), open(three)],
    now: at(14),
  });
  expect(made?.box).toBeNull();
  expect(made?.legs.map((l) => l.position)).toEqual([3]);
});

test("the summary for a screen reader says every fact the picture draws", () => {
  const made = facts(
    [ended(delivered(one, at(6), at(12)), "cold", at(13)), moving(two, at(16)), three],
    at(17),
  );
  expect(made.summary).toEqual([
    "A map of the bay with 4 stops and 3 trips. The places are invented names on a real bay.",
    "Stop 1, Sorrel Biologics, West pier.",
    "Stop 2, Pier 9 Cold Store, East dock.",
    "Stop 3, Bayline Depot, East shore.",
    "Stop 4, Harbor Street Clinic, North point.",
    "Trip 1, boat, Brine Line Marine. Proven sealed and cold. 80 XLM paid.",
    "Trip 2, truck, Kestrel Freight. With Kestrel Freight since 08:16. Due by 08:35. 100 XLM locked. 15 XLM paid.",
    "Trip 3, drone, Swift Wing Air. Planned. Not locked.",
    "The box is on trip 2 with Kestrel Freight since 08:16. No record says where on the way.",
  ]);
});

test("Home's map draws the example that Home prints: 205 to carriers and 30 back", () => {
  const made = exampleFacts();
  expect(made.legs.map((l) => l.way)).toEqual(["cold", "warm", "cold"]);
  expect(made.legs.map((l) => l.words.replace(/^Trip \d, \w+, [^.]+\. /, ""))).toEqual([
    "Proven sealed and cold. 80 XLM paid.",
    "Proven opened or out of range. 85 XLM paid. 30 XLM back to the shipper.",
    "Proven sealed and cold. 40 XLM paid.",
  ]);
  expect(made.box).toEqual({ stop: 3 });
  expect(made.summary[0]).toBe(
    "A map of the bay with 4 stops and 3 trips. The places are invented names on a real bay.",
  );
});
