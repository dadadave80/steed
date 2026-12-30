// A real order runs over days, so a time that is not of the ledger's own day always says which day it is.
import { expect, test } from "bun:test";
import type { Draft, Shipment, Trip } from "@steed/sdk/shipment-wire";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { lockedNowWords, needsYou, planFault, span } from "../../lib/ship/board";
import { fakePlay, fakeWorld } from "../../lib/ship/fake";
import { nextStep } from "../../lib/ship/next";
import { DRAFT, SHIPMENT, START } from "../../lib/ship/sample";
import { answerWords, clock, statusWords } from "../../lib/ship/words";
import { ArrivalsView } from "./arrivals";
import { BoardView } from "./board";
import { allShipments } from "./company";
import { readTyped, routeOf } from "./order";
import { addTrip, deadlineWords, PlanView } from "./plan";
import { termsAgain } from "./replace";
import { ShipmentView } from "./shipment";
import { TripView } from "./trip";
import { readTerms, TripForm } from "./trip-form";
import { WorkView } from "./work";

const DAY = 86_400;
/** START is 08:00 on 15 January. */
const at = (time: string, day = 15) => Date.parse(`2027-01-${day}T${time}:00Z`) / 1000;
const words = (html: string) =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/\s+/g, " ")
    .replace(/ ([.,:])/g, "$1");
const own = (): Draft => {
  const read = readTyped(
    {
      number: "77",
      goods: [{ name: "Serum", quantity: "40", unit: "vials" }],
      to: "Harbor Street Clinic",
      town: "North point",
      needBy: "2027-01-30T09:00",
      note: "",
    },
    START * 1000,
    false,
    { ...routeOf(false), stops: [{ name: "Sorrel Biologics", place: "West pier" }] },
  );
  if ("faults" in read) throw Error("faults");
  return read.draft;
};

test("a time names its day when it is not the ledger's", () => {
  expect(clock(at("23:58"), at("23:59"))).toBe("23:58");
  expect(clock(at("23:58"), at("00:02", 16))).toBe("23:58 on 15 January");
  expect(clock(at("00:02", 16), at("23:58"))).toBe("00:02 on 16 January");
  // The same hour a day later is another time.
  expect(clock(at("08:00", 16), START)).toBe("08:00 on 16 January");
  const trip = (more: Partial<Trip>): Trip => ({ ...(SHIPMENT.trips[0] as Trip), ...more });
  const terms = { ...DRAFT.trips[0]!, pickupBy: at("12:00", 16), deliverBy: at("12:00", 18) };
  expect(statusWords(trip({ status: "open", terms }), START)).toBe(
    "Locked. Pick up by 12:00 on 16 January.",
  );
  expect(statusWords(trip({ status: "moving", pickedAt: START, terms }), at("09:00", 17))).toBe(
    "With Brine Line Marine since 08:00 on 15 January. Due by 12:00 on 18 January.",
  );
  expect(answerWords({ kind: "refused", code: 306 }, at("12:00", 18), START)).toBe(
    "The contract answered Early. This money cannot come back before 12:00 on 18 January.",
  );
});

test("a length of time is said in its largest whole unit", () => {
  expect([300, 1500, 3600, 5400, 36 * 3600, DAY, 3 * DAY].map(span)).toEqual([
    "5 minutes",
    "25 minutes",
    "1 hour",
    "90 minutes",
    "36 hours",
    "1 day",
    "3 days",
  ]);
});

test("a person's own order starts with a day to pick up, three to deliver and a day to prove", () => {
  const [trip] = own().trips;
  expect(trip).toMatchObject({ pickupBy: DAY, deliverBy: 3 * DAY, proveSecs: DAY });
  expect(deadlineWords({ terms: trip! }, START)).toBe(
    "Pick up within 1 day of the lock. Deliver within 3 days. 1 day to prove.",
  );
  expect(lockedNowWords(trip!, at("14:10", 30))).toBe(
    "If you lock now, pick up by 31 January, 14:10, and deliver by 2 February, 14:10 UTC.",
  );
  // Nothing is promised before the ledger's time is known, and a locked trip has its own times.
  expect(lockedNowWords(trip!, 0)).toBe("");
  expect(lockedNowWords({ ...trip!, pickupBy: START, deliverBy: START + 60 }, START)).toBe("");
});

test("six trips of a person's own order fit in the contract's 14 days, one after another", () => {
  let draft = own();
  while (draft.trips.length < 6) draft = addTrip(draft);
  expect(draft.trips.map((t) => [t.pickupBy / DAY, t.deliverBy / DAY])).toEqual([
    [1, 3],
    [4, 5],
    [6, 7],
    [8, 9],
    [10, 11],
    [12, 13],
  ]);
  const trips = draft.trips.map((terms, n) => ({
    ...(SHIPMENT.trips[0] as Trip),
    position: n + 1,
    terms,
  }));
  expect(planFault({ shipper: SHIPMENT.shipper, trips }, START)).toBeNull();
  // The demo's plan stays short.
  expect(addTrip({ ...DRAFT, trips: DRAFT.trips.slice(0, 2) }).trips.at(-1)?.deliverBy).toBe(3000);
});

test("the trip form takes minutes, hours and days, and shows the dates of a lock now", () => {
  const typed = {
    pickupFee: "10",
    deliveryFee: "50",
    bonus: "20",
    pickup: "36",
    deliver: "3",
    prove: "90",
  };
  expect(readTerms(typed, { pickup: "hours", deliver: "days", prove: "minutes" })).toMatchObject({
    terms: { pickupBy: 36 * 3600, deliverBy: 3 * DAY, proveSecs: 5400 },
  });
  expect(readTerms(typed, { pickup: "days", deliver: "days", prove: "days" })).toEqual({
    faults: {
      deliver: "The delivery must come after the pickup.",
      prove: "One day is the longest time to prove.",
    },
  });
  expect(readTerms(typed, { pickup: "hours", deliver: "minutes", prove: "minutes" })).toHaveProperty(
    "faults.deliver",
  );
  const [trip] = own().trips;
  const html = renderToStaticMarkup(
    createElement(TripForm, { terms: trip!, now: START, save: "Save", busy: false, onSave() {} }),
  );
  expect(words(html)).toContain(
    "If you lock now, pick up by 16 January, 08:00, and deliver by 18 January, 08:00 UTC. The time to prove runs from the delivery.",
  );
  expect(html.match(/<option value="days" selected="">/g)).toHaveLength(3);
});

test("a trip of days that is planned again gets a day for its pickup, and a short one ten minutes", () => {
  const terms = { ...DRAFT.trips[0]!, pickupBy: START, deliverBy: START + 2 * DAY, proveSecs: DAY };
  expect(termsAgain({ terms }, START + 5 * DAY)).toMatchObject({
    pickupBy: DAY,
    deliverBy: 3 * DAY,
    proveSecs: DAY,
  });
  // What is left of a longer window is kept, in whole hours.
  expect(
    termsAgain(
      { terms: { ...terms, pickupBy: START + 2 * DAY, deliverBy: START + 4 * DAY } },
      START - 90,
    ),
  ).toMatchObject({ pickupBy: 2 * DAY + 3600, deliverBy: 4 * DAY + 3600 });
  const short = { ...terms, deliverBy: START + 600 };
  expect(termsAgain({ terms: short }, START + DAY)).toMatchObject({ pickupBy: 600, deliverBy: 1200 });
  // Before the ledger's time is known nothing is counted from it. The form keeps the times it opens with.
  expect(termsAgain({ terms: short }, 0)).toMatchObject({ pickupBy: 600, deliverBy: 1200 });
  expect(termsAgain({ terms }, 0)).toMatchObject({ pickupBy: DAY, deliverBy: 3 * DAY });
});

/** Every screen of the shipment, as each company that has one reads it. */
async function screens(at: string) {
  let now = Date.parse(at) / 1000;
  const world = await fakeWorld(() => now);
  const play = fakePlay(world, world.id);
  await play.ready;
  const seat = (n: number) => world.seats[n - 1]!;
  const me = { n: 1 as const, name: seat(1).name };
  const html = async () => {
    await play.refresh();
    const mine = async (n: number) => ({
      shipments: await allShipments(world.api.as(seat(n).signer.address)),
      me: seat(n).signer.address,
      seat: n,
    });
    const shipment: Shipment = await world.api.as(seat(1).signer.address).get(world.id);
    const still = { locking: false, busy: false, online: true, done: null };
    const books = { shipments: [shipment], ledger: shipment.ledger, carries: 0, next: null };
    const all = [
      createElement(PlanView, {
        shipment,
        me,
        now,
        at: still,
        links: {},
        onDraft: async () => true,
        onInvite: async () => {},
      }),
      createElement(ShipmentView, { shipment, me, now, mine: [], link: null }),
      createElement(BoardView, { books, me, busy: [], said: {}, onReturn() {} }),
      ...[1, 2, 3].map((position) => createElement(TripView, { play: play.get(), position, go() {} })),
      ...(await Promise.all([2, 3, 4].map(mine))).map((props) => createElement(WorkView, props)),
      ...(await Promise.all([5, 6, 7, 8].map(mine))).map((props) => createElement(ArrivalsView, props)),
    ].map((view) => words(renderToStaticMarkup(view)));
    return [
      ...all,
      nextStep(shipment, now).line,
      ...needsYou([shipment], now).map((need) => `${need.what} ${need.why}`),
    ];
  };
  return {
    html,
    press: async (press: Parameters<ReturnType<typeof play.get>["press"]>[0], position: number) =>
      expect((await play.get().press(press, position)).kind).toBe("ok"),
    wait: (seconds: number) => {
      now += seconds;
    },
  };
}

test("across midnight no screen prints yesterday's or tomorrow's hours without their day", async () => {
  const s = await screens("2027-01-15T23:45:00Z");
  /** The hours of the other day that stand without it. */
  const bare = async (hours: string, day: string) =>
    (await s.html())
      .flatMap((text) => [
        ...text.matchAll(new RegExp(`.{0,30}\\b(?:${hours}):\\d\\d(?! on ${day}).{0,20}`, "g")),
      ])
      .map((found) => found[0]);
  await s.press("lock", 1);
  // Before midnight: the pickups and the deliveries of trips 1 to 3 run into the next day.
  expect(await bare("00", "16 January")).toEqual([]);
  expect((await s.html()).join(" ")).toContain("Pick up by 23:55. Deliver by 00:05 on 16 January.");
  s.wait(300);
  await s.press("pickup", 1);
  expect(await bare("00", "16 January")).toEqual([]);
  s.wait(800);
  // Two minutes past midnight, on the road since yesterday.
  expect((await s.html()).join(" ")).toContain("since 23:50 on 15 January");
  expect(await bare("23", "15 January")).toEqual([]);
  s.wait(3600);
  // The money of a deadline that passed yesterday, read at one in the morning.
  expect(await bare("23", "15 January")).toEqual([]);
});

test("a price of a thousand and more stands in its field without a comma, so it is read back whole", () => {
  const trip = { ...DRAFT.trips[0]!, deliveryFee: "12500000000" };
  const html = renderToStaticMarkup(
    createElement(TripForm, { terms: trip, now: START, save: "Save", busy: false, onSave() {} }),
  );
  expect(html).toContain('value="1250"');
  expect(html).not.toContain("1,250");
});
