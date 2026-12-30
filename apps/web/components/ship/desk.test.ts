import { expect, test } from "bun:test";
import { moneyOf } from "@steed/sdk/shipment";
import type { Trip } from "@steed/sdk/shipment-wire";
import { createElement } from "react";
import { renderToStaticMarkup as render } from "react-dom/server";
import { ENDINGS, SHIPMENT, START } from "../../lib/ship/sample";
import { statusWords, xlm } from "../../lib/ship/words";
import { Desk, moneyLine, pressed, Slip, spoken } from "./desk";
import { StripMap } from "./strip-map";
import { Ticket } from "./ticket";

const base = SHIPMENT.trips[0] as Trip;
const slip = {
  who: "You are Brine Line Marine, the carrier.",
  action: "Sign the pickup",
  small: "Two signatures. Brine Line gets 10 at once.",
  done: null,
  busy: false,
  onPress() {},
};
/** What a reader sees or hears: tags become spaces. */
const words = (html: string) =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
const stroops = (text: string) => {
  const [whole = "", part = ""] = text.split(".");
  return String(BigInt(whole) * 10_000_000n + BigInt(part.padEnd(7, "0")));
};
const at = { pickedAt: START + 60, deliveredAt: START + 90, closedAt: START + 120, seenAt: START + 120 };
const ends: Record<string, Partial<Trip>> = {
  cold: { ...at, status: "cold" },
  warm: { ...at, status: "warm" },
  noproof: { ...at, status: "refunded" },
  undelivered: { ...at, status: "refunded", deliveredAt: null },
  unstarted: { ...at, status: "refunded", deliveredAt: null, pickedAt: null },
};
/** A finished trip that paid what the ending says. Its three parts are chosen so that they fit the ending. */
function ended(w: (typeof ENDINGS)[number]["waybills"][number], n: number): Trip {
  const [locked, paid] = [BigInt(stroops(w.locked)), BigInt(stroops(w.toCarrier))];
  const parts: Record<string, [bigint, bigint, bigint]> = {
    cold: [0n, 0n, locked],
    warm: [0n, paid, locked - paid],
    noproof: [0n, paid, locked - paid],
    undelivered: [paid, locked - paid, 0n],
    unstarted: [0n, 0n, locked],
  };
  const [pickupFee, deliveryFee, bonus] = (parts[w.end] as [bigint, bigint, bigint]).map(String);
  const position = Number(w.trip[0]);
  const terms = {
    ...base.terms,
    pickupFee,
    deliveryFee,
    bonus,
    pickupBy: START + 600,
    deliverBy: START + 1200,
  };
  return { ...base, ...ends[w.end], position, attempt: n, terms } as Trip;
}

test("the money line always adds up", () => {
  expect(ENDINGS.length).toBe(8);
  for (const ending of ENDINGS) {
    const trips = ending.waybills.map(ended);
    const html = render(createElement(Desk, { money: moneyOf(trips), trips, slip }));
    const line = html.match(/<dl class="tally".*?<\/dl>/s)?.[0] ?? "";
    const shown = [...line.matchAll(/<dd>([\d.]+)<\/dd>/g)].map((m) => BigInt(stroops(m[1] as string)));
    expect(shown.length, ending.ending).toBeGreaterThan(1);
    expect(xlm(shown.reduce((a, b) => a + b, 0n)), ending.ending).toBe(ending.lockedInAll);
    expect(words(line), ending.ending).toContain(`= total ${ending.lockedInAll} XLM`);
    expect(words(line), ending.ending).not.toContain("your trips only");
    expect(words(line), ending.ending).toContain(`Back to shipper Returned ${ending.backToShipper} `);
  }
});

test("the money line has the terms of the moment, in the reader's own words", () => {
  const money = (toLock: number, back: number, locked: number, carriers: number) => ({
    toLock: BigInt(toLock) * 10_000_000n,
    back: BigInt(back) * 10_000_000n,
    locked: BigInt(locked) * 10_000_000n,
    carriers: BigInt(carriers) * 10_000_000n,
  });
  const labels = (m: ReturnType<typeof money>, as?: "shipper" | "carrier") =>
    moneyLine(m, as).map((p) => `${p.label} ${xlm(p.stroops)}`);
  expect(labels(money(235, 0, 0, 0))).toEqual(["To lock 235", "Locked 0", "Carriers have 0"]);
  expect(labels(money(155, 0, 80, 0))).toEqual(["To lock 155", "Locked 80", "Carriers have 0"]);
  expect(labels(money(0, 0, 235, 0))).toEqual(["Back to shipper 0", "Locked 235", "Carriers have 0"]);
  expect(labels(money(120, 115, 40, 80))).toEqual([
    "To lock 120",
    "Back to shipper 115",
    "Locked 40",
    "Carriers have 80",
  ]);
  expect(labels(money(0, 30, 0, 205), "shipper")[0]).toBe("Back to you 30");
  expect(labels(money(0, 0, 70, 10), "carrier")[2]).toBe("You have 10");
});

const locked = { ...base.terms, pickupBy: START + 600, deliverBy: START + 1200 };
const states: Partial<Trip>[] = [
  { status: "planned" },
  { status: "waiting" },
  { status: "open", seenAt: START + 5 },
  { status: "open", seenAt: START + 700 },
  { status: "moving", pickedAt: START + 250, seenAt: START + 259 },
  { status: "moving", pickedAt: START + 250, seenAt: START + 1300 },
  { status: "delivered", pickedAt: START + 250, deliveredAt: START + 395, seenAt: START + 400 },
  { status: "delivered", pickedAt: START + 250, deliveredAt: START + 395, seenAt: START + 700 },
  ...Object.values(ends),
];
test("a ticket says its state in words", () => {
  for (const state of states) {
    const trip = { ...base, terms: locked, ...state } as Trip;
    const line = statusWords(trip, trip.seenAt ?? 0);
    for (const form of [{}, { folded: true }, { paper: true }])
      expect(words(render(createElement(Ticket, { trip, ...form })))).toContain(line);
  }
});

test("each part of an open ticket says what it waits for, or who got it", () => {
  const read = (state: Partial<Trip>) =>
    words(render(createElement(Ticket, { trip: { ...base, terms: locked, ...state } as Trip })));
  const open = read({ status: "open", seenAt: START + 5 });
  expect(open).toContain("10 XLM when both sign the pickup");
  expect(open).toContain("50 XLM when the receiver signs for the box");
  expect(open).toContain("Pier 9 Cold Store signs here");
  expect(open).toContain("20 XLM if the box stays sealed, and between 2 and 8 °C");
  expect(open).toContain("if it stays sealed and cold");
  const moving = read({ status: "moving", pickedAt: START + 250, seenAt: START + 259 });
  expect(moving).toContain("10 XLM paid to Brine Line Both signed");
  expect(moving).toContain("9 of 15 s");
  const signed = read({ status: "delivered", ...at, closedAt: null });
  expect(signed).toContain("50 XLM paid to Brine Line, the moment Pier 9 signed");
  expect(signed).toContain("Still locked");
  expect(read(ends.cold as Partial<Trip>)).toContain("20 XLM paid to Brine Line Proven sealed and cold");
  expect(read(ends.warm as Partial<Trip>)).toContain(
    "20 XLM back to the shipper Proven opened or out of range",
  );
  expect(read(ends.unstarted as Partial<Trip>)).toContain("10 XLM back to the shipper");
});

test("a waiting button keeps the focus and does nothing", () => {
  const html = render(createElement(Slip, { ...slip, busy: true, action: "Signing the pickup" }));
  expect(html).toContain('aria-disabled="true"');
  expect(html).not.toContain('disabled=""');
  expect(html).toContain("Signing the pickup");
  expect(render(createElement(Slip, { ...slip, action: "" }))).not.toContain("<button");
});

test("only a thing that was done has the check mark", () => {
  const said = (wrong?: boolean) =>
    render(createElement(Slip, { ...slip, done: "What the press did.", wrong }));
  expect(said()).toContain("<svg");
  expect(said().split("What the press did.")[0]).toContain("<svg");
  expect(said(true).split("What the press did.")[0]).not.toContain("<svg");
});

test("a press is spoken as what was done, who you are now and what is next", () => {
  const before = { done: null, who: "You are Alder Vale Medical, the shipper.", action: "Lock 235 XLM" };
  const after = {
    done: "Done as Alder Vale Medical: 235 XLM locked in 3 waybills.",
    who: "You are Sorrel Biologics and Brine Line Marine.",
    action: "Sign the pickup",
  };
  expect(spoken(before, after)).toBe(
    "Done as Alder Vale Medical: 235 XLM locked in 3 waybills. You are now Sorrel Biologics and Brine Line Marine. Next: sign the pickup.",
  );
  expect(spoken(after, after)).toBe("");
});

test("a second refusal in the same words is spoken again", () => {
  const first = {
    done: "Done as Brine Line Marine: refused. 20 XLM is still locked.",
    who: "You are Brine Line Marine, the carrier.",
    action: "Swap the readings",
  };
  const second = { ...first, action: "Settle with the real proof" };
  expect(spoken(pressed(first), second)).toBe(
    "Done as Brine Line Marine: refused. 20 XLM is still locked. Next: settle with the real proof.",
  );
  expect(spoken(pressed(second), second)).toBe(second.done);
});

const live = (position: number, state: Partial<Trip>) =>
  ({
    ...SHIPMENT.trips.find((t) => t.position === position),
    terms: locked,
    ...state,
  }) as Trip;
const desk = (trips: Trip[], more: object = {}) =>
  render(createElement(Desk, { money: moneyOf(trips), trips, slip, ...more }));
/** The ticket that is open, in words. */
const opened = (html: string) =>
  words(html.match(/<article class="ticket open">.*?<\/article>/s)?.[0] ?? "");

test("a member's desk counts the shipment's trips, not its own", () => {
  const depot = SHIPMENT.trips.filter((t) => t.position > 1);
  expect(opened(desk(depot, { tripCount: 3 }))).toStartWith("Trip 2 of 3 ·");
  const carrier = SHIPMENT.trips.filter((t) => t.position !== 2);
  expect(opened(desk(carrier, { tripCount: 3 }))).toStartWith("Trip 1 of 3 ·");
  expect(opened(desk(depot))).toStartWith("Trip 2 ·");
  expect(opened(desk(depot.slice(0, 1), { tripCount: 1 }))).toStartWith("Trip 2 ·");
});

test("the trip that moves is open while an earlier proof is still out", () => {
  const trips = [
    live(1, { ...at, status: "cold" }),
    live(2, {
      status: "delivered",
      pickedAt: START + 150,
      deliveredAt: START + 200,
      seenAt: START + 259,
    }),
    live(3, { status: "moving", pickedAt: START + 250, seenAt: START + 259 }),
  ];
  expect(opened(desk(trips))).toStartWith("Trip 3 ·");
  expect(opened(desk(trips))).toContain("9 of 15 s");
  // The slip can act on another trip, such as the proof of trip 2.
  expect(opened(desk(trips, { at: 2 }))).toStartWith("Trip 2 ·");
  expect(opened(desk(trips, { at: 9 }))).toStartWith("Trip 3 ·");
  expect(opened(desk(trips.slice(0, 2)))).toStartWith("Trip 2 ·");
  expect(opened(desk(trips.slice(0, 1)))).toStartWith("Trip 1 ·");
});

test("a replaced try is not one more mark", () => {
  const old = { ...live(2, { ...ends.unstarted }), live: false };
  const trips = [live(1, { ...at, status: "cold" }), old, { ...live(2, {}), attempt: 1 }, live(3, {})];
  const marks = desk(trips).match(/<p class="marks".*?<\/p>/s)?.[0] ?? "";
  expect(marks.match(/<i /g)?.length).toBe(3);
});

test("the strip map reads as an ordered list and says where the box is", () => {
  const trips = SHIPMENT.trips.map((t) =>
    t.position === 1 ? ({ ...t, terms: locked, ...ends.cold } as Trip) : t,
  );
  const box = { with: SHIPMENT.stops[1]?.company?.address ?? "", since: START + 395 };
  const html = render(
    createElement(StripMap, { stops: SHIPMENT.stops, trips, box, now: START, tripCount: 3 }),
  );
  expect(html).toStartWith("<ol");
  expect(words(html)).toContain(
    "Stop 2 of 4, Pier 9 Cold Store, East dock. The box is here since 08:06.",
  );
  const moving = { with: SHIPMENT.trips[0]?.carrier?.address ?? "", since: START + 250 };
  const out = [live(1, { status: "moving", pickedAt: START + 250 }), ...SHIPMENT.trips.slice(1)];
  expect(
    words(
      render(createElement(StripMap, { stops: SHIPMENT.stops, trips: out, box: moving, now: START })),
    ),
  ).toContain("The box is on this trip since 08:04.");
});

const strip = (props: Omit<Parameters<typeof StripMap>[0], "now">) =>
  render(createElement(StripMap, { ...props, now: START }));
const times = (html: string, text: string) => html.split(text).length - 1;

test("one box is drawn once, whoever has more than one trip or stop", () => {
  const carrier = SHIPMENT.trips[0]?.carrier as NonNullable<Trip["carrier"]>;
  const box = { with: carrier.address, since: START + 250 };
  const first = [
    live(1, { status: "moving", pickedAt: START + 250 }),
    live(2, {}),
    live(3, { carrier, status: "open" }),
  ];
  const one = strip({ stops: SHIPMENT.stops, trips: first, box });
  expect(times(one, 'class="box"')).toBe(1);
  expect(times(one, "Has the box since")).toBe(1);
  expect(words(one)).toContain("Then trip 1 with Brine Line Marine. The box is on this trip");
  const third = [
    live(1, { ...at, status: "cold" }),
    live(2, { ...at, status: "cold" }),
    live(3, { carrier, status: "moving", pickedAt: START + 250 }),
  ];
  const later = strip({ stops: SHIPMENT.stops, trips: third, box });
  expect(times(later, 'class="box"')).toBe(1);
  expect(words(later)).toContain("Then trip 3 with Brine Line Marine. The box is on this trip");
  // It kept the box of a replaced trip 1, and has not picked up trip 3.
  const kept = [live(1, { carrier: null }), live(2, {}), live(3, { carrier, status: "open" })];
  expect(strip({ stops: SHIPMENT.stops, trips: kept, box })).not.toContain('class="box"');

  const hub = SHIPMENT.stops[1]?.company as NonNullable<Trip["carrier"]>;
  const stops = SHIPMENT.stops.map((s) => (s.position === 3 ? { ...s, company: hub } : s));
  const held = { with: hub.address, since: START + 395 };
  const at1 = strip({
    stops,
    trips: [live(1, { ...at, status: "cold" }), live(2, {}), live(3, {})],
    box: held,
  });
  expect(times(at1, "data-here")).toBe(1);
  expect(words(at1)).toContain("Stop 2, Pier 9 Cold Store, East dock. The box is here since");
  const done = [1, 2, 3].map((n) => live(n, { ...at, status: "cold" }));
  const at3 = strip({ stops, trips: done, box: held });
  expect(times(at3, "data-here")).toBe(1);
  expect(words(at3)).toContain("Stop 4, Harbor Street Clinic, North point. The box is here since");
});

test("a member hears the stop's own number, and the total only when it is known", () => {
  const stops = SHIPMENT.stops.slice(1, 3);
  const trips = SHIPMENT.trips.slice(1, 2);
  const known = words(strip({ stops, trips, box: null, tripCount: 3 }));
  expect(known).toContain("Stop 2 of 4, Pier 9 Cold Store");
  expect(known).toContain("Stop 3 of 4, Bayline Depot");
  expect(words(strip({ stops, trips, box: null }))).toContain("Stop 2, Pier 9 Cold Store");
});

test("a delivered trip with no proof is not drawn as never travelled", () => {
  const ways = (state: Partial<Trip>) =>
    strip({ stops: SHIPMENT.stops, trips: [live(1, state)], box: null }).match(/data-way="(\w+)"/)?.[1];
  expect(ways(ends.noproof as Partial<Trip>)).toBe("unproven");
  expect(ways(ends.unstarted as Partial<Trip>)).toBe("plan");
});
