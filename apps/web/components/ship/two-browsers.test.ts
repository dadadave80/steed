// The companies of one shipment on devices of their own. Each browser has its own store and its own keys, and the only
// things that pass between them are the server, the ledger and a link that somebody sends.
import { expect, test } from "bun:test";
import { carrierSeed, decodeLink, loggerSeed, moneyOf, type ShipmentLink } from "@steed/sdk/shipment";
import { checkShipment } from "@steed/sdk/shipment-check";
import type { Shipment, Trip } from "@steed/sdk/shipment-wire";
import type { Answer, Waybill, WaybillTerms } from "@steed/sdk/waybill-types";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  ELSEWHERE,
  type Held,
  loggerKey,
  NOT_THE_LEDGER,
  notesOf,
  sealedOf,
  termsOf,
} from "../../lib/ship/agreed";
import { liveTrips, needsYou, planFault } from "../../lib/ship/board";
import { fakeKept, fakeWorld, playWorld } from "../../lib/ship/fake";
import { type Lock, lockTrips } from "../../lib/ship/lock";
import { nextStep } from "../../lib/ship/next";
import {
  type Again,
  handTo,
  handWaits,
  inviteTo,
  loggerIn,
  type Office,
  planAgain,
  takeBack,
  takeOff,
  tripLink,
  untilRead,
  waybillsOf,
} from "../../lib/ship/office";
import { makePlay } from "../../lib/ship/play";
import { START } from "../../lib/ship/sample";
import type { Seat } from "../../lib/ship/types";
import { xlm } from "../../lib/ship/words";
import { amountsFor } from "./apart";
import { deskSlip, PlanView, planHead } from "./plan";
import { Replace, type ReplaceProps, termsAgain } from "./replace";
import { shareLink } from "./shipment";
import { TripView, tripWords } from "./trip";
import { workRows } from "./work";

const ORIGIN = "https://steed.test";
const text = (html: string) =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/\s+/g, " ")
    .replace(/ ([.,:?])/g, "$1");
const code = (answer: Answer<unknown> | undefined) =>
  answer?.kind === "refused" ? answer.code : answer?.kind;

/** The sample on many devices. Seat 1 is the shipper, 2 to 4 the carriers, 5 to 8 the stops, 9 one more carrier. */
async function devices() {
  let now = START;
  const world = await fakeWorld(() => now);
  const { id, box } = world;
  const seat = (n: number) => world.seats[n - 1] as Seat;
  const store = () => fakeKept({ shipments: {}, runs: {} }, () => {});
  /** A device that holds these companies' keys. kept: its own storage. */
  const device = async (seats: number[], kept = store()) => {
    const play = makePlay({ ...playWorld(world), seats: seats.map(seat), kept }, id);
    await play.ready;
    return Object.assign(play, { kept });
  };
  const api = world.api.as(seat(1).signer.address);
  const read = () => api.get(id);
  const office = (kept = world.kept): Office => ({
    me: seat(1),
    seats: [seat(1)],
    spare: null,
    api,
    chain: world.chain,
    secrets: () => kept.shipment(id) as Held,
    held: (route) => kept.shipment(route),
    signed: notesOf(kept),
    sealed: sealedOf(kept),
  });
  const shipper = office();
  const live = async (n: number) =>
    liveTrips((await read()).trips).find((t) => t.position === n) as Trip;
  const lock = async () => (await lockTrips(shipper, id, await read())) as Lock;
  /** A company opens a place's invitation and takes the place. Answers the link it got. */
  const accepts = async (by: number, slot: string, label: string) => {
    const link = (await inviteTo(shipper, ORIGIN, id, slot, label))[slot] as string;
    await world.api.as(seat(by).signer.address).accept(new URL(link).hash.slice(1));
    return link;
  };
  const again = async (n: number, carrier: Again["carrier"], name?: number) => {
    const [shipment, trip] = [await read(), await live(n)];
    const made = await planAgain(shipper, id, shipment, trip, { ...termsAgain(trip, now), carrier });
    if (typeof made !== "string" && name) await accepts(name, `carrier:${n}`, made.label);
  };
  /** One pickup on two devices: the giver signs its half, and the carrier finishes with the link. */
  type Device = Awaited<ReturnType<typeof device>>;
  const pickup = async (n: number, giver: Device, carrier: Device) => {
    await giver.refresh();
    const half = await giver.get().half.sign(n);
    if (half.kind !== "ok") throw Error(giver.get().done ?? "no half");
    await carrier.refresh();
    return carrier.get().half.finish(n, half.value.hash);
  };
  /** The box is out for 20 seconds with the carrier's page open, and the stop signs on its own device. */
  const deliver = async (n: number, carrier: Device, stop: Device) => {
    for (let second = 0; second < 20; second++) {
      now++;
      await carrier.refresh();
    }
    await stop.refresh();
    const signed = await stop.get().press("deliver", n);
    await carrier.refresh();
    return code(signed);
  };
  /** Takes whoever carries trip n off the plan and invites another company, which accepts. Answers the link it got. */
  const carry = async (n: number, by: number) => {
    const slot = `carrier:${n}`;
    if ((await live(n)).carrier) await takeOff(shipper, id, await read(), slot);
    return accepts(by, slot, seat(by).name);
  };
  /** Trip n's waybill as the ledger has it. */
  const waybill = async (n: number) => {
    const found = await world.chain.read([(await live(n)).waybillId ?? ""]);
    return (found.kind === "ok" ? found.value[0] : null) as Waybill;
  };
  /** The logger's seed that goes with one company as the carrier of trip n. */
  const seedOfTry = (n: number, by: number, attempt = 0) =>
    carrierSeed(box, n, attempt, seat(by).signer.address);
  return {
    world,
    id,
    box,
    seedOfTry,
    carry,
    waybill,
    seat,
    device,
    store,
    api,
    read,
    office,
    shipper,
    live,
    lock,
    again,
    pickup,
    deliver,
    wait(seconds: number) {
      now += seconds;
    },
    time: () => now,
    back: async (n: number, by = shipper) => takeBack(by, id, await read(), await live(n)),
    /** The link that the shipper's page copies for a trip's carrier. */
    link: async (n: number, by: Partial<Office> = {}) => {
      const desk = { ...shipper, ...by };
      const trip = await live(n);
      const waybills = (await waybillsOf(desk, id, [trip])) ?? new Map();
      return handTo(desk, ORIGIN, id, trip, waybills)?.link ?? null;
    },
  };
}
type Devices = Awaited<ReturnType<typeof devices>>;
const seedOf = (link: string | null) => loggerIn(new URL(link as string).hash) as string;
/** The seed that a link left for trip n in the browser of its carrier, seat 2. */
const seedHere = (kept: ReturnType<typeof fakeKept>, d: Devices, position: number) =>
  kept.seed(d.id, { position, attempt: 1, carrier: d.seat(2).signer.address, logger: null });
const page = (play: ReturnType<Awaited<ReturnType<Devices["device"]>>["get"]>, position: number) =>
  text(renderToStaticMarkup(createElement(TripView, { play, position, go() {} })));

test("a carrier that was taken off the plan holds no key to the next carrier's waybill", async () => {
  const d = await devices();
  const [first, second] = [d.seat(2).signer.address, d.seat(9).signer.address];
  const links = [await d.carry(1, 2), await d.carry(1, 9)];
  await d.lock();
  const { terms } = await d.waybill(1);
  expect(terms.carrier).toBe(second);
  expect(terms.logger).toBe(loggerKey(carrierSeed(d.box, 1, 0, second)));
  // Every seed that the first carrier can have: the one that a link of the last release carried, and its own.
  const had = [loggerSeed(d.box, 1, 0), carrierSeed(d.box, 1, 0, first)];
  expect(had.map(loggerKey)).not.toContain(terms.logger);
  for (const link of links) for (const seed of had) expect(link).not.toContain(seed);

  const [factory, hub, carrier] = [await d.device([5]), await d.device([6]), await d.device([9])];
  for (const seed of had) {
    expect(carrier.get().logger.keep(1, seed)).toBeNull();
    await carrier.refresh();
    expect(carrier.get().logger.keep(1, seed)).toBe("other");
  }
  expect(carrier.get().logger.keep(1, seedOf(await d.link(1)))).toBe("kept");
  expect(code(await d.pickup(1, factory, carrier))).toBe("ok");
  expect(await d.deliver(1, carrier, hub)).toBe("ok");
  expect(code(await carrier.get().press("prove", 1))).toBe("ok");
  expect(await d.live(1)).toMatchObject({ status: "cold", carrier: { address: second } });
  expect(xlm(moneyOf([await d.live(1)]).carriers)).toBe("80");
});

test("after a refund the last carrier holds no key to the next try of another one", async () => {
  const d = await devices();
  const [first, second] = [d.seat(2).signer.address, d.seat(9).signer.address];
  await d.lock();
  const given = seedOf(await d.link(1));
  expect(loggerKey(given)).toBe((await d.waybill(1)).terms.logger);
  expect((await d.back(1)).answer.kind).toBe("ok");
  // The second try is planned for the same carrier at first, and then for another one.
  await d.again(1, "same");
  expect(await d.live(1)).toMatchObject({ attempt: 1, carrier: { address: first } });
  await d.carry(1, 9);
  expect((await d.lock()).locked).toEqual([1]);
  const { terms } = await d.waybill(1);
  expect(terms.carrier).toBe(second);
  expect(terms.logger).toBe(loggerKey(carrierSeed(d.box, 1, 1, second)));
  const had = [
    given,
    ...[0, 1].flatMap((attempt) => [
      loggerSeed(d.box, 1, attempt),
      carrierSeed(d.box, 1, attempt, first),
    ]),
  ];
  expect(had.map(loggerKey)).not.toContain(terms.logger);
  // The link that the shipper copies now is for the carrier that the ledger names.
  expect(seedOf(await d.link(1))).toBe(carrierSeed(d.box, 1, 1, second));
});

test("no invitation and no preview of one holds a logger's seed", async () => {
  const d = await devices();
  const seeds = [1, 2, 3].flatMap((n) => [
    loggerSeed(d.box, n, 0),
    ...d.world.seats.map((_, seat) => d.seedOfTry(n, seat + 1)),
  ]);
  for (const slot of ["stop:1", "stop:2", "carrier:1", "carrier:2", "carrier:3"]) {
    await takeOff(d.shipper, d.id, await d.read(), slot);
    const links = await inviteTo(d.shipper, ORIGIN, d.id, slot, "Marlow Haulage");
    expect(Object.keys(links)).toEqual([slot]);
    const link = links[slot] as string;
    expect(link).toMatch(/^https:\/\/steed\.test\/invite#[0-9a-f]{64}$/);
    const preview = await d.api.preview(new URL(link).hash.slice(1));
    expect(preview.label).toBe("Marlow Haulage");
    const all = `${link} ${JSON.stringify(preview)}`;
    for (const secret of [d.box, d.world.key, ...seeds]) expect(all).not.toContain(secret);
  }
});

/** Locks every trip for these loggers instead of its carrier's own, as a release or a server that knows no better. */
async function lockedFor(loggerOf: (box: string, position: number) => string) {
  const d = await devices();
  const { shipmentId, stops, trips } = await d.read();
  const [id, now, me] = [shipmentId as string, d.time(), d.seat(1).signer];
  d.shipper.sealed.keep(d.id, id, stops.length);
  const held = d.world.kept.shipment(d.id) as Held;
  for (const { position, attempt, terms } of trips) {
    const times = { pickupBy: now + 600 * position, deliverBy: now + 600 * position + 600 };
    const plan = { attempt, terms: { ...terms, ...times } };
    await d.api.saveTrip(d.id, position, { ...plan, newCarrier: false, giver: "stop" });
    const own = termsOf(await d.live(position), me.address, held, id) as WaybillTerms;
    const old = { ...own, logger: loggerOf(d.box, position) };
    const waybill = d.world.chain.waybillId(old);
    await d.api.link(d.id, position, attempt, waybill);
    d.shipper.signed.keep({ id: waybill, terms: old });
    const sent = await d.world.chain.send({ kind: "open", terms: old }, { payer: me, signers: [] });
    expect(sent.kind).toBe("ok");
  }
  return d;
}
/** As the last release did: the seed does not name the carrier. */
const lockedBefore = () => lockedFor((box, position) => loggerKey(loggerSeed(box, position, 0)));

type Lie = Partial<Trip> | ((trip: Trip) => Partial<Trip>);
const lied = (shipment: Shipment, lie: Lie): Shipment => ({
  ...shipment,
  trips: shipment.trips.map((trip) => ({ ...trip, ...(typeof lie === "function" ? lie(trip) : lie) })),
});
/** A device whose server tells every trip with these changes. */
async function told(d: Devices, lie: Lie, seats: (number | Seat)[], kept = d.store()) {
  const world = playWorld(d.world);
  const api: typeof world.api = (seat) => ({
    ...world.api(seat),
    get: async (ship) => lied(await world.api(seat).get(ship), lie),
  });
  const held = seats.map((seat) => (typeof seat === "number" ? d.seat(seat) : seat));
  const play = makePlay({ ...world, api, seats: held, kept }, d.id);
  await play.ready;
  return play;
}
/** The shipper's plan, whose server tells every trip with these changes. by: what else that browser has. */
async function planTold(d: Devices, lie: Lie = {}, by: Partial<Office> = {}) {
  const desk = { ...d.shipper, ...by };
  const shipment = lied(await d.read(), lie);
  const waybills = await waybillsOf(desk, d.id, shipment.trips);
  const hand = (trip: Trip) => handTo(desk, ORIGIN, d.id, trip, waybills ?? new Map());
  const html = renderToStaticMarkup(
    createElement(PlanView, {
      shipment,
      me: d.seat(1),
      now: d.time(),
      at: { locking: false, busy: false, online: true, done: null },
      links: {},
      hand,
      silent: (trip) => !waybills && handWaits(desk, d.id, trip, new Map()),
      onDraft: async () => true,
      onInvite: async () => {},
    }),
  );
  return {
    html,
    words: text(html),
    /** The seed that each live trip's link carries. */
    links: () =>
      liveTrips(shipment.trips).map((trip) => {
        const link = hand(trip)?.link;
        return link ? seedOf(link) : null;
      }),
  };
}

test("a trip that was locked before seeds named the carrier is still known, proven and returned", async () => {
  const d = await lockedBefore();
  const held = d.world.chain.held();
  // Nothing is locked a second time.
  expect(await d.lock()).toMatchObject({ answer: { kind: "ok" }, locked: [] });
  expect(d.world.chain.held()).toBe(held);
  // The carrier on another device gets the very key that the ledger names. One made with the new rule is not it.
  const link = await d.link(1);
  expect(seedOf(link)).toBe(loggerSeed(d.box, 1, 0));
  const [factory, hub, carrier] = [await d.device([5]), await d.device([6]), await d.device([2])];
  expect(carrier.get().logger.keep(1, seedOf(link))).toBe("kept");
  expect(code(await d.pickup(1, factory, carrier))).toBe("ok");
  expect(await d.deliver(1, carrier, hub)).toBe("ok");
  expect(code(await carrier.get().press("prove", 1))).toBe("ok");
  expect((await d.live(1)).status).toBe("cold");
  // The browser that wrote the order plays trip 2 by itself, with no link.
  const here = await d.device([1, 3, 6, 7], d.world.kept);
  expect(here.get().logger.keys).toEqual({ 2: "here" });
  expect(code(await here.get().press("pickup", 2))).toBe("ok");
  for (let second = 0; second < 20; second++) {
    d.wait(1);
    await here.refresh();
  }
  expect(code(await here.get().press("deliver", 2))).toBe("ok");
  expect(code(await here.get().press("prove", 2))).toBe("ok");
  expect((await d.live(2)).status).toBe("cold");
  // The third one comes back, and its next try has the carrier's own logger.
  const { bonus, pickup_fee, delivery_fee } = (await d.waybill(3)).terms;
  expect(await d.back(3)).toMatchObject({
    answer: { kind: "ok" },
    money: pickup_fee + delivery_fee + bonus,
  });
  await d.again(3, "same");
  expect((await d.lock()).locked).toEqual([3]);
  expect((await d.waybill(3)).terms.logger).toBe(loggerKey(d.seedOfTry(3, 4, 1)));
});

test("a server that names another logger changes no key, no link and no press", async () => {
  const d = await devices();
  await d.lock();
  const evil = loggerKey("66".repeat(32));
  const other = { address: d.seat(9).signer.address, name: "Brine Line Marine" };
  // The shipper's own trip screen still gives the key of the waybill that the ledger holds.
  const shipper = await told(d, { logger: evil }, [1, 5, 6], d.world.kept);
  const seed = shipper.get().logger.hand(1)?.seed as string;
  expect(seed).toBe(d.seedOfTry(1, 2));
  expect(loggerKey(seed)).toBe((await d.waybill(1)).terms.logger);
  // The plan does too: it reads the waybill itself.
  const plan = await planTold(d, { logger: evil });
  expect(plan.links()).toEqual([1, 2, 3].map((n) => d.seedOfTry(n, n + 1)));
  const carrier = await told(d, { logger: evil }, [2]);
  expect(carrier.get().logger.keep(1, "66".repeat(32))).toBeNull();
  await carrier.refresh();
  expect(carrier.get().logger.keep(1, "66".repeat(32))).toBe("other");
  expect(carrier.get().logger.keep(1, seed)).toBe("kept");
  expect(carrier.get().logger.keys).toEqual({ 1: "here" });
  const half = await shipper.get().half.sign(1);
  if (half.kind !== "ok") throw Error(shipper.get().done ?? "no half");
  expect(code(await carrier.get().half.finish(1, half.value.hash))).toBe("ok");
  // Where the server names another carrier than the ledger does, the shipper's browser hands over nothing. A key from
  // before seeds named the carrier fits any company's name, so only this comparison keeps it from the wrong one.
  for (const locked of [d, await lockedBefore()]) {
    const { terms } = await locked.waybill(1);
    const own = (await locked.device([1], locked.world.kept)).get().logger.hand(1);
    expect(loggerKey(own?.seed as string)).toBe(terms.logger);
    const swapped = await told(locked, { carrier: other }, [1], locked.world.kept);
    expect(swapped.get().logger.hand(1)).toBeNull();
  }
});

test("a waybill with a logger that is not this order's own is no trip of the shipper's browser", async () => {
  // Everything but the logger is as the plan says: the companies, the money, the times and the nonce.
  const d = await lockedFor((_, position) => loggerKey(loggerSeed("66".repeat(32), position, 0)));
  const here = await d.device([1, 2, 5, 6], d.world.kept);
  expect(here.get().logger.keys).toEqual({ 1: "other" });
  expect(here.get().logger.hand(2)).toBeNull();
  expect(code(await here.get().press("pickup", 1))).toBe("failed");
  expect(here.get().done).toBe(NOT_THE_LEDGER);
  // A stop's own browser cannot work a logger out, and the shipper's can: it signs no half either.
  const desk = await d.device([1, 5], d.world.kept);
  expect((await desk.get().half.sign(1)).kind).toBe("failed");
  expect(desk.get().done).toBe(NOT_THE_LEDGER);
  expect((await d.waybill(1)).state).toBe("Open");
});

test("the same carrier's second try earns the bonus with the logger link, and is not signed with the old key", async () => {
  const d = await devices();
  await d.lock();
  const [factory, hub] = [await d.device([5]), await d.device([6])];
  const kept = d.store();
  // What the logger link of the first try left in the carrier's browser.
  kept.saveSeed(d.id, 1, d.seedOfTry(1, 2));
  const carrier = await d.device([2], kept);
  expect(carrier.get().logger.keys).toEqual({ 1: "here" });
  expect((await d.back(1)).answer.kind).toBe("ok");
  await d.again(1, "same");
  expect((await d.lock()).locked).toEqual([1]);

  await carrier.refresh();
  expect(carrier.get().logger.keys).toEqual({ 1: "other" });
  const wrong =
    "This trip was locked with another logger key, so you could not earn the bonus. Ask Alder Vale Medical for the logger link.";
  expect(page(carrier.get(), 1)).toContain(wrong);
  const words = tripWords(carrier.get(), 1);
  expect([words.slip.action, words.slip.does]).toEqual(["", null]);
  const sent = d.world.chain.sent.length;
  expect(code(await carrier.get().half.sign(1))).toBe("failed");
  expect(carrier.get().done).toBe(`${wrong} Nothing was signed.`);
  // The other company's half does not open a way round it.
  expect(code(await d.pickup(1, factory, carrier))).toBe("failed");
  expect(carrier.get().done).toBe(`${wrong} Nothing was signed and nothing was sent.`);
  expect(d.world.chain.sent).toHaveLength(sent);

  // Another trip's link is refused once a fresh read has shown the trip again, and what was there stays.
  const foreign = seedOf(await d.link(2));
  expect(carrier.get().logger.keep(1, foreign)).toBeNull();
  await carrier.refresh();
  expect(carrier.get().logger.keep(1, foreign)).toBe("other");
  expect(seedHere(kept, d, 1)).toBe(d.seedOfTry(1, 2));

  const link = await d.link(1);
  expect(link).toBe(`${ORIGIN}/shipments/${d.id}/trips/1#l1.${d.seedOfTry(1, 2, 1)}`);
  expect(link).not.toContain(d.box);
  expect(carrier.get().logger.keep(1, seedOf(link))).toBe("kept");
  expect(carrier.get().logger.keys).toEqual({ 1: "here" });
  expect(tripWords(carrier.get(), 1)).toMatchObject({ logger: null, slip: { action: "Sign my half" } });
  expect(code(await d.pickup(1, factory, carrier))).toBe("ok");
  expect(await d.deliver(1, carrier, hub)).toBe("ok");
  expect(code(await carrier.get().press("prove", 1))).toBe("ok");
  expect(await d.live(1)).toMatchObject({ status: "cold", attempt: 1 });
  expect(xlm(moneyOf([await d.live(1)]).carriers)).toBe("80");
});

test("a logger link that is opened before the page has read the new lock is not called wrong", async () => {
  const d = await devices();
  await d.lock();
  const kept = d.store();
  kept.saveSeed(d.id, 1, d.seedOfTry(1, 2));
  const world = playWorld(d.world);
  let down = false;
  const api: typeof world.api = (seat) => ({
    ...world.api(seat),
    async get(ship) {
      if (down) throw Error("down");
      return world.api(seat).get(ship);
    },
  });
  const carrier = makePlay({ ...world, api, seats: [d.seat(2)], kept }, d.id);
  await carrier.ready;
  expect((await d.back(1)).answer.kind).toBe("ok");
  await d.again(1, "same");
  expect((await d.lock()).locked).toEqual([1]);

  // The page still shows the first try, so it cannot say anything about the key of the second.
  const seed = seedOf(await d.link(1));
  down = true;
  expect(carrier.get().logger.keep(1, seed)).toBeNull();
  await carrier.refresh();
  expect(carrier.get().logger.keep(1, seed)).toBeNull();
  expect(seedHere(kept, d, 1)).toBe(d.seedOfTry(1, 2));
  down = false;
  await carrier.refresh();
  expect(carrier.get().logger.keep(1, seed)).toBe("kept");
  expect(carrier.get().logger.keys).toEqual({ 1: "here" });
});

test("a carrier that files no proof does not hold the box at the next stop", async () => {
  const d = await devices();
  await d.lock();
  const [shipper, first, second] = [await d.device([1]), await d.device([2]), await d.device([3])];
  const [factory, store] = [await d.device([5]), await d.device([6])];
  for (const [n, carrier] of [first, second].entries())
    expect(carrier.get().logger.keep(n + 1, seedOf(await d.link(n + 1)))).toBe("kept");
  expect(code(await d.pickup(1, factory, first))).toBe("ok");
  expect(await d.deliver(1, first, store)).toBe("ok");
  for (const one of [shipper, second]) await one.refresh();
  // The proof is asked of its carrier alone. The stop hands the box on, and the next carrier takes it.
  expect(page(first.get(), 1)).toContain("File the proof");
  expect(page(store.get(), 2)).toContain("Sign my half");
  expect(page(second.get(), 2)).toContain("Sign my half");
  expect(tripWords(shipper.get(), 2).slip.who).toBe(
    "Waiting for Pier 9 Cold Store and Kestrel Freight.",
  );
  expect(code(await d.pickup(2, store, second))).toBe("ok");
  expect((await d.live(1)).status).toBe("delivered");
  // It can still come later, and then it pays as before.
  await first.refresh();
  expect(code(await first.get().press("prove", 1))).toBe("ok");
});

test("a trip that waits for its new lock holds up neither the delivery nor the proof before it", async () => {
  const d = await devices();
  await d.lock();
  const [first, factory, store] = [await d.device([2]), await d.device([5]), await d.device([6])];
  expect(first.get().logger.keep(1, seedOf(await d.link(1)))).toBe("kept");
  expect(code(await d.pickup(1, factory, first))).toBe("ok");
  // The shipper takes trip 2 back and plans it again. It has not locked it yet.
  await d.back(2);
  await d.again(2, "same");
  expect(await d.live(2)).toMatchObject({ status: "planned", attempt: 1 });
  for (let second = 0; second < 20; second++) {
    d.wait(1);
    await first.refresh();
  }
  await store.refresh();
  expect(tripWords(store.get(), 1).slip).toMatchObject({ who: "You are Pier 9 Cold Store." });
  expect(code(await store.get().press("deliver", 1))).toBe("ok");
  await first.refresh();
  expect(page(first.get(), 1)).toContain("File the proof");
  expect(code(await first.get().press("prove", 1))).toBe("ok");
  // The box waits at the store until the shipper has locked the trip.
  await store.refresh();
  expect(store.get().next).toMatchObject({ press: "lock", position: 2, away: [{}] });
});

test("a browser with no key may sign all the same, and the link still brings the bonus before the deadline", async () => {
  const d = await devices();
  await d.lock();
  const [factory, hub] = [await d.device([5]), await d.device([6])];
  const cleared = await d.device([2]);
  const none =
    "This browser has no key for this trip's logger. Without it you cannot earn the 20 XLM. Ask Alder Vale Medical for the logger link.";
  expect(cleared.get().logger.keys).toEqual({ 1: "none" });
  expect(page(cleared.get(), 1)).toContain(none);
  expect(tripWords(cleared.get(), 1).slip).toMatchObject({
    action: "Sign without the logger's key",
    does: { half: 1 },
  });
  // The stop's own page says nothing of a key that is not its business.
  expect(page(factory.get(), 1)).not.toContain("This browser has no key");
  expect(tripWords(factory.get(), 1).slip.action).toBe("Sign my half");
  expect(code(await d.pickup(1, factory, cleared))).toBe("ok");
  expect(page(cleared.get(), 1)).toContain(none);
  expect(page(cleared.get(), 1)).not.toContain("earn all");
  expect(await d.deliver(1, cleared, hub)).toBe("ok");
  const words = tripWords(cleared.get(), 1);
  expect([words.logger, words.slip.action]).toEqual([none, ""]);
  expect(code(await cleared.get().press("prove", 1))).toBe("failed");
  expect(cleared.get().done).toBe(`${none} Nothing was sent.`);
  expect(cleared.get().logger.keep(1, seedOf(await d.link(1)))).toBe("kept");
  expect(tripWords(cleared.get(), 1).slip.action).toBe("File the proof");
  expect(code(await cleared.get().press("prove", 1))).toBe("ok");
  expect((await d.live(1)).status).toBe("cold");
});

test("a logger link is made only where the order is, for a locked trip whose carrier is on another device", async () => {
  const d = await devices();
  // Before the lock there is no key on the ledger to compare one with.
  expect(await d.link(1)).toBeNull();
  await d.lock();
  expect(await d.link(2)).toContain("/trips/2#l1.");
  // The carrier is one of the demo's companies in this browser.
  expect(await d.link(2, { seats: [d.seat(1), d.seat(3)] })).toBeNull();
  const { key, box } = d.world.kept.shipment(d.id) as Held;
  expect(await d.link(2, { held: () => undefined })).toBeNull();
  expect(await d.link(2, { held: () => ({ key, box, order: "" }) })).toBeNull();
  // Another box makes other loggers than the ones that were locked.
  expect(await d.link(2, { held: () => ({ key, box: "11".repeat(32), order: "x" }) })).toBeNull();
  // The shipper's own trip page offers it, and no other browser's does.
  const desk = await d.device([1], d.world.kept);
  expect(tripWords(desk.get(), 1).slip).toMatchObject({
    // The one with the key stands first, right under the address of the company that may have it.
    link: {
      label: "Copy the link for Brine Line Marine",
      does: { call: d.seat(2).signer.address, hand: { seed: d.seedOfTry(1, 2) } },
    },
    quiet: { label: "Copy the link for Sorrel Biologics", does: { call: d.seat(5).signer.address } },
  });
  expect(page(desk.get(), 2)).toContain("Copy the logger link for Kestrel Freight");
  expect(page((await d.device([1])).get(), 2)).not.toContain("logger link");
  expect((await d.device([1])).get().logger.hand(2)).toBeNull();
  // Where that page hands the box over too, the slip asks for the shipper's own half. The carrier has no key before it
  // gets this link, so its button stands on the page. Once a half waits to be sent, only that button does, and the
  // logger's key is behind a line of its own, which says when a carrier needs it.
  const both = await d.device([1, 5], d.world.kept);
  const made = { link: `${ORIGIN}/shipments/a/trips/1#h1.x`, until: (d.time() + 400) * 1000 };
  const waits = (apart: Parameters<typeof tripWords>[3]) =>
    renderToStaticMarkup(createElement(TripView, { play: both.get(), position: 1, apart, go() {} }));
  expect(tripWords(both.get(), 1, false, { made }).slip.action).toBe(
    "Copy the pickup link for Brine Line Marine",
  );
  const open = (html: string) =>
    html.replace(/<details.*?<\/details>/gs, "").match(/Copy the [^<]*link/g);
  expect(open(waits({}))).toEqual(["Copy the logger link"]);
  expect(waits({})).not.toContain('<details class="logger-link"');
  expect(open(waits({ made }))).toEqual(["Copy the pickup link"]);
  expect(waits({ made })).toMatch(
    /<details class="logger-link"><summary[^>]*>Does the carrier need the logger’s key\?<.*Copy the logger link for Brine Line Marine/s,
  );
  // A carrier that changes its device after the pickup loses the bonus without the key. The slip offers it then, once.
  const first = await d.device([2]);
  expect(first.get().logger.keep(1, seedOf(await d.link(1)))).toBe("kept");
  expect(code(await d.pickup(1, both, first))).toBe("ok");
  await both.refresh();
  expect(waits({}).match(/Copy the [^<]*link[^<]*/g)).toEqual(["Copy the link for Brine Line Marine"]);
  // A link that is not whole is no key.
  expect([loggerIn("#l1.ab"), loggerIn(`#h1.${"a".repeat(64)}`), loggerIn("")]).toEqual([
    null,
    null,
    null,
  ]);
});

const NONE = [null, null, null];
const marlow = (d: Devices) => ({ address: d.seat(9).signer.address, name: "Marlow Haulage" });

test("the plan offers a logger link only for a trip that the ledger shows locked for that very carrier", async () => {
  // Nothing is locked yet, and the server calls every trip open. It names no logger, so its word would be enough for a
  // key that no waybill has.
  const planned = await devices();
  const early = await planTold(planned, { status: "open", logger: null, waybillId: "0c".repeat(32) });
  expect(early.links()).toEqual(NONE);
  expect(early.words).not.toContain("logger link");

  // A key from before seeds named the carrier fits any company's name.
  for (const d of [await lockedBefore(), await devices()]) {
    await d.lock();
    const { terms } = await d.waybill(1);
    const honest = await planTold(d);
    expect(loggerKey(honest.links()[0] as string)).toBe(terms.logger);
    const swapped = await planTold(d, { carrier: marlow(d) });
    expect(swapped.links()).toEqual(NONE);
    expect(swapped.words).not.toContain("logger link");
    // Another waybill's id gives nothing either.
    const { waybillId } = await d.live(2);
    expect((await planTold(d, { waybillId })).links()[0]).toBeNull();
    // Stellar is silent, or its answer breaks.
    const silent = { kind: "silent", why: "down" } as const;
    for (const read of [async () => silent, () => Promise.reject(Error("broken"))])
      expect((await planTold(d, {}, { chain: { ...d.world.chain, read } })).links()).toEqual(NONE);
  }
});

test("a stranger's waybill that names a trip's logger gets nobody the key", async () => {
  // Every logger's public key is on the ledger. A stranger locks its own money for its own company with one of them,
  // and the server says that this waybill and this carrier are the shipper's trip.
  const d = await lockedBefore();
  const { terms } = await d.waybill(1);
  const [stranger, payer] = [d.seat(8), d.seat(9).signer];
  d.world.chain.fund(payer.address, 1000n * 10_000_000n);
  const theirs = {
    ...{ ...terms, nonce: "77".repeat(32), sponsor: payer.address },
    carrier: stranger.signer.address,
  };
  const sent = await d.world.chain.send({ kind: "open", terms: theirs }, { payer, signers: [] });
  expect(sent.kind).toBe("ok");
  const lie = (trip: Trip): Partial<Trip> =>
    trip.position === 1
      ? {
          waybillId: d.world.chain.waybillId(theirs),
          carrier: { address: theirs.carrier, name: "Brine Line Marine" },
        }
      : {};
  expect((await told(d, lie, [1], d.world.kept)).get().logger.hand(1)).toBeNull();
  const plan = await planTold(d, lie);
  expect(plan.links()[0]).toBeNull();
  expect(plan.links()[1]).toBe(loggerSeed(d.box, 2, 0));
});

test("both pages show the ledger's address at the logger link, and the name that the shipper locked for", async () => {
  const d = await devices();
  await d.lock();
  const [brine, kestrel] = [d.seat(2), d.seat(3)];
  const only = "Send it only to the company with this address.";
  /** An address as the page writes it: all of it, in groups of four. */
  const whole = (address: string) => (address.match(/.{1,4}/g) as string[]).join(" ");
  const pages = async (lie: Lie) => ({
    trip: page((await told(d, lie, [1, 5], d.world.kept)).get(), 1),
    slip: page((await told(d, lie, [1], d.world.kept)).get(), 1),
    plan: (await planTold(d, lie)).words,
  });
  const honest = await pages({});
  expect(honest.trip).toContain(
    `${only} ${whole(brine.signer.address)} Copy the logger link for ${brine.name}`,
  );
  expect(honest.plan).toContain(
    `${only} ${whole(brine.signer.address)} Copy the logger link for ${brine.name}`,
  );
  // Nobody of the pickup is in this browser, so the slip has the link for both. The carrier's has the key.
  expect(honest.slip).toContain(
    `${only} ${whole(brine.signer.address)} Copy the link for ${brine.name}`,
  );
  for (const words of Object.values(honest)) expect(words).not.toContain("You locked this trip for");

  // The address is the trip's, and the name is another company's.
  const renamed = await pages({ carrier: { ...marlow(d), address: brine.signer.address } });
  for (const words of Object.values(renamed)) {
    expect(words).toContain(`${only} ${whole(brine.signer.address)}`);
    expect(words).toContain(
      `You locked this trip for ${brine.name}. Steed now calls that company Marlow Haulage.`,
    );
    expect(words).toMatch(new RegExp(`Copy the (logger )?link for ${brine.name}`));
    expect(words).not.toMatch(/Copy the (logger )?link for Marlow Haulage/);
  }
  // A name that is gone is told too.
  const gone = await pages({ carrier: { name: null, address: brine.signer.address } });
  expect(gone.plan).toContain(
    `You locked this trip for ${brine.name}. Steed now gives that company no name.`,
  );

  // The names of two trips change places. Each link stays with the company that it was locked for.
  const names = { 1: kestrel.name, 2: brine.name } as { [position: number]: string };
  const swapped = await planTold(d, (trip) => {
    const { carrier, position } = trip;
    return carrier && names[position] ? { carrier: { ...carrier, name: names[position] } } : {};
  });
  for (const [n, seat] of [brine, kestrel].entries()) {
    const said = `You locked this trip for ${seat.name}. Steed now calls that company ${names[n + 1]}.`;
    expect(swapped.words).toContain(
      `${only} ${whole(seat.signer.address)} ${said} Copy the logger link for ${seat.name}`,
    );
    expect(swapped.links()[n]).toBe(d.seedOfTry(n + 1, n + 2));
  }
});

test("a lock without a note of the carrier's name has its address on the button", async () => {
  // As every lock before the name was noted.
  const d = await lockedBefore();
  const { address } = d.seat(2).signer;
  const short = `${address.slice(0, 4)}…${address.slice(-4)}`;
  const whole = (address.match(/.{1,4}/g) as string[]).join(" ");
  for (const words of [
    (await planTold(d)).words,
    page((await d.device([1, 5], d.world.kept)).get(), 1),
  ]) {
    expect(words).toContain(
      `Send it only to the company with this address. ${whole} This browser kept no name for this company. Compare the address. Copy the logger link for ${short}`,
    );
    expect(words).not.toContain("You locked this trip for");
  }
});

test("a silent Stellar is asked again until it answers, and no more once the page is left", async () => {
  const answers = [null, null, new Map([["a", 1]])];
  const [kept, silent]: [unknown[], boolean[]] = [[], []];
  let asked = 0;
  const ask = async () => answers[asked++] ?? null;
  const put = {
    keep: (found: unknown) => void kept.push(found),
    silent: (is: boolean) => void silent.push(is),
  };
  untilRead(ask, put, 5);
  await Bun.sleep(80);
  expect([asked, silent, kept]).toEqual([3, [true, true, false], [answers[2]]]);
  // Left while the first question was on its way: nothing is asked again.
  asked = 0;
  untilRead(ask, put, 5)();
  await Bun.sleep(40);
  expect([asked, silent.length]).toEqual([1, 3]);
});

test("while Stellar is silent the plan says so in the place of each logger link, and only there", async () => {
  const d = await devices();
  await d.lock();
  const quiet = { ...d.shipper.chain, read: async () => ({ kind: "silent", why: "down" }) as const };
  const waits = "Stellar is not answering. The logger link comes back when it does.";
  const times = async (by: Partial<Office>, lie: Lie = {}) =>
    (await planTold(d, lie, { chain: quiet, ...by })).words.split(waits).length - 1;
  expect(await waybillsOf({ ...d.shipper, chain: quiet }, d.id, (await d.read()).trips)).toBeNull();
  expect(await times({})).toBe(3);
  // With an answer the links are there and the words are not.
  const heard = await planTold(d);
  expect(heard.words).not.toContain(waits);
  expect(heard.links().every(Boolean)).toBe(true);
  // It is not said where there would be no link anyway: no lock, a carrier of the demo here, or an order from elsewhere.
  expect(await times({}, { status: "planned", waybillId: null })).toBe(0);
  expect(await times({ seats: [d.seat(1), d.seat(2), d.seat(3), d.seat(4)] })).toBe(0);
  expect(await times({ held: () => undefined })).toBe(0);
});

test("the link that a page copies for a carrier has the key that the page showed, and any other has none", () => {
  const seed = "5e".repeat(32);
  const link = tripLink(ORIGIN, "0f8b/6c", 2, { seed });
  expect(link).toBe(`${ORIGIN}/shipments/0f8b%2F6c/trips/2#l1.${seed}`);
  expect(loggerIn(new URL(link).hash)).toBe(seed);
  expect(tripLink(ORIGIN, "0f8b/6c", 2)).toBe(`${ORIGIN}/shipments/0f8b%2F6c/trips/2`);
});

test("a person's own company that carries can take the logger's key to another device", async () => {
  const d = await devices();
  await d.carry(1, 9);
  await d.lock();
  const own = { ...d.seat(9), name: "Rowan Freight" };
  const seats = [d.seat(1), d.seat(5), own];
  const quiet =
    /<details class="logger-link"><summary[^>]*>Does the carrier need the logger’s key\?<.*?<\/details>/gs;
  const here = await told(d, {}, seats, d.world.kept);
  expect(here.get().logger).toMatchObject({ keys: { 1: "here" }, hand: expect.any(Function) });
  const trip = renderToStaticMarkup(createElement(TripView, { play: here.get(), position: 1, go() {} }));
  const plan = await planTold(d, {}, { seats });
  for (const html of [trip, plan.html]) {
    const [line = ""] = html.match(quiet) ?? [];
    expect(line).toContain("Copy the logger link for Marlow Haulage");
    // It is offered behind that line and nowhere else.
    expect(html.replace(quiet, "")).not.toContain("Copy the logger link for Marlow Haulage");
  }
  // The phone earns the bonus with it.
  const [phone, stop] = [await d.device([9]), await d.device([6])];
  expect(phone.get().logger.keep(1, plan.links()[0] as string)).toBe("kept");
  expect(code(await d.pickup(1, await d.device([5]), phone))).toBe("ok");
  expect(await d.deliver(1, phone, stop)).toBe("ok");
  expect(code(await phone.get().press("prove", 1))).toBe("ok");
  // A company of the demo is in this browser and nowhere else, so nothing is offered for it.
  const demo = await d.device([1, 3, 6], d.world.kept);
  expect(page(demo.get(), 2)).not.toContain("logger link");
  expect((await planTold(d, {}, { seats: [d.seat(1), d.seat(3)] })).links()[1]).toBeNull();
});

test("no invitation leaves a browser without the order, and that browser can still take money back", async () => {
  const d = await devices();
  const other = d.office(d.store());
  const before = await d.read();
  const asked: unknown[] = [];
  const api = {
    ...other.api,
    invite: async (...given: unknown[]) => {
      asked.push(given);
      return [];
    },
  };
  const made = inviteTo({ ...other, api }, ORIGIN, d.id, "carrier:1", "Brine Line Marine");
  expect(await made.catch((fault: Error) => fault.message)).toBe(ELSEWHERE);
  expect(asked).toEqual([]);
  const at = { locking: false, busy: false, online: true, done: null };
  expect(deskSlip(other, d.id, before, START, at)).toMatchObject({
    small: "Lock it in the browser that wrote this order.",
    does: null,
  });
  expect(deskSlip(d.shipper, d.id, before, START, at).does).toBe("lock");
  const draft: Shipment = {
    ...before,
    shipmentId: null,
    stops: before.stops.map((s) => ({ ...s, company: null })),
    trips: before.trips.map((t) => ({ ...t, carrier: null })),
  };
  const plan = (elsewhere: boolean) =>
    text(
      renderToStaticMarkup(
        createElement(PlanView, {
          shipment: draft,
          me: { n: 9, name: "Alder Vale Medical" },
          now: START,
          at,
          links: {},
          elsewhere,
          onDraft: async () => true,
          onInvite: async () => {},
        }),
      ),
    );
  const presses = /Make link|Change the stops|Change the price|Add a trip/;
  expect(plan(false)).toMatch(presses);
  expect(plan(true)).not.toMatch(presses);
  expect(plan(true)).toContain(ELSEWHERE);
  await d.lock();
  expect((await d.back(1, other)).answer.kind).toBe("ok");
  expect((await d.live(1)).status).toBe("refunded");
});

for (const last of ["carrier", "stop"] as const)
  test(`the logger that a carrier starts runs on while its page is closed, also when the ${last} sent the pickup`, async () => {
    const d = await devices();
    await d.lock();
    const [factory, hub, kept] = [await d.device([5]), await d.device([6]), d.store()];
    kept.saveSeed(d.id, 1, d.seedOfTry(1, 2));
    const carrier = await d.device([2], kept);
    if (last === "carrier") {
      expect(code(await d.pickup(1, factory, carrier))).toBe("ok");
      expect(tripWords(carrier.get(), 1).running).toBe(
        "The simulated logger runs until the stop signs, also when this page is closed.",
      );
    } else expect(code(await d.pickup(1, carrier, factory))).toBe("ok");
    // The carrier's page is closed from here on. Nothing reads the box in its browser.
    d.wait(400);
    await hub.refresh();
    expect(code(await hub.get().press("deliver", 1))).toBe("ok");
    const wid = (await d.live(1)).waybillId as string;
    expect(kept.run(wid)?.readings.length).toBeLessThan(2);
    d.wait(30);
    // Another browser of the same company holds the key and never signed. It makes up no record.
    const never = await d.device([2]);
    expect(never.get().logger.keep(1, d.seedOfTry(1, 2))).toBe("kept");
    expect(never.kept.run(wid)?.readings ?? []).toEqual([]);
    expect(code(await never.get().press("prove", 1))).toBe("failed");
    expect(never.get().done).toBe("This browser does not hold this trip's readings. Nothing was sent.");
    const open = await d.device([2], kept);
    expect(open.get().boxes[1]).toMatchObject({ signed: true, failing: 0 });
    expect(open.get().boxes[1]?.slots).toHaveLength(16);
    expect(code(await open.get().press("prove", 1))).toBe("ok");
    expect((await d.live(1)).status).toBe("cold");
    expect(xlm(moneyOf([await d.live(1)]).carriers)).toBe("80");
  });

test("a pickup that the carrier's wallet declined starts no logger", async () => {
  const d = await devices();
  await d.lock();
  const kept = d.store();
  kept.saveSeed(d.id, 1, d.seedOfTry(1, 2));
  const { signer } = d.seat(2);
  const no = async () => {
    throw Error("declined");
  };
  const both = [
    {
      ...d.seat(2),
      signer: { ...signer, entry: undefined, authorize: no, transaction: no, message: no },
    },
    d.seat(5),
  ];
  const play = makePlay({ ...playWorld(d.world), seats: both as Seat[], kept }, d.id);
  await play.ready;
  expect(code(await play.get().press("pickup", 1))).toBe("failed");
  const wid = (await d.live(1)).waybillId as string;
  expect(kept.run(wid)?.on ?? false).toBe(false);
});

test("a logger that runs for days keeps few readings, and still says when the seal broke", async () => {
  const d = await devices();
  const [day, w] = [86_400, d.world];
  for (const n of [1, 2, 3]) {
    const { terms } = await d.live(n);
    await d.api.saveTrip(d.id, n, {
      attempt: 0,
      terms: { ...terms, pickupBy: n * day, deliverBy: (n + 3) * day, proveSecs: day },
      newCarrier: false,
      giver: "stop",
    });
  }
  await d.lock();
  // The shipper has signed out of this browser. What the browser kept of the order does not stop the others.
  const both = await d.device([2, 5, 6], w.kept);
  expect(code(await both.get().press("pickup", 1))).toBe("ok");
  // The page stays open for a while at every hour of three days, as a page that is left open would read.
  for (let hour = 0; hour < 72; hour++) {
    d.wait(3570);
    for (let beat = 0; beat < 30; beat++) {
      d.wait(1);
      if (beat % 10 === 0) await both.refresh();
    }
  }
  const wid = (await d.live(1)).waybillId as string;
  const size = () => JSON.stringify(w.kept.run(wid)).length;
  expect(size()).toBeLessThan(150_000);
  expect(code(await both.get().press("openBox", 1))).toBe("ok");
  d.wait(20);
  await both.refresh();
  // An open box warms up second by second, also on the third day.
  expect(both.get().boxes[1]?.centi).toBeGreaterThan(1000);
  both.get().closeBox(1);
  d.wait(600);
  expect(code(await both.get().press("deliver", 1))).toBe("ok");
  expect(both.get().boxes[1]?.opened).toBe(true);
  expect(size()).toBeLessThan(150_000);
});

/** Trip 1 is picked up, and nobody signs for the box. After the deadline the money that is left goes back. */
async function missed() {
  const d = await devices();
  await d.lock();
  const [factory, hub] = [await d.device([5]), await d.device([6])];
  const first = await d.device([2]);
  first.get().logger.keep(1, seedOf(await d.link(1)));
  expect(code(await d.pickup(1, factory, first))).toBe("ok");
  d.wait(1300);
  expect((await d.back(1)).money).toBe(700_000_000n);
  return { ...d, hub, first };
}
const asks = (shipment: Shipment, trip: Trip, now: number, more: Partial<ReplaceProps> = {}) =>
  text(
    renderToStaticMarkup(
      createElement(Replace, {
        shipment,
        trip,
        now,
        spare: null,
        busy: false,
        returning: false,
        onTakeBack() {},
        onAgain: async () => true,
        onSpare() {},
        ...more,
      }),
    ),
  );
/** What a reader of the shipment's link finds, from the ledger alone. */
async function check(d: Devices) {
  const link = shareLink(await d.read(), ORIGIN) as string;
  const parts = decodeLink(new URL(link).hash.slice(1)) as ShipmentLink;
  const id = new URL(link).pathname.split("/").at(-1) as string;
  return checkShipment(id, parts, d.world.chain);
}

test("after a missed delivery the plan asks who has the box, and locks nothing after it first", async () => {
  const d = await missed();
  const shipment = await d.read();
  const trip = await d.live(1);
  expect(planHead(shipment, false)[0]).toBe("Nobody signed for the box of trip 1. 70 XLM came back.");
  const form = asks(shipment, trip, d.time());
  for (const words of [
    "Plan trip 1, second try",
    "Who has the box now?",
    "Brine Line Marine keeps it and tries again",
    "Another carrier takes it from Brine Line Marine",
    "You hand it over this time, so you and Brine Line Marine sign the pickup.",
    "Steed cannot record a box that went back. Write a new order for it.",
  ])
    expect(form).toContain(words);
  expect(needsYou([shipment], d.time()).find((need) => need.kind === "again")).toMatchObject({
    what: "Trip 1 has to be planned again",
    why: "Its money came back before the box arrived. Brine Line Marine still has the box.",
    href: `/shipments/${d.id}/plan#trip-1`,
  });
  // Trip 2's money comes back too, and it is planned again first. It waits for trip 1.
  expect((await d.back(2)).answer.kind).toBe("ok");
  await d.again(2, "same");
  const waiting = await d.read();
  const at = { locking: false, busy: false, online: true, done: null };
  expect(deskSlip(d.shipper, d.id, waiting, d.time(), at)).toMatchObject({
    small: "Plan trip 1 again first. Its box has to arrive before the next trip starts.",
    does: null,
  });
  expect(nextStep(waiting, d.time()).href).toBe(`/shipments/${d.id}/plan#trip-1`);
  const desk = await d.device([1], d.world.kept);
  expect(desk.get().next).toBeNull();
  expect(tripWords(desk.get(), 1).slip).toMatchObject({
    action: "Plan trip 1 again",
    does: { go: `/shipments/${d.id}/plan#trip-1` },
  });
  expect(needsYou([waiting], d.time()).map((need) => need.kind)).not.toContain("unlocked");
  await d.again(1, "holder");
  expect(deskSlip(d.shipper, d.id, await d.read(), d.time(), at)).toMatchObject({ does: "lock" });
});

test("a sixth try is refused in words, and the plan says how the box goes on", async () => {
  const d = await devices();
  await d.lock();
  for (let attempt = 0; attempt < 5; attempt++) {
    expect((await d.live(1)).attempt).toBe(attempt);
    expect((await d.back(1)).answer.kind).toBe("ok");
    if (attempt === 4) break;
    await d.again(1, "same");
    expect((await d.lock()).locked).toEqual([1]);
  }
  const [shipment, trip] = [await d.read(), await d.live(1)];
  const why =
    "This trip has had five tries, and that is the most. Take back the money of the trips after it, and write a new order for the box.";
  const form = asks(shipment, trip, d.time());
  expect(form).toContain(`${why} Copy into a new order`);
  expect(form).not.toMatch(/sixth|Save trip/);
  const at = { locking: false, busy: false, online: true, done: null };
  expect(deskSlip(d.shipper, d.id, shipment, d.time(), at)).toMatchObject({ small: why, does: null });
  expect(nextStep(shipment, d.time())).toMatchObject({ href: `/shipments/${d.id}/plan#trip-1` });
  expect(needsYou([shipment], d.time())[0]).toMatchObject({
    what: "Trip 1 cannot be planned again",
    why,
    action: "Open the plan",
  });
  const desk = await d.device([1], d.world.kept);
  expect(tripWords(desk.get(), 1).slip).toMatchObject({ action: "Open the plan", small: why });
  // The server refuses it too, whatever a page asks.
  const { terms } = trip;
  const asked = d.api.saveTrip(d.id, 1, { attempt: 5, terms, newCarrier: false, giver: "stop" });
  expect(await asked.then(() => "saved").catch(() => "refused")).toBe("refused");
  // With nothing locked after it, only the new order is left to do.
  for (const n of [2, 3]) await d.back(n);
  expect(asks(await d.read(), await d.live(1), d.time())).toContain(
    "This trip has had five tries, and that is the most. Write a new order for the box.",
  );
});

for (const path of ["plan", "trip"] as const) {
  /** Locks from one of the two screens. The trip screen needs every company's key, as in the demo. */
  const lockFrom = async (d: Awaited<ReturnType<typeof missed>>) => {
    if (path === "plan") return expect((await d.lock()).locked).toEqual([1]);
    const desk = await d.device([1, 2, 3, 4, 5, 6, 7, 8, 9], d.world.kept);
    expect(desk.get().next).toMatchObject({ press: "lock", position: 1 });
    expect(code(await desk.get().press("lock", 1))).toBe("ok");
  };

  test(`the carrier that has the box keeps it and tries again, locked from the ${path} screen`, async () => {
    const d = await missed();
    await d.again(1, "holder");
    const trip = await d.live(1);
    expect([trip.carrier?.name, trip.giver?.name]).toEqual(["Brine Line Marine", "Alder Vale Medical"]);
    expect(planFault(await d.read(), d.time())).toBeNull();
    await lockFrom(d);
    const [shipper, carrier] = [await d.device([1], d.world.kept), d.first];
    await carrier.refresh();
    expect(page(carrier.get(), 1)).toContain("The box is with Brine Line Marine.");
    const me = d.seat(2).signer.address;
    expect(workRows([await d.world.api.as(me).get(d.id)], 2)[0]?.line).toStartWith(
      "You still have this box. Sign its pickup again with Alder Vale Medical by ",
    );
    carrier.get().logger.keep(1, seedOf(await d.link(1)));
    expect(code(await d.pickup(1, shipper, carrier))).toBe("ok");
    expect(await d.deliver(1, carrier, d.hub)).toBe("ok");
    expect(code(await carrier.get().press("prove", 1))).toBe("ok");
    expect(await check(d)).toMatchObject({
      rows: { oneShipment: "holds", custody: "holds" },
      faults: [],
    });
    // 10 for the pickup that was missed, and all 80 for the try that arrived.
    const all = (await d.read()).trips.filter((t) => t.position === 1);
    expect(xlm(moneyOf(all).carriers)).toBe("90");
  });

  test(`another carrier takes the box from the one that has it, locked from the ${path} screen`, async () => {
    const d = await missed();
    await d.again(1, { label: "Marlow Haulage" }, 9);
    const trip = await d.live(1);
    expect([trip.carrier?.name, trip.giver?.name]).toEqual(["Marlow Haulage", "Brine Line Marine"]);
    await lockFrom(d);
    const next = await d.device([9]);
    expect(next.get().logger.keep(1, seedOf(await d.link(1)))).toBe("kept");
    // The new carrier is not shown the try before its own, and still reads where the box is.
    expect(next.get().shipment.trips).toHaveLength(1);
    expect(page(next.get(), 1)).toContain("The box is with Brine Line Marine.");
    const me = d.seat(9).signer.address;
    expect(workRows([await d.world.api.as(me).get(d.id)], 9)[0]?.line).toStartWith(
      "Brine Line Marine still has this box and hands it to you by ",
    );
    // The old carrier finds its part of it on its own list of work.
    const old = d.seat(2).signer.address;
    const rows = workRows([await d.world.api.as(old).get(d.id)], 2);
    expect(rows[0]).toMatchObject({ group: "now", action: "Hand over the box" });
    expect(rows[0]?.line).toStartWith("You still have this box. Marlow Haulage takes it from you by");
    expect(code(await d.pickup(1, d.first, next))).toBe("ok");
    expect(await d.deliver(1, next, d.hub)).toBe("ok");
    expect(code(await next.get().press("prove", 1))).toBe("ok");
    expect(await check(d)).toMatchObject({
      rows: { oneShipment: "holds", custody: "holds" },
      faults: [],
    });
  });
}

test("the shipper reads before the pickup and on the way that nobody can stop the trip", async () => {
  const d = await devices();
  const [a, b, c] = [await d.device([1]), await d.device([2]), await d.device([5])];
  const read = async () => {
    await a.refresh();
    return page(a.get(), 1);
  };
  const words =
    /Nobody can stop this trip after the pickup\. If the box is not signed for by \d+ \w+, \d\d:\d\d UTC, 70 XLM comes back\./;
  await d.lock();
  expect(await read()).toMatch(words);
  // Only the shipper's money comes back, so nobody else reads it.
  await b.refresh();
  expect(page(b.get(), 1)).not.toMatch(words);
  expect(code(await d.pickup(1, c, b))).toBe("ok");
  expect(await read()).toMatch(words);
  // Trip 2 was never picked up in time. There is nothing on the way that could be stopped.
  d.wait(24 * 3600);
  await a.refresh();
  expect(page(a.get(), 2)).toContain("Too late to pick up.");
  expect(page(a.get(), 2)).not.toMatch(words);
});

test("the amount stands over the button only for a passkey, whose prompt shows none", () => {
  const [passkey, key] = [`C${"A".repeat(55)}`, `G${"A".repeat(55)}`];
  const pays = [
    { stroops: 800_000_000n, to: "Brine Line Marine" },
    { stroops: 1_150_000_000n, to: "Kestrel Freight" },
    { stroops: 400_000_000n, to: "Swift Wing Air" },
  ];
  expect(amountsFor([key, passkey], pays.slice(1, 2))).toBe(
    "Your device does not show the amount. It is here: 115 XLM for Kestrel Freight.",
  );
  expect(amountsFor([passkey], pays)).toBe(
    "Your device does not show the amount. It is here: 80 XLM for Brine Line Marine, 115 XLM for Kestrel Freight and 40 XLM for Swift Wing Air.",
  );
  expect([amountsFor([key, undefined], pays), amountsFor([passkey], [])]).toEqual(["", ""]);
});
