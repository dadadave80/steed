import { expect, spyOn, test } from "bun:test";
import { moneyOf } from "@steed/sdk/shipment";
import type { Shipment } from "@steed/sdk/shipment-wire";
import type { Answer } from "@steed/sdk/waybill-types";
import * as React from "react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { notesOf, sealedOf, signedBefore } from "../../lib/ship/agreed";
import { liveTrips, needsYou, totalOf } from "../../lib/ship/board";
import { fakePlay, fakeWorld, silence, type World } from "../../lib/ship/fake";
import { type Lock, lockTrips } from "../../lib/ship/lock";
import { inviteLink, lockedWords, returnedWords, takeBack, takeStop } from "../../lib/ship/office";
import { ONE_LINK } from "../../lib/ship/private/words";
import { DRAFT, SHIPMENT, START } from "../../lib/ship/sample";
import type { Seat } from "../../lib/ship/types";
import { xlm } from "../../lib/ship/words";
import { BoardView } from "./board";
import {
  addTrip,
  afterBack,
  afterLock,
  backSeen,
  deskSlip,
  draftOf,
  dropTrip,
  locksSeen,
  mostTrips,
  orderName,
  type PlanProps,
  PlanView,
  planHead,
  planSlip,
  signTogether,
} from "./plan";
import { readTerms } from "./trip-form";

const words = (html: string) =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/\s+/g, " ")
    .replace(/ ([.,])/g, "$1");
const me = { n: 1 as const, name: "Alder Vale Medical" };
const still = { locking: false, busy: false, online: true, done: null };
const page = (shipment: Shipment, more: Partial<PlanProps> = {}) =>
  words(
    renderToStaticMarkup(
      createElement(PlanView, {
        shipment,
        me,
        now: START,
        at: still,
        links: {},
        onDraft: async () => true,
        onInvite: async () => {},
        onMine: async () => {},
        ...more,
      }),
    ),
  );
/** The page once somebody has asked for the prices, the deadlines and what changes them. */
function whole(shipment: Shipment, more: Partial<PlanProps> = {}) {
  const real = React.useState;
  const stub = spyOn(React, "useState").mockImplementation(((first: unknown) =>
    real(first === false ? true : first)) as typeof React.useState);
  try {
    return page(shipment, more);
  } finally {
    stub.mockRestore();
  }
}
const plain = (shipment: Shipment) =>
  renderToStaticMarkup(
    createElement(PlanView, {
      shipment,
      me,
      now: START,
      at: still,
      links: {},
      onDraft: async () => true,
      onInvite: async () => {},
    }),
  );
async function world() {
  let now = START;
  const w = await fakeWorld(() => now);
  const api = w.api.as(w.seats[0]?.signer.address as string);
  const read = () => api.get(w.id);
  const office = {
    me: w.seats[0] as Seat,
    api,
    chain: w.chain,
    sealed: sealedOf(w.kept),
    held: (id: string) => w.kept.shipment(id),
    signed: notesOf(w.kept),
  };
  const lock = async () => (await lockTrips(office, w.id, await read())) as Lock;
  return { ...w, w, office, lock, read, wait: (secs: number) => (now += secs) };
}
const amounts = (shipment: Shipment) => {
  const m = moneyOf(shipment.trips);
  return [m.toLock, m.locked, m.carriers, m.back].map(xlm);
};
/** Runs just before the nth lock from now is sent. */
function beforeLock(w: World, nth: number, run: () => void) {
  const send = w.chain.send;
  let n = 0;
  w.chain.send = (act, by) => {
    if (act.kind === "open" && ++n === nth) run();
    return send(act, by);
  };
}
const opens = (w: World) => w.chain.sent.filter((act) => act.kind === "open").length;

test("235 is on screen before any signature", async () => {
  const { w, read } = await world();
  const shipment = await read();
  expect(page(shipment)).toContain("Order 204. You are Alder Vale Medical, the shipper.");
  expect(page(shipment)).toContain("You lock 235 XLM 30 145 60");
  // Before the button stands the whole address of every carrier, not a part of it.
  const shown = plain(shipment).replace(/<[^>]+>/g, "");
  for (const trip of shipment.trips) expect(shown).toContain(trip.carrier?.address as string);
  expect(whole(shipment)).toContain(
    "15 at pickup + 70 at delivery + 30 if it stays sealed and cold = 115 XLM",
  );
  expect(whole(shipment)).toContain(
    "Pick up within 25 minutes of the lock. Deliver within 35 minutes. 5 minutes to prove.",
  );
  expect(page(shipment)).toContain("400 doses of vaccine, single-dose vials. Keep between 2 and 8 °C.");
  expect(page(shipment)).toContain("To Harbor Street Clinic, North point, by 15 January 09:00.");
  expect(planSlip(shipment, me, START, still)).toMatchObject({
    who: "You are Alder Vale Medical, the shipper.",
    action: "Lock 235 XLM",
    // Over the button stands what nobody can undo, and under it what the browser is about to ask.
    before: "Check the names and addresses above. Nobody can stop a trip after its pickup.",
    small: "The keys are in this browser, so nothing will ask you.",
    does: "lock",
    busy: false,
  });
  // A company with a key of its own is asked, and nobody tells it that it is not.
  for (const own of [{ name: me.name }, { n: 9 as const, name: me.name }, { n: 1 as const, name: "A" }])
    expect(planSlip(shipment, own, START, still).small).toBe("You sign three times, once a trip.");
  // The deadlines of three trips are one line, and each of them is a press away.
  expect(page(shipment)).toContain(
    "If you lock now, the box is there by 15 January, 08:50 UTC at the latest. Every deadline Trip 1. If you lock now, pick up by 15 January, 08:10, and deliver by 15 January, 08:20 UTC.",
  );
  expect(w.chain.sent).toEqual([]);
});

test("the money adds up while the trips lock, and every trip ends locked", async () => {
  const { w, read, lock } = await world();
  const seen: string[][] = [];
  const send = w.chain.send;
  w.chain.send = async (act, by) => {
    seen.push(amounts(await read()));
    return send(act, by);
  };
  const before = liveTrips((await read()).trips);
  const answer = await lock();
  const after = await read();
  seen.push(amounts(after));
  expect(seen).toEqual([
    ["235", "0", "0", "0"],
    ["155", "80", "0", "0"],
    ["40", "195", "0", "0"],
    ["0", "235", "0", "0"],
  ]);
  expect(w.chain.held()).toBe(2_350_000_000n);
  expect(lockedWords(answer, before, me.name)).toBe(
    "Done as Alder Vale Medical: 235 XLM locked in 3 waybills.",
  );
  expect(planHead(after, false)[0]).toBe("235 XLM is locked in three waybills.");
  expect(page(after)).toContain(
    "Locked terms cannot be edited. To change a trip that has not started, take its money back first.",
  );
  expect(page(after)).toContain("Pick up by 08:25. Deliver by 08:35. 5 minutes to prove.");
  expect(page(after)).not.toContain("Change the price");
  expect(planSlip(after, me, START, still)).toMatchObject({
    action: "Go to the next step",
    does: "next",
  });
});

test("a silent third lock reads 2 of 3 locked, and only the third is sent next", async () => {
  const { w, read, lock } = await world();
  beforeLock(w, 3, () => silence(1));
  const trips = (await read()).trips;
  const answer = await lock();
  expect(answer).toMatchObject({ answer: { kind: "silent" }, locked: [1, 2], already: [] });
  const shipment = await read();
  expect(w.chain.held()).toBe(1_950_000_000n);
  expect(amounts(shipment)).toEqual(["40", "195", "0", "0"]);
  expect(page(shipment)).toContain("2 of 3 trips are locked. Trip 3 did not go through.");
  expect(lockedWords(answer, trips, me.name)).toBe(
    "195 XLM is locked in 2 waybills. Stellar did not answer. That is not a refusal. Trip 3 was not locked. Send it again.",
  );
  // This browser's notes hold the lock that got no answer. The same terms go out again.
  const signed = (plan: Shipment) => signedBefore(plan, w, notesOf(w.kept).all());
  expect(signed(shipment)).toBe(true);
  expect(planSlip(shipment, me, START, still, true)).toMatchObject({
    action: "Lock trip 3, 40 XLM",
    small: "Sending the same terms again is safe. The contract refuses a second copy.",
    does: "lock",
  });
  // The plan's desk reads that from this browser's own notes.
  const desk = { me, held: () => w.kept.shipment(w.id), signed: notesOf(w.kept) };
  expect(deskSlip(desk, w.id, shipment, START, still)).toEqual(
    planSlip(shipment, me, START, still, true),
  );
  const noteless = { ...desk, signed: { ...desk.signed, all: () => [] } };
  expect(deskSlip(noteless, w.id, shipment, START, still)).toEqual(planSlip(shipment, me, START, still));
  // A browser without that note would sign these terms for the first time, and the slip does not call it a copy.
  expect(signedBefore(shipment, w, [])).toBe(false);
  expect(planSlip(shipment, me, START, still)).toMatchObject({
    action: "Lock trip 3, 40 XLM",
    before: "Check the carrier's name and address above. Nobody can stop a trip after its pickup.",
    small: "The keys are in this browser, so nothing will ask you.",
    does: "lock",
  });
  // A server that adds a stop and a trip 4 whose deadlines are times already names terms that were never sent.
  const last = shipment.stops.at(-1);
  const extra: Shipment = {
    ...shipment,
    stops: [...shipment.stops, { ...(last as NonNullable<typeof last>), position: 4 }],
    trips: [
      ...shipment.trips.map((t) => (t.position === 3 ? { ...t, status: "open" as const } : t)),
      {
        ...(shipment.trips[0] as Shipment["trips"][number]),
        position: 4,
        status: "planned",
        waybillId: null,
      },
    ],
  };
  expect(signed(extra)).toBe(false);
  expect(planSlip(extra, me, START, still, signed(extra))).toMatchObject({
    action: "Lock trip 4, 80 XLM",
    before: "Check the carrier's name and address above. Nobody can stop a trip after its pickup.",
    small: "The keys are in this browser, so nothing will ask you.",
    does: "lock",
  });
  // A trip whose deadlines are not times yet gets new ones at the press. Those are other terms, and the slip says
  // nothing about a second copy.
  const undated: Shipment = {
    ...shipment,
    trips: shipment.trips.map((t) =>
      t.position === 3
        ? { ...t, status: "planned", terms: { ...t.terms, pickupBy: 600, deliverBy: 1200 } }
        : t,
    ),
  };
  expect(planSlip(undated, me, START, still)).toMatchObject({
    action: "Lock trip 3, 40 XLM",
    before: "Check the carrier's name and address above. Nobody can stop a trip after its pickup.",
    small: "The keys are in this browser, so nothing will ask you.",
    does: "lock",
  });
  // The board asks for the same trip once the lock is old enough to have failed.
  expect(needsYou([shipment], START + 60)[0]?.action).toBe("Lock trip 3, 40 XLM");
  const sent = opens(w);
  expect(await lock()).toEqual({ answer: { kind: "ok", value: null }, locked: [3], already: [] });
  expect(opens(w) - sent).toBe(1);
  expect(w.chain.sent.at(-1)).toMatchObject({ terms: { pickup_fee: 50_000_000n } });
  expect(w.chain.held()).toBe(2_350_000_000n);
});

test("the plan names the order by the number in its own text", async () => {
  const { read } = await world();
  const shipment = await read();
  // Only the text is hashed into the shipment's id. A number that a server gives beside it is not shown.
  expect(orderName({ ...shipment, number: "999" })).toBe("Order 204.");
  expect(page({ ...shipment, number: "999" })).not.toContain("999");
  // A carrier or a stop gets no text, and reads the number the server lists.
  expect(orderName({ ...shipment, orderFile: undefined, number: "999" })).toBe("Order 999.");
});

test("the plan says who hands the box over when it is not the stop before the trip", async () => {
  const { read, w } = await world();
  const shipment = await read();
  // Every trip starts at the stop before it, and the stop's own line names that company.
  expect(page(shipment)).not.toContain("hands the box over");
  const [shipper, carrier] = [shipment.shipper, shipment.trips[1]?.carrier];
  const from = (giver: Shipment["shipper"] | null | undefined): Shipment => ({
    ...shipment,
    trips: shipment.trips.map((t) =>
      t.position === 2 ? { ...t, attempt: 1, giver: giver ?? null } : t,
    ),
  });
  const short = (address: string) => `${address.slice(0, 4)}…${address.slice(-4)}`;
  expect(page(from(carrier))).toContain(
    `${carrier?.name} ${short(carrier?.address as string)} hands the box over for trip 2, not Pier 9 Cold Store.`,
  );
  expect(page(from(shipper))).toContain(
    `${shipper.name} ${short(shipper.address)} hands the box over for trip 2, not Pier 9 Cold Store.`,
  );
  // The whole address is there to check, as for every other company on the plan.
  const titled = (plan: Shipment) =>
    renderToStaticMarkup(
      createElement(PlanView, {
        shipment: plan,
        me,
        now: START,
        at: still,
        links: {},
        onDraft: async () => true,
        onInvite: async () => {},
        onMine: async () => {},
      }),
    ).split(`title="${carrier?.address}"`).length - 1;
  expect([titled(shipment), titled(from(carrier))]).toEqual([1, 2]);
  expect(page(from(null))).not.toContain("hands the box over");
  expect(w.chain.sent).toEqual([]);
});

test("a lock on its way counts down and never says a trip failed", async () => {
  const { read } = await world();
  const shipment = await read();
  const some: Shipment = {
    ...shipment,
    trips: shipment.trips.map((t) => (t.position === 1 ? { ...t, status: "open" } : t)),
  };
  const locking = { ...still, locking: true };
  expect(planHead(some, true)[0]).toBe("Check it, then lock it.");
  expect(page(some, { at: locking })).toContain("Trip 1. Locked.");
  expect(page(some, { at: locking })).toContain("Trip 2. Not locked yet.");
  expect(planSlip(shipment, me, START, locking)).toMatchObject({
    action: "Locking 235 XLM",
    small: "Three waybills, one after another. About 20 seconds.",
    busy: true,
    does: null,
  });
});

test("a carrier who is also a stop is refused before signing", () => {
  const hub = SHIPMENT.stops[1]?.company ?? null;
  const shipment: Shipment = {
    ...SHIPMENT,
    trips: SHIPMENT.trips.map((t) => (t.position === 2 ? { ...t, carrier: hub } : t)),
  };
  expect(planSlip(shipment, me, START, still)).toMatchObject({
    action: "Lock 235 XLM",
    small: "A carrier cannot also be the shipper or a stop on its own trip.",
    busy: true,
    does: null,
  });
});

test("an empty place offers no lock, and says how many have accepted", () => {
  const shipment: Shipment = {
    ...SHIPMENT,
    trips: SHIPMENT.trips.map((t) => (t.position === 2 ? { ...t, carrier: null } : t)),
    invites: [{ slot: "carrier:2", label: "Kestrel Freight", expiresAt: START + 100, acceptedBy: null }],
  };
  const slip = planSlip(shipment, me, START, still);
  expect(slip).toMatchObject({
    action: "Done for now",
    does: "later",
    busy: false,
    small: `6 of 7 have accepted. ${ONE_LINK}`,
  });
  // Nothing on the page asks for money before everybody is there.
  expect(slip.before).toBeUndefined();
  expect(page(shipment)).toContain(
    "Send each company its own link. Every company must accept before you can lock.",
  );
  expect(page(shipment)).toContain("Kestrel Freight Carries trip 2 by truck, 115 XLM");
  expect(page(shipment)).toContain("Waiting");
  expect(page(shipment, { now: START + 100 })).toContain("The link ran out Make a new link");
  // With a trip locked, the page says who is missing for the next one.
  const some: Shipment = {
    ...shipment,
    trips: shipment.trips.map((t) => (t.position === 1 ? { ...t, status: "open" as const } : t)),
  };
  expect(planSlip(some, me, START, still)).toMatchObject({
    action: "Done for now",
    small:
      "Kestrel Freight has not accepted yet. Every company on a trip must accept before that trip is locked.",
  });
});

test("while a place has no invitation the main button leads to the next one, in the order of the page", () => {
  const sent = (slot: string, expiresAt = START + 100) => ({
    ...{ slot, label: "Somebody", expiresAt, acceptedBy: null },
  });
  const empty = (invites: Shipment["invites"]): Shipment => ({
    ...SHIPMENT,
    stops: SHIPMENT.stops.map((s) => ({ ...s, company: s.position < 2 ? null : s.company })),
    trips: SHIPMENT.trips.map((t) => (t.position === 1 ? { ...t, carrier: null } : t)),
    invites,
  });
  const next = (invites: Shipment["invites"]) => {
    const { action, does, slot, busy, small } = planSlip(empty(invites), me, START, still);
    expect(small).toBe(`4 of 7 have accepted. ${ONE_LINK}`);
    return [action, does, slot, busy];
  };
  expect(next([])).toEqual(["Next: invite Sorrel Biologics", "invite", "stop:0", false]);
  expect(next([sent("stop:0")])).toEqual([
    "Next: invite trip 1's carrier",
    "invite",
    "carrier:1",
    false,
  ]);
  expect(next([sent("stop:0"), sent("carrier:1")])).toEqual([
    ...["Next: invite Pier 9 Cold Store", "invite", "stop:1", false],
  ]);
  // A link that ran out has to be made again.
  expect(next([sent("stop:0", START), sent("carrier:1"), sent("stop:1")])[0]).toBe(
    "Next: invite Somebody",
  );
  expect(next([sent("stop:0"), sent("carrier:1"), sent("stop:1")])).toEqual([
    ...["Done for now", "later", undefined, false],
  ]);
});

test("a link that was made is copied again, and one that this browser lost is not made up", () => {
  const invite = {
    slot: "stop:1",
    label: "Pier 9 Cold Store",
    expiresAt: START + 100,
    acceptedBy: null,
  };
  const shipment: Shipment = {
    ...SHIPMENT,
    stops: SHIPMENT.stops.map((s) => (s.position === 1 ? { ...s, company: null } : s)),
    invites: [invite],
  };
  const links = { "stop:1": "https://steed.test/invite#ab" };
  expect(page(shipment, { links })).toContain("Waiting Copy link");
  // The same link after its time is over is good for nothing, and the page makes another.
  expect(page(shipment, { links, now: START + 100 })).not.toContain("Copy link");
  const lost = page(shipment);
  expect(lost).not.toContain("Copy link");
  expect(lost).toContain("Waiting Make a new link");
  expect(lost).toContain("The link is not in this browser any more. A new one ends the old one.");
});

test("nothing is sent without a connection", () => {
  expect(planSlip(SHIPMENT, me, START, { ...still, online: false })).toMatchObject({
    small: "Needs a connection",
    does: null,
  });
});

test("a lock that failed has no check mark, on the slip or beside it", () => {
  const { trips } = SHIPMENT;
  const funds: Answer<null> = { kind: "failed", why: "funds" };
  const some = afterLock({ answer: funds, locked: [1], already: [] }, trips, me.name, true);
  expect(some).toEqual({
    words:
      "80 XLM is locked in 1 waybill. This account does not hold enough XLM. Trips 2 and 3 were not locked.",
    wrong: true,
    sorry: false,
  });
  expect(planSlip(SHIPMENT, me, START, { ...still, done: some.words, wrong: some.wrong }).wrong).toBe(
    true,
  );
  const none = afterLock({ answer: funds, locked: [], already: [] }, trips, me.name, true);
  expect(none).toMatchObject({ wrong: true, sorry: true });
  const fine: Lock = { answer: { kind: "ok", value: null }, locked: [1, 2, 3], already: [] };
  expect(afterLock(fine, trips, me.name, true)).toMatchObject({ wrong: false, sorry: false });
});

test("a refused lock says whose mistake it is", () => {
  const [, , three] = SHIPMENT.trips;
  if (!three) throw Error("no trip 3");
  const none = (answer: Lock["answer"], locked: number[] = [], already: number[] = []): Lock => ({
    answer,
    locked,
    already,
  });
  expect(lockedWords(none({ kind: "refused", code: 301 }), [three], me.name)).toBe(
    "The contract did not accept these terms. This is our mistake, not yours. Nothing was locked for trip 3.",
  );
  expect(lockedWords(none({ kind: "ok", value: null }, [], [3]), [three], me.name)).toBe(
    "Trip 3 was already locked.",
  );
  const funds: Answer<null> = { kind: "failed", why: "funds" };
  expect(lockedWords(none(funds, [1, 2]), SHIPMENT.trips, me.name)).toBe(
    "195 XLM is locked in 2 waybills. This account does not hold enough XLM. Trip 3 was not locked.",
  );
  expect(lockedWords(none(funds, [1]), SHIPMENT.trips, me.name)).toBe(
    "80 XLM is locked in 1 waybill. This account does not hold enough XLM. Trips 2 and 3 were not locked.",
  );
  expect(lockedWords(none(funds), SHIPMENT.trips, me.name)).toBe(
    "This account does not hold enough XLM. Nothing moved.",
  );
  expect(lockedWords(none({ kind: "ok", value: null }, [1, 2, 3]), SHIPMENT.trips, me.name, false)).toBe(
    "Done as Alder Vale Medical: 235 XLM locked in 3 waybills. The result could not be read again, so this page may still show the trips from before.",
  );
});

test("a trip is added before the destination, and three is the most one browser can play", () => {
  const two = dropTrip(DRAFT);
  expect(two.stops.map((s) => s.name)).toEqual([
    "Sorrel Biologics",
    "Pier 9 Cold Store",
    "Harbor Street Clinic",
  ]);
  const three = addTrip(two);
  expect(three.stops).toHaveLength(4);
  expect(three.stops.at(-1)?.name).toBe("Harbor Street Clinic");
  expect(three.trips.at(-1)).toMatchObject({ pickupBy: 2400, deliverBy: 3000 });
  expect(draftOf(SHIPMENT)).toEqual(DRAFT);
  expect([mostTrips({ n: 1 }), mostTrips({ n: 9 })]).toEqual([3, 6]);
  const fresh: Shipment = {
    ...SHIPMENT,
    stops: SHIPMENT.stops.map((s) => ({ ...s, company: null })),
    trips: SHIPMENT.trips.map((t) => ({ ...t, carrier: null })),
  };
  expect(whole(fresh)).toContain("This browser can play eight companies, enough for three trips.");
  expect(whole(fresh)).not.toContain("Add a trip");
  expect(whole(fresh, { me: { n: 9, name: "A" } })).toContain("Add a trip");
  // Whoever only invites reads who does what, and one press shows the rest.
  expect(page(fresh)).toContain("Change the stops, the prices or the deadlines");
  expect(page(fresh)).not.toContain("Change the price or the deadlines");
});

test("typed terms become stroops and seconds, and each wrong field says why", () => {
  const typed = {
    pickupFee: "15",
    deliveryFee: "75",
    bonus: "30",
    pickup: "25",
    deliver: "35",
    prove: "5",
  };
  expect(readTerms(typed)).toEqual({
    terms: {
      pickupFee: "150000000",
      deliveryFee: "750000000",
      bonus: "300000000",
      pickupBy: 1500,
      deliverBy: 2100,
      proveSecs: 300,
    },
  });
  expect(readTerms({ ...typed, bonus: "0", pickup: "x", deliver: "35" })).toEqual({
    faults: { bonus: "Give an amount more than 0.", pickup: "Give a whole number more than 0." },
  });
  expect(readTerms({ ...typed, deliver: "25" })).toEqual({
    faults: { deliver: "The delivery must come after the pickup." },
  });
});

test("an invitation link carries its token and nothing else", () => {
  expect(inviteLink("https://steed.test", "ab")).toBe("https://steed.test/invite#ab");
});

test("the board shows the sums of what is on the ledger, and a returned refund leaves the list", async () => {
  const { w, read, wait, lock, office } = await world();
  await lock();
  wait(620);
  const board = (shipment: Shipment) =>
    words(
      renderToStaticMarkup(
        createElement(BoardView, {
          books: { shipments: [shipment], ledger: shipment.ledger, carries: 0, next: null },
          me,
          busy: [],
          said: {},
          onReturn: () => {},
        }),
      ),
    );
  const before = await read();
  expect(board(before)).toContain("Nobody picked up trip 1. Order 204.");
  expect(board(before)).toContain("Return 80 XLM");
  expect(board(before)).toContain("80 XLM of it can come back now.");
  const trip = before.trips[0];
  if (!trip) throw Error("no trip 1");
  const back = await takeBack(office, w.id, before, trip);
  expect(returnedWords(back, trip, me.name)).toBe(
    "Done as Alder Vale Medical: 80 XLM is back from trip 1.",
  );
  const after = await read();
  expect(board(after)).not.toContain("can come back now");
  // What is left to do is the trip itself.
  expect(board(after)).toContain(
    "Trip 1 has to be planned again. Order 204. Its money came back before the box arrived. The box is still at Sorrel Biologics.",
  );
  expect(xlm(totalOf(moneyOf(after.trips)))).toBe("235");
  // Somebody pressing a page from before sends nothing at all.
  const sent = w.chain.sent.length;
  expect((await takeBack(office, w.id, before, trip)).answer).toEqual({
    kind: "over",
    state: "Refunded",
  });
  expect(w.chain.sent).toHaveLength(sent);
});

test("an answer Stellar never gave is not a refusal, and an early one says when", async () => {
  const { w, read, wait, lock, office } = await world();
  await lock();
  const play = fakePlay(w, w.id);
  await play.ready;
  const shipment = await read();
  const trip = shipment.trips[0];
  if (!trip) throw Error("no trip 1");
  silence(1);
  const quiet = returnedWords(await takeBack(office, w.id, shipment, trip), trip, "");
  expect(quiet).toBe("Stellar did not answer. That is not a refusal. Nothing moved. Send it again.");
  await play.get().press("pickup", 1);
  wait(20);
  const moving = (await read()).trips[0];
  if (!moving) throw Error("no trip 1");
  const early = await takeBack(office, w.id, shipment, trip);
  expect(returnedWords(early, moving, "")).toBe(
    "The contract answered Early. This money cannot come back before 08:20. Nothing moved.",
  );
});

test("the plan reads again until it has every trip that was locked", async () => {
  const { lock, read } = await world();
  const before = await read();
  await lock();
  const after = await read();
  const asked = (...answers: (Shipment | null)[]) => {
    const waits: number[] = [];
    const get = async () => {
      const answer = answers.length > 1 ? answers.shift() : answers[0];
      if (!answer) throw Error("No answer");
      return answer;
    };
    const wait = async (ms: number) => void waits.push(ms);
    return { waits, seen: locksSeen(get, [1, 2, 3], 5, wait) };
  };
  // The server may answer from a copy that is a few seconds old.
  const old = asked(before, before, after);
  expect(await old.seen).toBe(true);
  expect(old.waits).toEqual([1000, 1000]);
  const lost = asked(before);
  expect(await lost.seen).toBe(false);
  expect(lost.waits).toHaveLength(5);
  // Locks that this browser saw land are waited for longer.
  const slow: number[] = [];
  const wait = async (ms: number) => void slow.push(ms);
  expect(await locksSeen(async () => before, [1, 2, 3], 20, wait)).toBe(false);
  expect(slow).toHaveLength(20);
  // A server that does not answer is not asked again and again.
  const down = asked(null);
  expect(await down.seen).toBe(false);
  expect(down.waits).toEqual([]);
});

test("the plan says before the lock that a pickup can be signed on two devices", async () => {
  const { read, seats } = await world();
  const shipment = await read();
  const apart = "Both companies sign the pickup. On two devices, one signs and sends the other a link.";
  // Every company is in this browser, as in the sample. There is nothing to say.
  expect(signTogether(shipment, seats)).toBeNull();
  expect(page(shipment)).not.toContain(apart);
  // Kestrel Freight's key is somewhere else.
  const some = signTogether(
    shipment,
    seats.filter((seat) => seat.n !== 3),
  );
  expect(some).toBe(apart);
  expect(page(shipment, { together: some })).toContain(some as string);
  // The stop that hands trip 2 over is somewhere else, and its carrier is here.
  expect(
    signTogether(
      shipment,
      seats.filter((seat) => seat.n !== 6),
    ),
  ).toBe(some);
  // Only the shipper is here, and a place that nobody has taken is not here either.
  const empty = { ...shipment, trips: shipment.trips.map((t) => ({ ...t, carrier: null })) };
  for (const plan of [shipment, empty])
    expect(signTogether(plan, plan === empty ? seats : seats.slice(0, 1))).toBe(apart);
  // A trip that is over needs no pickup any more.
  const over = shipment.trips.map((t) => ({ ...t, status: "cold" as const, pickedAt: START }));
  expect(signTogether({ ...shipment, trips: over }, seats.slice(0, 1))).toBeNull();
});

test("the plan has read that a trip's money is back before it says so", async () => {
  const { lock, read, office, w, wait } = await world();
  await lock();
  const before = await read();
  wait(601);
  const trip = before.trips[0]!;
  expect((await takeBack(office, w.id, before, trip)).answer.kind).toBe("ok");
  const after = await read();
  const answers = [before, before, after];
  const waits: number[] = [];
  const get = async () => (answers.length > 1 ? answers.shift() : answers[0]) as Shipment;
  expect(await backSeen(get, trip, 5, async (ms) => void waits.push(ms))).toBe(true);
  expect(waits).toEqual([1000, 1000]);
  const never = (shown: Shipment, of = trip) =>
    backSeen(
      async () => shown,
      of,
      2,
      async () => {},
    );
  expect(await never(before)).toBe(false);
  // Money that came back from another try of the same trip is not this one's.
  expect(await never(after, { ...trip, attempt: 1 })).toBe(false);

  // With a server further behind, the words stand under the trip and not over a headline that says it is locked.
  const words = "Done as Alder Vale Medical: 80 XLM came back.";
  const back = { words, back: true };
  expect(await afterBack(back, () => never(after))).toEqual({ done: words, said: "" });
  expect(await afterBack(back, () => never(before))).toEqual({ done: null, said: words });
  // Money that did not come back is not waited for.
  const unasked = () => Promise.reject(Error("asked"));
  expect(await afterBack({ words, back: false }, unasked)).toEqual({ done: null, said: words });
});

test("a shipper that is a stop itself takes the stop with one press, and never a carrier's place", async () => {
  const { w, office } = await world();
  const { id } = await office.api.create(DRAFT, "a plan with nobody in it");
  const before = await office.api.get(id);
  const buttons = (shipment: Shipment, more: Partial<PlanProps> = {}) =>
    page(shipment, more).match(/This is us : [^:]+?(?= Make link)/g);
  expect(buttons(before)).toHaveLength(4);
  await takeStop(office, id, 3);
  const after = await office.api.get(id);
  expect(after.stops[3]?.company).toEqual(before.shipper);
  expect(after.stops.slice(0, 3).map((s) => s.company)).toEqual([null, null, null]);
  expect(buttons(after)).toHaveLength(3);
  // Its deliveries come to this company now, and the plan waits only for the others.
  expect(liveTrips(after.trips).at(-1)?.receiver?.address).toBe(office.me.signer.address);
  // Somebody is invited to the stop. Taking it would end that link, so it is not offered beside it.
  await office.api.invite(id, [{ slot: "stop:0", label: "Pier 9" }]);
  expect(buttons(await office.api.get(id))).toHaveLength(2);
  // A stop that somebody has cannot be taken from them.
  const taken = await takeStop(office, w.id, 0).then(
    () => null,
    (error: unknown) => error,
  );
  expect(taken).not.toBeNull();
});
