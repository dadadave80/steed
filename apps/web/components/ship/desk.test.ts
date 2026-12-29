import { expect, test } from "bun:test";
import { moneyOf } from "@steed/sdk/shipment";
import type { Trip } from "@steed/sdk/shipment-wire";
import { createElement } from "react";
import { renderToStaticMarkup as render } from "react-dom/server";
import { ENDINGS, SHIPMENT, START } from "../../lib/ship/sample";
import { statusWords, xlm } from "../../lib/ship/words";
import { Desk, moneyLine, Slip, spoken } from "./desk";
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

test("the strip map reads as an ordered list and says where the box is", () => {
  const trips = SHIPMENT.trips.map((t) =>
    t.position === 1 ? ({ ...t, terms: locked, ...ends.cold } as Trip) : t,
  );
  const box = { with: SHIPMENT.stops[1]?.company?.address ?? "", since: START + 395 };
  const html = render(createElement(StripMap, { stops: SHIPMENT.stops, trips, box }));
  expect(html).toStartWith("<ol");
  expect(words(html)).toContain(
    "Stop 2 of 4, Pier 9 Cold Store, East dock. The box is here since 08:06.",
  );
  const moving = { with: SHIPMENT.trips[0]?.carrier?.address ?? "", since: START + 250 };
  expect(
    words(render(createElement(StripMap, { stops: SHIPMENT.stops, trips, box: moving }))),
  ).toContain("The box is on this trip since 08:04.");
});
