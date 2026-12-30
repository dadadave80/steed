import { expect, test } from "bun:test";
import type { Shipment, Trip } from "@steed/sdk/shipment-wire";
import { carryOn, inPlay, nextOf, nextPress, nextStep, stepOf } from "./next";
import { SHIPMENT, START } from "./sample";
import { runsFrom, stored } from "./store";

const T = START + 600;
const terms = { pickupBy: T + 900, deliverBy: T + 1800, proveSecs: 300 };
/** The sample with its id fixed and each trip as the table gives it. */
function shipment(...changes: Partial<Trip>[]): Shipment {
  const trips = SHIPMENT.trips.map((trip, n) => {
    const change = changes[n] ?? {};
    return { ...trip, ...change, terms: { ...trip.terms, ...terms, ...change.terms } } as Trip;
  });
  return { ...SHIPMENT, shipmentId: "ab", trips: [...trips, ...changes.slice(3).map((c) => c as Trip)] };
}
const open: Partial<Trip> = { status: "open", waybillId: "w" };
const moving: Partial<Trip> = { ...open, status: "moving", pickedAt: T };
const delivered: Partial<Trip> = { ...moving, status: "delivered", deliveredAt: T + 60 };
const cold: Partial<Trip> = { ...delivered, status: "cold", closedAt: T + 90 };
const warm: Partial<Trip> = { ...cold, status: "warm" };
const unpaid: Partial<Trip> = { ...delivered, status: "refunded", closedAt: T + 400 };
/** The same trip, a number of seconds later: the box is where its last pickup took it. */
const later = (trip: Partial<Trip>, secs: number): Partial<Trip> => ({
  ...trip,
  pickedAt: T + secs,
  deliveredAt: T + secs + 60,
});
const clock = (time: number) => new Date(time * 1000).toISOString().slice(11, 16);
const home = "/shipments/order-204";

test("one table says what is next in every state of every trip", () => {
  const first = SHIPMENT.trips[0] as Trip;
  const table: [string, Shipment, number, string, string, string | null][] = [
    // what, the shipment, the ledger's time, the line, where the press is, who presses
    [
      "a company has not accepted",
      { ...shipment(), shipmentId: null },
      T,
      "Next: Alder Vale Medical finishes the plan. Not every company has accepted.",
      `${home}/plan`,
      "Alder Vale Medical",
    ],
    [
      "planned, nothing locked",
      shipment(),
      T,
      "Next: Alder Vale Medical locks 235 XLM for trips 1, 2 and 3.",
      `${home}/plan`,
      "Alder Vale Medical",
    ],
    [
      "the lock is on its way",
      shipment({ status: "waiting" }),
      T,
      "Next: Alder Vale Medical locks 235 XLM for trips 1, 2 and 3.",
      `${home}/plan`,
      "Alder Vale Medical",
    ],
    [
      "locked, waiting for its pickup",
      shipment(open, open, open),
      T,
      `Next: Brine Line Marine picks up the box by ${clock(terms.pickupBy)}.`,
      `${home}/trips/1`,
      "Brine Line Marine",
    ],
    [
      "moving",
      shipment(moving, open, open),
      T + 30,
      `Next: Pier 9 Cold Store signs for the box by ${clock(terms.deliverBy)}.`,
      `${home}/trips/1/sign`,
      "Pier 9 Cold Store",
    ],
    [
      "delivered, a proof is due",
      shipment(delivered, open, open),
      T + 90,
      `Next: Brine Line Marine files the proof for trip 1 by ${clock(T + 360)}.`,
      `${home}/trips/1`,
      "Brine Line Marine",
    ],
    [
      "proven, the next trip waits for its pickup",
      shipment(cold, open, open),
      T + 120,
      `Next: Kestrel Freight picks up the box by ${clock(terms.pickupBy)}.`,
      `${home}/trips/2`,
      "Kestrel Freight",
    ],
    [
      "proven opened, the next trip is not locked",
      shipment(warm, {}, {}),
      T + 120,
      "Next: Alder Vale Medical locks 155 XLM for trips 2 and 3.",
      `${home}/trips/2`,
      "Alder Vale Medical",
    ],
    [
      "a late pickup: a refund is due",
      shipment(open, open, open),
      terms.pickupBy + 10,
      `Next: Alder Vale Medical returns 80 XLM. Nobody picked up trip 1 by ${clock(terms.pickupBy)}.`,
      "/board",
      "Alder Vale Medical",
    ],
    [
      "a late trip: never signed for",
      shipment(cold, moving, open),
      terms.deliverBy + 10,
      `Next: Alder Vale Medical returns 100 XLM. Nobody signed for trip 2 by ${clock(terms.deliverBy)}.`,
      "/board",
      "Alder Vale Medical",
    ],
    [
      "no proof came in time",
      shipment(delivered, open, open),
      T + 60 + 300 + 10,
      `Next: Alder Vale Medical returns 20 XLM. No proof came for trip 1 by ${clock(T + 360)}.`,
      "/board",
      "Alder Vale Medical",
    ],
    [
      "the last XLM came back, the box is at the stop",
      shipment(unpaid, open, open),
      T + 420,
      `Next: Kestrel Freight picks up the box by ${clock(terms.pickupBy)}.`,
      `${home}/trips/2`,
      "Kestrel Freight",
    ],
    [
      "refunded before the box arrived",
      shipment(cold, { ...open, status: "refunded", closedAt: T + 700 }, open),
      T + 800,
      "Next: Alder Vale Medical plans trip 2 again. Its money came back before the box arrived.",
      `${home}/plan#trip-2`,
      "Alder Vale Medical",
    ],
    [
      "a replaced carrier whose first offer is still funded",
      shipment({ status: "planned", attempt: 1 }, open, open, {
        ...first,
        ...open,
        live: false,
        terms: { ...first.terms, ...terms },
      }),
      T,
      "Next: Alder Vale Medical takes back 80 XLM from the first carrier of trip 1.",
      "/board",
      "Alder Vale Medical",
    ],
    [
      "a replaced carrier, the new try not locked",
      shipment({ status: "planned", attempt: 1 }, open, open, {
        ...first,
        ...open,
        status: "refunded",
        live: false,
      }),
      T,
      "Next: Alder Vale Medical locks 80 XLM for trip 1.",
      `${home}/plan`,
      "Alder Vale Medical",
    ],
    [
      "arrived, every trip over",
      shipment(cold, later(warm, 100), later(cold, 200)),
      T + 600,
      "Order 204 has arrived.",
      home,
      null,
    ],
    [
      "arrived, the last proof is due",
      shipment(cold, later(warm, 100), later(delivered, 200)),
      T + 290,
      `Next: Swift Wing Air files the proof for trip 3 by ${clock(T + 560)}.`,
      `${home}/trips/3`,
      "Swift Wing Air",
    ],
  ];
  for (const [what, s, now, line, href, who] of table) {
    const next = nextStep(s, now);
    expect([what, next.line, next.href, next.who?.name ?? null]).toEqual([what, line, href, who]);
    expect(next.line).not.toMatch(/—|undefined|NaN/);
  }
});

test("the lists speak of the newest shipment while it waits for somebody", () => {
  const done = shipment(cold, cold, cold);
  const going = { ...shipment(open, open, open), id: "b" };
  expect(nextOf([], T)).toBeNull();
  expect(nextOf([done], T)).toBeNull();
  expect(nextOf([going, done], T)?.shipment.id).toBe("b");
  expect(nextOf([going, done], T)?.next.who?.name).toBe("Brine Line Marine");
});

test("a company with no name is called by its short address", () => {
  const address = `G${"C".repeat(51)}WXYZ`;
  const s = shipment(open, open, open);
  s.trips[0] = { ...(s.trips[0] as Trip), carrier: { address, name: null } };
  expect(nextStep(s, T).line).toStartWith("Next: GCCC…WXYZ picks up the box");
  s.trips[0] = { ...(s.trips[0] as Trip), carrier: null };
  expect(nextStep(s, T).line).toStartWith("Next: the carrier picks up the box");
});

test("the one button steps into the company that is next, and never into one this browser does not hold", () => {
  const seat = (n: number, address: string) => ({ n, signer: { address } });
  const s = shipment(open, open, open);
  const [shipper, carrier] = [s.shipper.address, s.trips[0]?.carrier?.address as string];
  const next = nextStep(s, T);
  // The demo: this browser holds the carrier too.
  expect(nextPress(next, shipper, [seat(1, shipper), seat(2, carrier)])).toEqual({
    label: "Go on as Brine Line Marine",
    href: `${home}/trips/1?seat=2`,
  });
  // The carrier itself gets its own press, with no seat in the address.
  expect(nextPress(next, carrier, [seat(2, carrier)])).toEqual({
    label: "Go to the pickup",
    href: `${home}/trips/1`,
  });
  // A press for the shipper's own list says what it does. A person's menu has no "board".
  const late = nextStep(s, terms.pickupBy + 10);
  expect(nextPress(late, shipper, [seat(9, shipper)])).toEqual({
    label: "Return the money",
    href: "/board",
  });
  // The stop that hands the box over signs the pickup too, so it is its own press as well.
  const giver = s.trips[0]?.giver?.address as string;
  expect(nextPress(next, giver, [seat(5, giver), seat(2, carrier)])).toEqual({
    label: "Go to the pickup",
    href: `${home}/trips/1`,
  });
  // A wallet's own shipment: the line stands alone.
  expect(nextPress(next, shipper, [seat(9, shipper)])).toBeNull();
  // A seat goes before the part of an address after the "#".
  const again = nextStep(
    shipment(cold, { ...open, status: "refunded", closedAt: T + 700 }, open),
    T + 800,
  );
  expect(nextPress(again, carrier, [seat(1, shipper)])?.href).toBe(`${home}/plan?seat=1#trip-2`);
  // After the last trip the one button is what a stranger sees.
  const done = nextStep(shipment(cold, later(warm, 100), later(cold, 200)), T + 600);
  expect(nextPress(done, shipper, [], "/shipment/ab#s1.key")).toEqual({
    label: "Open the shared link",
    href: "/shipment/ab#s1.key",
  });
  expect(nextPress(done, shipper, [])).toEqual({ label: "Open the shipment", href: home });
});

test("Home's one button opens the next press as the company whose press it is, whoever acts now", () => {
  const seat = (n: number, address: string) => ({ n, signer: { address } });
  const planned = shipment();
  const [shipper, carrier] = [planned.shipper.address, planned.trips[0]?.carrier?.address as string];
  const demo = [seat(1, shipper), seat(2, carrier)];
  // The plan step. Brine Line Marine or a wallet acts now, and neither has this shipment: the address names the shipper.
  expect(carryOn(planned, T, demo)).toEqual({
    line: "Next: Alder Vale Medical locks 235 XLM for trips 1, 2 and 3.",
    href: `${home}/plan?seat=1`,
  });
  // The refund step is on the shipper's board, never on the board of whoever acts.
  expect(carryOn(shipment(open, open, open), terms.pickupBy + 10, demo)?.href).toBe("/board?seat=1");
  // Another company's press names that company.
  expect(carryOn(shipment(open, open, open), T, demo)?.href).toBe(`${home}/trips/1?seat=2`);
  // A press of a company this browser does not hold, and a shipment that is over: Home keeps its own link.
  expect(carryOn(shipment(open, open, open), T, [seat(1, shipper)])).toBeNull();
  expect(carryOn(shipment(cold, later(warm, 100), later(cold, 200)), T + 600, demo)).toBeNull();
});

test("after starting again the newest shipment's end is said, unless an older one has money to return", () => {
  const ended = { ...shipment(cold, later(warm, 100), later(cold, 200)), id: "new" };
  const half = { ...shipment(cold, open, open), id: "old" };
  // Both are Order 204. The older one was left half way: its next pickup does not hide the end of the newest.
  expect(stepOf([ended, half], T + 600, "", [])?.line).toBe("Order 204 has arrived.");
  expect(nextOf([ended, half], T + 600)).toBeNull();
  // Money that waits in the contract is said first, whichever shipment it is in.
  const late = stepOf([ended, half], terms.pickupBy + 10, "", []);
  expect(late?.shipment.id).toBe("old");
  expect(late?.line).toStartWith("Next: Alder Vale Medical returns 115 XLM. Nobody picked up trip 2");
  // The newest is still under way: it is the one that is said, also over an older one with a pickup to do.
  const going = { ...shipment(moving, open, open), id: "new" };
  expect(stepOf([going, half], T + 30, "", [])?.shipment.id).toBe("new");
  // A carrier that was replaced still holds a funded offer in the older one.
  const first = SHIPMENT.trips[0] as Trip;
  const replaced = shipment({ status: "planned", attempt: 1 }, open, open, {
    ...first,
    ...open,
    live: false,
    terms: { ...first.terms, ...terms },
  });
  expect(stepOf([ended, { ...replaced, id: "old" }], T + 600, "", [])?.line).toBe(
    "Next: Alder Vale Medical takes back 80 XLM from the first carrier of trip 1.",
  );
});

test("a trip whose carrier said nothing holds nobody back, and then says when its money can go back", () => {
  const silent = (trip: Trip) => trip.position === 1;
  const seat = (n: number, address: string) => ({ n, signer: { address } });
  const going = shipment(delivered, open, open);
  // The next pickup comes first, as on the trip screen.
  const pickup = nextStep(going, T + 90, silent);
  expect(pickup.line).toBe(`Next: Kestrel Freight picks up the box by ${clock(terms.pickupBy)}.`);
  expect(inPlay(going.trips, silent)?.position).toBe(2);
  // When it is the last thing left, nobody is told that the proof is filed.
  const last = shipment(delivered, later(cold, 100), later(cold, 200));
  const left = nextStep(last, T + 290, silent);
  expect(left).toMatchObject({
    line: `Next: after ${clock(T + 360)} the 20 XLM of trip 1 can go back to Alder Vale Medical.`,
    // The money is the shipper's to take back. Nobody is led back to the proof that its carrier chose not to file.
    who: { address: last.shipper?.address, name: "Alder Vale Medical" },
    href: home,
    action: "Open the shipment",
    by: T + 360,
  });
  expect(inPlay(last.trips, silent)?.position).toBe(1);
  const carrier = last.trips[0]?.carrier?.address as string;
  const shipper = last.shipper?.address as string;
  expect(nextPress(left, "", [seat(1, shipper), seat(2, carrier)])).toEqual({
    label: "Go on as Alder Vale Medical",
    href: `${home}?seat=1`,
  });
  expect(nextPress(left, carrier, [seat(2, carrier)])).toBeNull();
  // After the deadline the money itself is next.
  expect(nextStep(last, T + 370, silent).line).toStartWith("Next: Alder Vale Medical returns 20 XLM.");
  // Without that choice the carrier still files its proof.
  expect(nextStep(last, T + 290).line).toContain("files the proof for trip 1");
});

test("a proof that another company has to file does not hide the pickup that comes next", () => {
  const seat = (n: number, address?: string) => ({ n, signer: { address: address ?? "" } });
  const going = shipment(delivered, open, open);
  const [first, second] = going.trips as [Trip, Trip];
  const pickup = `Next: Kestrel Freight picks up the box by ${clock(terms.pickupBy)}.`;
  const proof = `Next: Brine Line Marine files the proof for trip 1 by ${clock(T + 360)}.`;
  // The stop that has the box hands it on. The shipper reads the same, and has nothing to press.
  const stop = second.giver?.address as string;
  expect(stepOf([going], T + 90, stop, [seat(6, stop)])).toMatchObject({
    line: pickup,
    press: { label: "Go to the pickup", href: `${home}/trips/2` },
  });
  const shipper = going.shipper?.address as string;
  expect(stepOf([going], T + 90, shipper, [seat(9, shipper)])).toMatchObject({
    line: pickup,
    press: null,
  });
  // The carrier's own browser, and the demo's that holds every company, go to the proof.
  const carrier = first.carrier?.address as string;
  expect(stepOf([going], T + 90, carrier, [seat(9, carrier)])).toMatchObject({
    line: proof,
    mine: true,
  });
  // When nothing else is left, everybody reads whose proof it is, and not that the money goes back.
  const last = shipment(delivered, later(cold, 100), later(cold, 200));
  expect(stepOf([last], T + 290, shipper, [seat(9, shipper)])).toMatchObject({
    line: proof,
    press: null,
  });
  const two = shipment(delivered, later({ ...delivered, waybillId: "two" }, 100), later(cold, 200));
  const silent = (trip: Trip) => trip.position === 1;
  expect(nextStep(two, T + 200, silent, () => false).line).toContain("files the proof for trip 2");
  expect(inPlay(two.trips, silent, () => false)?.position).toBe(2);
  expect(inPlay(going.trips, silent, () => false)?.position).toBe(2);
});

test("the choice to say nothing is read from this browser's own notes", () => {
  const before = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const text = JSON.stringify({ runs: { w: { readings: [], salt: "", refusals: [], unsaid: true } } });
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: { getItem: () => text },
  });
  // The fake build's world, which another test may have opened, keeps them elsewhere.
  runsFrom(() => stored().runs);
  try {
    const last = shipment(delivered, later(cold, 100), later(cold, 200));
    expect(nextStep(last, T + 290).line).toContain("can go back");
    last.trips[0] = { ...(last.trips[0] as Trip), waybillId: "other" };
    expect(nextStep(last, T + 290).line).toContain("files the proof");
  } finally {
    if (before) Object.defineProperty(globalThis, "localStorage", before);
    else Reflect.deleteProperty(globalThis, "localStorage");
  }
});
