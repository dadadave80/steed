// The plan and the trip screen lock through one guard. Every server that lies is tried against both, and each is
// pressed after the other has locked.
import { expect, test } from "bun:test";
import { tripNonce } from "@steed/sdk/shipment";
import type { Shipment, Trip } from "@steed/sdk/shipment-wire";
import type { Act, Chain, Signer, Waybill } from "@steed/sdk/waybill-types";
import {
  type Held,
  isOffset,
  NO_SEAT_HERE,
  NO_SUCH_GIVER,
  NOT_ALL_READ,
  NOT_KEPT,
  NOT_THE_LEDGER,
  NOT_THE_PLAN,
  NOT_THE_RECORD,
  NOT_THE_SEALED,
  notesOf,
  sealedOf,
  wholeId,
} from "./agreed";
import { fakeSigner, fakeWorld, playWorld, silence } from "./fake";
import { type Lock, lockTrips } from "./lock";
import { giveBack, lockedWords, type Office, planAgain } from "./office";
import { alone, makePlay } from "./play";
import { DRAFT, SEATS, START, STOPS, TRIPS } from "./sample";
import { StoreFault } from "./store";
import type { Seat, ShipApi } from "./types";

const XLM = 10_000_000n;
/** The one sentence of both screens for a browser that did not write the order. */
const WRITTEN_ELSEWHERE =
  "This order was written in another browser. Lock it there. Nothing was signed and nothing was sent.";
const PATHS = ["plan", "trip"] as const;
type Path = (typeof PATHS)[number];
type Why = "plan" | "ledger" | "note" | "sealed" | "giver" | "order" | "partial" | "pending";
/** What each screen says for each reason to sign nothing. */
const SAID: Record<Path, Record<Why, string | RegExp>> = {
  plan: {
    plan: "The server's answer does not match the plan on this page. Nothing was signed and nothing was sent. Load the page again.",
    ledger:
      "The server's answer does not match the ledger. Nothing was signed and nothing was sent. Load the page again.",
    note: "The server's answer does not match the ledger. Nothing was signed and nothing was sent. Load the page again.",
    sealed: NOT_THE_SEALED,
    giver: NO_SUCH_GIVER,
    order: WRITTEN_ELSEWHERE,
    partial:
      "Stellar did not give the whole answer. Nothing was signed and nothing was sent. Try again in a minute.",
    pending:
      /^This browser already signed trip 1 with other terms, and that lock may still land\. Nothing was signed and nothing was sent\. Trip 1 can be locked with new terms from \d\d:\d\d, when the first pickup time has passed\.$/,
  },
  trip: {
    plan: NOT_THE_PLAN,
    ledger: NOT_THE_LEDGER,
    note: NOT_THE_RECORD,
    sealed: NOT_THE_SEALED,
    giver: NO_SUCH_GIVER,
    order: WRITTEN_ELSEWHERE,
    partial: NOT_ALL_READ,
    pending: NOT_THE_RECORD,
  },
};

/** One browser: a ledger, one store, a server that can be made to lie, and a shipper's key that counts what it signs. */
async function browser() {
  let now = START;
  const world = await fakeWorld(() => now);
  const told = {
    /** Changes the answers of the routes named in on, or of every route. */
    lie: null as ((answer: Shipment) => Shipment) | null,
    on: null as string[] | null,
    /** A server that stands in for the honest one. */
    api: null as ShipApi | null,
    chain: {} as Partial<Chain>,
    signed: 0,
  };
  const counted = (signer: Signer): Signer => ({
    address: signer.address,
    message: (...given) => (told.signed++, signer.message(...given)),
    authorize: (...given) => (told.signed++, signer.authorize(...given)),
    transaction: (...given) => (told.signed++, signer.transaction(...given)),
  });
  const seats: Seat[] = world.seats.map((seat) => ({ ...seat, signer: counted(seat.signer) }));
  const shipper = seats[0] as Seat;
  const honest = world.api.as(shipper.signer.address);
  type Calls = Record<PropertyKey, unknown>;
  const api = new Proxy(honest, {
    get(real, name) {
      const from = (told.api ?? real) as unknown as Calls;
      const call = from[name];
      if (typeof call !== "function") return call;
      return async (...given: unknown[]) => {
        const answer = await call.apply(from, given);
        const lies = told.lie && (!told.on || told.on.includes(String(name)));
        return lies ? told.lie?.(answer as Shipment) : answer;
      };
    },
  });
  const chain = new Proxy(world.chain, {
    get: (real, name) => (told.chain as Calls)[name] ?? (real as unknown as Calls)[name],
  });
  const office: Office = {
    me: shipper,
    seats,
    spare: null,
    api,
    chain,
    secrets: () => world.kept.shipment(world.id) as Held,
    held: (id) => world.kept.shipment(id),
    signed: notesOf(world.kept),
    sealed: sealedOf(world.kept),
  };
  /** Opens a shipment on one of the two screens that can lock it: the world's own, or the one the address names. */
  async function open(path: Path, over: { alone?: typeof alone } = {}, id = world.id) {
    if (path === "plan") {
      let shown = await api.get(id);
      return {
        async refresh() {
          shown = await api.get(id);
        },
        async press() {
          const lock = (await lockTrips(office, id, shown)) as Lock;
          return { ok: lock.answer.kind === "ok", said: lockedWords(lock, shown.trips, shipper.name) };
        },
      };
    }
    const play = makePlay({ ...playWorld(world), seats, api: () => api, chain, ...over }, id);
    await play.ready;
    return {
      refresh: play.refresh,
      async press() {
        const answer = await play.get().press("lock", 1);
        return { ok: answer.kind === "ok", said: play.get().done ?? "" };
      },
    };
  }
  /** Locks the first n of the three trips from one screen. After them the wallet is closed, so nothing more can land. */
  async function lockFrom(path: Path, n: number) {
    let sends = 0;
    told.chain.send = async (act, by) =>
      ++sends > n ? { kind: "failed", why: "wallet" } : world.chain.send(act, by);
    expect((await (await open(path)).press()).ok).toBe(n === 3);
    told.chain = {};
    expect([world.chain.dump().rows.size, world.chain.held()]).toEqual([
      n,
      n === 3 ? 235n * XLM : 80n * XLM,
    ]);
    // The shipment id every nonce came from is kept beside the key, whichever screen locked, with its number of stops.
    expect(world.kept.shipment(world.id)).toMatchObject({
      sealed: (await honest.get(world.id)).shipmentId as string,
      stops: 4,
    });
  }
  /** A press that must sign nothing, send nothing and say why in this screen's own words. */
  async function refused(path: Path, why: Why, id = world.id) {
    const page = await open(path, {}, id);
    const [signed, sent, held] = [told.signed, world.chain.sent.length, world.chain.held()];
    const { ok, said } = await page.press();
    expect([ok, told.signed, world.chain.sent.length, world.chain.held()]).toEqual([
      false,
      signed,
      sent,
      held,
    ]);
    const words = SAID[path][why];
    if (typeof words === "string") expect(said).toBe(words);
    else expect(said).toMatch(words);
    expect(said).not.toMatch(/refused/i);
  }
  return {
    world,
    told,
    seats,
    shipper,
    honest,
    office,
    open,
    lockFrom,
    refused,
    opens: () => world.chain.sent.filter((act) => act.kind === "open").length,
    /** The browser's storage is cleared: no key, no order, no shipment id and no note of any lock. */
    clear() {
      const { shipments, runs } = world.dump().kept;
      for (const held of [shipments, runs]) for (const name of Object.keys(held)) delete held[name];
    },
    pass(seconds: number) {
      now += seconds;
    },
    /** The server and Stellar are honest again. */
    mend() {
      Object.assign(told, { lie: null, on: null, api: null, chain: {} });
    },
  };
}
type Browser = Awaited<ReturnType<typeof browser>>;

const withTrip = (shipment: Shipment, position: number, change: (trip: Trip) => Trip): Shipment => ({
  ...shipment,
  trips: shipment.trips.map((trip) => (trip.live && trip.position === position ? change(trip) : trip)),
});
/** One more live row: trip 1 again, not locked, under this number. */
const copied = (answer: Shipment, position: unknown): Shipment => ({
  ...answer,
  trips: [
    ...answer.trips,
    { ...(answer.trips[0] as Trip), position: position as number, status: "planned", waybillId: null },
  ],
});
/** The same shipment with the id that fits its order and end stops, as a server that changed them would give it. */
const resealed = (b: Browser, answer: Shipment): Shipment => ({
  ...answer,
  shipmentId: wholeId(answer, b.world.key, answer.shipper.address),
});
const otherOrder = (answer: Shipment): Shipment => ({ ...answer, orderFile: `${answer.orderFile} ` });
function otherEnd(answer: Shipment, seats: Seat[]): Shipment {
  const other = { address: (seats[8] as Seat).signer.address, name: (seats[8] as Seat).name };
  const last = answer.stops.length - 1;
  return {
    ...withTrip(answer, last, (trip) => ({ ...trip, receiver: other })),
    stops: answer.stops.map((stop) => (stop.position === last ? { ...stop, company: other } : stop)),
  };
}
/** The plan with every deadline that is still an offset made a time, counted from lead. */
const dated = (plan: Shipment, lead: number): Shipment => ({
  ...plan,
  trips: plan.trips.map((trip) => ({
    ...trip,
    terms: {
      ...trip.terms,
      pickupBy: isOffset(trip.terms.pickupBy) ? lead + trip.terms.pickupBy : trip.terms.pickupBy,
      deliverBy: isOffset(trip.terms.deliverBy) ? lead + trip.terms.deliverBy : trip.terms.deliverBy,
    },
  })),
});
/** A company of this browser that holds no place on the plan, under whatever name the server likes. */
const spare = ({ seats }: Browser) => ({
  address: (seats[8] as Seat).signer.address,
  name: "Pier 9 Cold Store",
});
/** Trips 1 and 3 hand the box to that company. The stops on the page stay as they are. */
const strangeReceiver = (answer: Shipment, b: Browser): Shipment =>
  [1, 3].reduce((plan, n) => withTrip(plan, n, (trip) => ({ ...trip, receiver: spare(b) })), answer);
/** That company gives trip 1 its box, and the factory on the page does not. */
const strangeGiver = (answer: Shipment, b: Browser): Shipment =>
  withTrip(answer, 1, (trip) => ({ ...trip, giver: spare(b) }));
/**
 * One more stop, held by the company of the last one, and a trip 4 to it with the price of trip 1. The shipment's id
 * covers only the first and the last stop's company, so it stays the same.
 */
function longer(answer: Shipment): Shipment {
  const [last, first] = [answer.stops.at(-1), answer.trips.find((trip) => trip.position === 1)];
  if (!last || !first) return answer;
  const position = last.position + 1;
  const to = { ...first, position, giver: last.company, receiver: last.company };
  return {
    ...answer,
    stops: [...answer.stops, { ...last, position, name: "Harbor Street Annex" }],
    trips: [...answer.trips, { ...to, live: true, attempt: 0, status: "planned", waybillId: null }],
  };
}
const raised = (answer: Shipment): Shipment => ({
  ...answer,
  trips: answer.trips.map((trip) => ({ ...trip, attempt: 1 })),
});
/** A server that holds only this plan, has forgotten every lock, and agrees to whatever it is asked. */
function forgetful(plan: Shipment): ShipApi {
  const held = structuredClone(plan);
  const trip = (position: number) => held.trips.find((t) => t.live && t.position === position) as Trip;
  const answer = async () => structuredClone(held);
  return {
    get: answer,
    seal: answer,
    saveTrip(_: string, position: number, { attempt, terms }: Pick<Trip, "attempt" | "terms">) {
      Object.assign(trip(position), { attempt, terms });
      return answer();
    },
    link(_: string, position: number, __: number, waybill: string) {
      trip(position).waybillId = waybill;
      return answer();
    },
  } as unknown as ShipApi;
}

// The page shows the honest plan. Then one answer on the way to the lock is another plan.
const lies: [string, (answer: Shipment, b: Browser) => Shipment][] = [
  [
    "another carrier address",
    (answer, { seats }) =>
      withTrip(answer, 2, (trip) => ({
        ...trip,
        carrier: { address: (seats[3] as Seat).signer.address, name: "Kestrel Freight" },
      })),
  ],
  [
    "a higher fee",
    (answer) =>
      withTrip(answer, 1, (trip) => ({ ...trip, terms: { ...trip.terms, pickupFee: "200000000" } })),
  ],
  [
    "a longer time to prove",
    (answer) =>
      withTrip(answer, 3, (trip) => ({ ...trip, terms: { ...trip.terms, proveSecs: 86_400 } })),
  ],
  [
    "a swapped stop",
    (answer) => {
      const [a, b] = [answer.stops[1], answer.stops[2]];
      if (!a || !b) return answer;
      return {
        ...answer,
        stops: answer.stops.map((stop) =>
          stop === a
            ? { ...b, position: a.position }
            : stop === b
              ? { ...a, position: b.position }
              : stop,
        ),
      };
    },
  ],
  ["a changed order", (answer) => ({ ...answer, orderFile: `${answer.orderFile} and 40 more` })],
  [
    "another shipper",
    (answer, { seats }) => ({
      ...answer,
      shipper: { ...answer.shipper, address: (seats[8] as Seat).signer.address },
    }),
  ],
  ["another key", (answer) => ({ ...answer, key: "5e".repeat(32) })],
  ["another shipment id", (answer) => ({ ...answer, shipmentId: "5e".repeat(32) })],
  ["the same plan under another id", (answer) => ({ ...answer, id: "another-id" })],
  ["a later try", raised],
  ["trip 1 a second time", (answer) => copied(answer, 1)],
  ["a trip 4 of three", (answer) => copied(answer, 4)],
];
for (const path of PATHS)
  for (const [name, lie] of lies)
    for (const on of ["get", "saveTrip", "link"])
      test(`the ${path} screen signs nothing when the server answers ${on} with ${name}`, async () => {
        const b = await browser();
        const page = await b.open(path);
        b.told.lie = (answer) => lie(answer, b);
        b.told.on = [on];
        const { ok, said } = await page.press();
        expect([ok, b.told.signed, b.world.chain.sent, b.world.chain.held()]).toEqual([
          false,
          0,
          [],
          0n,
        ]);
        // The trip screen has one sentence for every answer that is not the plan on it.
        expect(said).toBe(
          name.endsWith("another id") && path === "plan"
            ? "The server answered about another shipment. Nothing was signed and nothing was sent. Load the page again."
            : (SAID[path].plan as string),
        );
        // An honest answer after that locks what the screen shows, once.
        b.mend();
        await page.refresh();
        expect((await page.press()).ok).toBe(true);
        expect([b.opens(), b.world.chain.held()]).toEqual([3, 235n * XLM]);
      });

type Turn = {
  name: string;
  /** How many of the three trips are locked before the server turns. */
  locked: (0 | 1 | 3)[];
  /** Makes the server, Stellar or this browser's store what the test is about. before: the plan before any lock. */
  turn(b: Browser, before: Shipment): void | Promise<void>;
  why: Why;
};
/** The server answers the same way everywhere, so the page shows it too. */
const everywhere = (lie: (answer: Shipment, b: Browser) => Shipment) => (b: Browser) => {
  b.told.lie = (answer) => lie(answer, b);
};
const turns: Turn[] = [
  // A trip number is hashed to the same bytes as 1 and as "1". A number past the last stop is a trip nobody sees.
  // The server lists such a trip beside the real ones, and agrees to every time and waybill it is told for it.
  ...(
    [
      ["trip 1 a second time", 1],
      ["trip 1 a second time, as text", "1"],
      ["a trip 4 of three", 4],
      ["a trip 9 of three", 9],
      ["a trip 0", 0],
      ["a trip -1", -1],
      ["a trip 1.5", 1.5],
      ["a trip without a number", null],
    ] as const
  ).map(
    ([name, position]): Turn => ({
      name: `lists ${name}`,
      locked: [0, 1, 3],
      async turn(b) {
        b.told.api = forgetful(copied(await b.honest.get(b.world.id), position));
      },
      why: "plan",
    }),
  ),
  {
    name: "numbers trip 2 as text",
    locked: [0, 1],
    turn: everywhere((answer) => withTrip(answer, 2, (trip) => ({ ...trip, position: "2" as never }))),
    why: "plan",
  },
  {
    // Only the order's text is hashed into the shipment id. The goods a server lists beside it are not.
    name: "lists 400 doses beside an order whose text says 40",
    locked: [0],
    turn: (b, before) => {
      const { key, box } = b.world;
      const order = (before.orderFile as string).replace("400", "40");
      expect([order === before.orderFile, before.goods[0]?.quantity]).toEqual([false, 400]);
      // The text is the one this browser kept, as if 40 had been typed here.
      b.world.kept.saveShipment(b.world.id, { key, box, order });
      b.told.api = forgetful(resealed(b, { ...before, orderFile: order }));
    },
    why: "plan",
  },
  // The plan shows each stop's company. It never shows a trip's own giver or receiver, and the receiver's signature
  // alone pays the delivery fee.
  {
    name: "names a company that holds no stop as the receiver of trips 1 and 3",
    locked: [0, 1],
    turn: everywhere(strangeReceiver),
    why: "plan",
  },
  {
    name: "names a company that holds no stop as the giver of trip 1",
    locked: [0],
    turn: everywhere(strangeGiver),
    why: "giver",
  },
  {
    name: "names a company that holds no stop as the giver of trip 1, with deadlines that are times already",
    locked: [0],
    turn: everywhere((answer, b) => dated(strangeGiver(answer, b), START + 30)),
    why: "giver",
  },
  {
    // A carrier that picked up an earlier try may give the box to the next one. Only the ledger says that it did.
    name: "names a company that holds no stop as the giver of trip 1, beside an old try that it makes up",
    locked: [0],
    turn: (b, before) => {
      const lied = strangeGiver(before, b);
      const old = {
        ...(lied.trips[0] as Trip),
        live: false,
        attempt: -1,
        pickedAt: START,
        carrier: spare(b),
      };
      b.told.api = forgetful({ ...lied, trips: [...lied.trips, { ...old, status: "refunded" }] });
    },
    why: "giver",
  },
  {
    // The page says "This order cannot be read." An order that cannot be read is not locked for.
    name: "shows an order whose text is no order",
    locked: [0],
    turn: (b, before) => {
      const { key, box } = b.world;
      const order = (before.orderFile as string).replace('"v":1', '"v":2');
      expect(order).not.toBe(before.orderFile as string);
      b.world.kept.saveShipment(b.world.id, { key, box, order });
      b.told.api = forgetful(resealed(b, { ...before, orderFile: order }));
    },
    why: "plan",
  },
  {
    // The number is a field of the server's own, beside the text that is hashed. The text says 204.
    name: "calls the order 999 beside a text for order 204",
    locked: [0, 1],
    turn: everywhere((answer) => ({ ...answer, number: "999" })),
    why: "plan",
  },
  {
    // The locked trips stay as the ledger has them. Trip 4 is new, and its deadlines are times already.
    name: "adds a stop for the last stop's own company, and a trip 4 to it",
    locked: [1, 3],
    async turn(b) {
      b.told.api = forgetful(longer(dated(await b.honest.get(b.world.id), START + 30)));
    },
    why: "sealed",
  },
  {
    // A store from before the number of stops was kept. With a lock of this box on the ledger it is not the first
    // lock, and nothing says how many stops the shipment had.
    name: "adds a stop and a trip 4, in a browser that kept the shipment id without its number of stops",
    locked: [1, 3],
    async turn(b) {
      const held = b.world.kept.shipment(b.world.id) as Held;
      b.world.kept.saveShipment(b.world.id, { ...held, order: held.order ?? "", stops: undefined });
      b.told.api = forgetful(longer(dated(await b.honest.get(b.world.id), START + 30)));
    },
    why: "sealed",
  },
  {
    name: "forgets the locks and raises the try",
    locked: [0, 1, 3],
    turn: (b, before) => {
      b.told.api = forgetful(raised(before));
    },
    why: "ledger",
  },
  {
    name: "forgets the locks and changes the order",
    locked: [0, 1, 3],
    turn: (b, before) => {
      b.told.api = forgetful(resealed(b, otherOrder(before)));
    },
    why: "sealed",
  },
  {
    name: "forgets the locks and changes an end stop",
    locked: [1, 3],
    turn: (b, before) => {
      b.told.api = forgetful(resealed(b, otherEnd(before, b.seats)));
    },
    why: "sealed",
  },
  {
    name: "forgets the locks, while Stellar lists only a part of the shipper's waybills",
    locked: [0, 1, 3],
    turn: (b, before) => {
      b.told.api = forgetful(before);
      b.told.chain.opened = async () => ({ kind: "ok", value: { ids: [], complete: false } });
    },
    why: "partial",
  },
  {
    name: "forgets the locks, an hour on, when no node returns their waybills any more",
    locked: [3],
    turn: (b, before) => {
      b.pass(3600);
      b.told.api = forgetful(before);
      b.told.chain.opened = async () => ({ kind: "ok", value: { ids: [], complete: true } });
      b.told.chain.read = async (ids) => ({ kind: "ok", value: ids.map(() => null) });
    },
    why: "note",
  },
  {
    // Every nonce of the changed shipment is new. Only the loggers of this browser's box say that it locked before.
    name: "forgets the locks and changes an end stop, in a browser that lost its sealed id",
    locked: [1, 3],
    turn: (b, before) => {
      const { key, box } = b.world;
      b.world.kept.saveShipment(b.world.id, { key, box, order: before.orderFile as string });
      b.told.api = forgetful(resealed(b, otherEnd(before, b.seats)));
    },
    why: "sealed",
  },
];
for (const { name, locked, turn, why } of turns)
  for (const n of locked)
    for (const first of n ? PATHS : [null])
      for (const then of PATHS)
        test(`${first ? `after ${n} of 3 locks from the ${first} screen, ` : ""}a server that ${name} gets no signature on the ${then} screen`, async () => {
          const b = await browser();
          const before = await b.honest.get(b.world.id);
          if (first) await b.lockFrom(first, n);
          const kept = structuredClone(b.world.kept.shipment(b.world.id));
          b.pass(30);
          await turn(b, before);
          await b.refused(then, why);
          expect(b.world.chain.dump().rows.size).toBe(n);

          // With the truth back, what is missing is locked, and the contract holds each trip once.
          b.mend();
          if (kept) b.world.kept.saveShipment(b.world.id, kept as never);
          const sent = b.opens();
          expect((await (await b.open(then)).press()).ok).toBe(true);
          expect([b.opens() - sent, b.world.chain.dump().rows.size, b.world.chain.held()]).toEqual([
            3 - n,
            3,
            235n * XLM,
          ]);
        });

for (const first of PATHS)
  for (const then of PATHS)
    test(`a server that forgets three locks from the ${first} screen is told them again from the ${then} screen, and nothing is signed`, async () => {
      const b = await browser();
      const before = await b.honest.get(b.world.id);
      await b.lockFrom(first, 3);
      b.pass(30);
      const empty: Chain["opened"] = async () => ({ kind: "ok", value: { ids: [], complete: true } });
      for (const scan of [undefined, empty]) {
        // The second time the ledger's search finds nothing, and the browser's own notes name the waybills.
        b.told.api = forgetful(before);
        if (scan) b.told.chain.opened = scan;
        const signed = b.told.signed;
        expect((await (await b.open(then)).press()).ok).toBe(true);
        expect([b.opens(), b.told.signed, b.world.chain.held()]).toEqual([3, signed, 235n * XLM]);
        const told = await b.told.api.get(b.world.id);
        expect(told.trips.map((trip) => trip.waybillId).sort()).toEqual(
          [...b.world.chain.dump().rows.keys()].sort(),
        );
      }
    });

// Only the browser that wrote an order locks it. A cleared or second browser holds no order, and what a server shows
// it makes none its own. The server here has forgotten every lock and names a key of its own.
const [NEW_KEY, NEW_BOX] = ["5e".repeat(32), "c1".repeat(32)];
const shows: [string, (plan: Shipment) => Shipment][] = [
  ["calls the shipment sealed", (plan) => plan],
  ["calls the shipment not sealed", (plan) => ({ ...plan, shipmentId: null })],
  [
    "raises each pickup fee by one stroop",
    (plan) => ({
      ...plan,
      trips: plan.trips.map((trip) => ({
        ...trip,
        terms: { ...trip.terms, pickupFee: String(BigInt(trip.terms.pickupFee) + 1n) },
      })),
    }),
  ],
];
/** A forgetful server for this plan that counts what it is asked to seal, write or link. */
function counting(plan: Shipment) {
  const server = forgetful(plan);
  const asked: string[] = [];
  const counted = (name: "seal" | "saveTrip" | "link") =>
    ((...given: never[]) => {
      asked.push(name);
      return (server[name] as (...given: never[]) => Promise<Shipment>)(...given);
    }) as never;
  const api: ShipApi = {
    ...server,
    seal: counted("seal"),
    saveTrip: counted("saveTrip"),
    link: counted("link"),
  };
  return { api, asked };
}
for (const first of PATHS)
  for (const then of PATHS)
    for (const [name, show] of shows) {
      test(`after three locks from the ${first} screen, a cleared browser locks nothing from the ${then} screen when the server gives another key and ${name}`, async () => {
        const b = await browser();
        const before = await b.honest.get(b.world.id);
        await b.lockFrom(first, 3);
        b.pass(30);
        b.clear();
        const again = { ...before, key: NEW_KEY };
        const { api, asked } = counting(
          show({ ...again, shipmentId: wholeId(again, NEW_KEY, again.shipper.address) }),
        );
        b.told.api = api;
        // The first press is not the only one that is stopped.
        for (let press = 0; press < 2; press++) {
          await b.refused(then, "order");
          expect([b.world.chain.dump().rows.size, b.world.chain.held()]).toEqual([3, 235n * XLM]);
        }
        expect([asked, b.world.kept.shipment(b.world.id)]).toEqual([[], undefined]);
      });
      test(`after three locks from the ${first} screen, a second browser that made only an invitation locks nothing from the ${then} screen when the server gives another key and ${name}`, async () => {
        const b = await browser();
        const before = await b.honest.get(b.world.id);
        await b.lockFrom(first, 3);
        b.pass(30);
        b.clear();
        // An invitation's link needs a box, so the plan made one there, beside the key the server named. No order.
        const invited = { key: NEW_KEY, box: NEW_BOX, order: "" };
        b.world.kept.saveShipment(b.world.id, invited);
        const again = { ...before, key: NEW_KEY };
        const { api, asked } = counting(
          show({ ...again, shipmentId: wholeId(again, NEW_KEY, again.shipper.address) }),
        );
        b.told.api = api;
        for (let press = 0; press < 2; press++) {
          await b.refused(then, "order");
          expect([b.world.chain.dump().rows.size, b.world.chain.held()]).toEqual([3, 235n * XLM]);
        }
        expect([asked, b.world.kept.shipment(b.world.id)]).toEqual([[], invited]);
      });
    }
for (const first of PATHS)
  for (const then of PATHS)
    for (const [name, show] of shows.slice(0, 2))
      test(`the browser that locked from the ${first} screen signs nothing from the ${then} screen for the same order under a new shipment id and key, when the server ${name}`, async () => {
        const b = await browser();
        const before = await b.honest.get(b.world.id);
        await b.lockFrom(first, 3);
        b.pass(30);
        const kept = structuredClone(b.world.dump().kept);
        const moved = { ...before, id: "another-id", key: NEW_KEY };
        const { api, asked } = counting(
          show({ ...moved, shipmentId: wholeId(moved, NEW_KEY, moved.shipper.address) }),
        );
        b.told.api = api;
        for (let press = 0; press < 2; press++) {
          await b.refused(then, "order", "another-id");
          expect([b.world.chain.dump().rows.size, b.world.chain.held()]).toEqual([3, 235n * XLM]);
        }
        // Nothing was asked of the server, and nothing was kept under the new id or changed under the old one.
        expect([asked, b.world.dump().kept]).toEqual([[], kept]);
      });
for (const path of PATHS)
  test(`the browser that wrote the order locks from the ${path} screen after a reload, resumes after one lock and locks a replacement`, async () => {
    const b = await browser();
    const { id, key, box } = b.world;
    // What a browser keeps when an order is written in it: the key, the box and the order's own text.
    const order = (await b.honest.get(id)).orderFile as string;
    expect(b.world.kept.shipment(id)).toEqual({ key, box, order });
    // The wallet closes after the first lock. Every press after it is on a page that was loaded again.
    await b.lockFrom(path, 1);
    expect((await (await b.open(path)).press()).ok).toBe(true);
    expect([b.opens(), b.world.chain.dump().rows.size, b.world.chain.held()]).toEqual([
      3,
      3,
      235n * XLM,
    ]);
    const second = (s: Shipment) => s.trips.find((t) => t.live && t.position === 2) as Trip;
    const shown = await b.honest.get(id);
    expect((await giveBack(b.office, id, shown, second(shown)))?.back).toBe(true);
    b.pass(30);
    const gone = await b.honest.get(id);
    const to = { ...second(gone).terms, pickupBy: 600, deliverBy: 1200, carrier: "same" } as const;
    await planAgain(b.office, id, gone, second(gone), to);
    expect((await (await b.open(path)).press()).ok).toBe(true);
    expect([b.opens(), b.world.chain.dump().rows.size, b.world.chain.held()]).toEqual([
      4,
      4,
      235n * XLM,
    ]);
    expect(b.world.kept.shipment(id)).toMatchObject({ key, box, order, stops: 4 });
  });

const refuses = () => {
  throw new StoreFault();
};
const losses: [string, (b: Browser) => void][] = [
  ["will not keep the shipment id", (b) => void Object.assign(b.world.kept, { saveShipment: refuses })],
  [
    "loses the shipment id and does not say so",
    (b) => void Object.assign(b.world.kept, { saveShipment() {} }),
  ],
  [
    "keeps the shipment id and loses its number of stops without saying so",
    (b) => {
      const save = b.world.kept.saveShipment;
      const lossy: typeof save = (id, held) => save(id, { ...held, stops: undefined });
      Object.assign(b.world.kept, { saveShipment: lossy });
    },
  ],
  ["will not keep a note of the lock", (b) => void Object.assign(b.world.kept, { saveRun: refuses })],
  [
    "loses the note of the lock and does not say so",
    (b) => void Object.assign(b.world.kept, { saveRun() {} }),
  ],
];
for (const path of PATHS)
  for (const [name, lose] of losses)
    test(`a browser that ${name} locks nothing from the ${path} screen`, async () => {
      const b = await browser();
      const page = await b.open(path);
      lose(b);
      const { ok, said } = await page.press();
      expect([ok, b.told.signed, b.world.chain.sent, b.world.chain.held()]).toEqual([false, 0, [], 0n]);
      expect(Object.values(b.world.kept.runs()).some((run) => run.signed)).toBe(false);
      expect(said).toBe(
        path === "plan"
          ? "This browser did not keep a note of the lock, so nothing was signed and nothing was sent."
          : NOT_KEPT,
      );
    });

// The trip screen shows names, and a server chooses them. The plan shows every address. The shipment's id covers only
// the two end stops, so a stranger in the middle or as a carrier keeps the id as it is.
/** This address holds the stop, gives the trip after it and receives the trip before it. The names stay. */
function atStop(answer: Shipment, position: number, address: string): Shipment {
  const put = <C extends { address: string } | null>(c: C) => (c ? { ...c, address } : c);
  return {
    ...answer,
    stops: answer.stops.map((stop) =>
      stop.position === position ? { ...stop, company: put(stop.company) } : stop,
    ),
    trips: answer.trips.map((trip) => ({
      ...trip,
      giver: trip.position === position + 1 ? put(trip.giver) : trip.giver,
      receiver: trip.position === position ? put(trip.receiver) : trip.receiver,
    })),
  };
}
const strangers: [string, (answer: Shipment, stranger: string, b: Browser) => Shipment][] = [
  [
    "holds the second stop, under that stop's name",
    (answer, address) => {
      const put = <C extends { address: string } | null>(c: C) => (c ? { ...c, address } : c);
      const plan = withTrip(
        withTrip(answer, 1, (trip) => ({ ...trip, receiver: put(trip.receiver) })),
        2,
        (trip) => ({ ...trip, giver: put(trip.giver) }),
      );
      return {
        ...plan,
        stops: plan.stops.map((stop) =>
          stop.position === 1 ? { ...stop, company: put(stop.company) } : stop,
        ),
      };
    },
  ],
  [
    "carries trip 2, under that carrier's name",
    (answer, address) =>
      withTrip(answer, 2, (trip) => ({
        ...trip,
        carrier: trip.carrier && { ...trip.carrier, address },
      })),
  ],
  // At an end stop only one role of one trip names the stranger. The server gives the shipment id that fits it.
  [
    "holds the first stop and gives trip 1, under that stop's name",
    (answer, address, b) => resealed(b, atStop(answer, 0, address)),
  ],
  [
    "holds the last stop and receives trip 3, under that stop's name",
    (answer, address, b) => resealed(b, atStop(answer, 3, address)),
  ],
];
for (const [name, lie] of strangers)
  test(`the trip screen locks nothing when a company that is not this browser's ${name}`, async () => {
    const b = await browser();
    const stranger = fakeSigner("5a".repeat(32)).address;
    // The server says so from the first load, in every answer, so the screen shows it too.
    b.told.lie = (answer) => lie(answer, stranger, b);
    const page = await b.open("trip");
    const { ok, said } = await page.press();
    expect([ok, b.told.signed, b.world.chain.sent, b.world.chain.held()]).toEqual([false, 0, [], 0n]);
    expect(said).toBe(NO_SEAT_HERE);
    expect(b.world.kept.shipment(b.world.id)?.sealed).toBeUndefined();
    // With this browser's own companies on every trip, the same screen locks.
    b.mend();
    await page.refresh();
    expect((await page.press()).ok).toBe(true);
    expect([b.opens(), b.world.chain.held()]).toEqual([3, 235n * XLM]);
  });

// A page offers to lock the trips it shows as waiting, and names their sum. A trip that the first answer calls
// proven is none of them, whoever carries it.
for (const path of PATHS)
  for (const who of ["a company that is not this browser's", "its own carrier"])
    test(`the ${path} screen signs nothing for a trip 2 that the server first calls proven and then planned, with ${who} on it`, async () => {
      const b = await browser();
      const stranger = fakeSigner("5a".repeat(32)).address;
      const answers = (status: Trip["status"]) => (answer: Shipment) =>
        withTrip(answer, 2, (trip) => ({
          ...trip,
          status,
          carrier:
            who === "its own carrier" || !trip.carrier
              ? trip.carrier
              : { ...trip.carrier, address: stranger },
        }));
      b.told.lie = answers("cold");
      const page = await b.open(path);
      b.told.lie = answers("planned");
      const { ok, said } = await page.press();
      expect([ok, b.told.signed, b.world.chain.sent, b.world.chain.held()]).toEqual([false, 0, [], 0n]);
      expect(said).toBe(
        path === "plan"
          ? (SAID.plan.plan as string)
          : who === "its own carrier"
            ? NOT_THE_PLAN
            : NO_SEAT_HERE,
      );
      expect(b.world.kept.shipment(b.world.id)?.sealed).toBeUndefined();
      // The honest server shows three trips that wait, and the same screen locks them.
      b.mend();
      await page.refresh();
      expect((await page.press()).ok).toBe(true);
      expect([b.opens(), b.world.chain.held()]).toEqual([3, 235n * XLM]);
    });

// An honest server learns of a lock only when it has read the ledger itself. Until then it calls a linked trip waiting,
// while the trip screen already shows that trip as open from its own read. That is no other plan.
const behind = (answer: Shipment): Shipment => ({
  ...answer,
  trips: answer.trips.map((trip) =>
    trip.waybillId
      ? {
          ...trip,
          status: "waiting",
          pickedAt: null,
          deliveredAt: null,
          closedAt: null,
          root: null,
          seenLedger: null,
          seenAt: null,
        }
      : trip,
  ),
});
// Trip 1's pickup time is 600 seconds after its lock. Past it, the locked trip 1 is still no late plan.
for (const path of PATHS)
  for (const how of ["refreshed", "loaded again"])
    for (const waited of [0, 601])
      test(`after one lock from the ${path} screen, a page that is ${how}${waited ? ` ${waited} seconds later` : ""} locks the other two while the server still calls trip 1 waiting`, async () => {
        const b = await browser();
        b.told.lie = behind;
        // The wallet closes after the first lock.
        let sends = 0;
        b.told.chain.send = async (act, by) =>
          ++sends > 1 ? { kind: "failed", why: "wallet" } : b.world.chain.send(act, by);
        const first = await b.open(path);
        expect((await first.press()).ok).toBe(false);
        b.told.chain = {};
        expect([b.opens(), b.world.chain.dump().rows.size, b.world.chain.held()]).toEqual([
          1,
          1,
          80n * XLM,
        ]);
        const [one] = (await b.office.api.get(b.world.id)).trips;
        expect([one?.status, one?.waybillId]).toEqual([
          "waiting",
          [...b.world.chain.dump().rows.keys()][0] as string,
        ]);
        b.pass(waited);
        const page = how === "refreshed" ? first : await b.open(path);
        await page.refresh();
        expect((await page.press()).ok).toBe(true);
        expect([b.opens(), b.world.chain.dump().rows.size, b.world.chain.held()]).toEqual([
          3,
          3,
          235n * XLM,
        ]);
        // Each trip was signed for once.
        const nonces = b.world.chain.sent.map((act) => (act.kind === "open" ? act.terms.nonce : ""));
        expect(new Set(nonces).size).toBe(3);
        // A press after that finds nothing missing, also when the server has caught up.
        for (const lie of [behind, null]) {
          b.told.lie = lie;
          await page.refresh();
          const signed = b.told.signed;
          expect((await page.press()).ok).toBe(true);
          expect([b.opens(), b.told.signed, b.world.chain.held()]).toEqual([3, signed, 235n * XLM]);
        }
      });

// The trip screen shows only a sealed shipment. The plan also locks a new one, and judges every trip before it keeps
// the shipment's id or asks the server to seal.
test("the plan screen keeps no shipment id and asks for no seal when a new plan's trip 2 was proven on the page", async () => {
  const b = await browser();
  const before = await b.honest.get(b.world.id);
  const { api, asked } = counting({ ...before, shipmentId: null });
  b.told.api = api;
  b.told.lie = (answer) => withTrip(answer, 2, (trip) => ({ ...trip, status: "cold" }));
  const page = await b.open("plan");
  b.told.lie = null;
  const { ok, said } = await page.press();
  expect([ok, said]).toEqual([false, SAID.plan.plan as string]);
  expect([asked, b.told.signed, b.world.chain.sent, b.world.chain.held()]).toEqual([[], 0, [], 0n]);
  expect(b.world.kept.shipment(b.world.id)?.sealed).toBeUndefined();
  // The honest server shows three trips that wait, and the same page locks them.
  b.mend();
  await page.refresh();
  expect((await page.press()).ok).toBe(true);
  expect([b.opens(), b.world.chain.held()]).toEqual([3, 235n * XLM]);
});

// A browser holds an order only when it was typed or made there. One that holds the key, or even a shipment id, and no
// order did not write it.
for (const path of PATHS)
  for (const fixed of [false, true])
    for (const lies of [false, true])
      test(`a browser that kept ${fixed ? "a shipment id and " : ""}no order does not lock from the ${path} screen${lies ? ", whatever order the server names" : ""}`, async () => {
        const b = await browser();
        const before = await b.honest.get(b.world.id);
        const { key, box } = b.world;
        const held = {
          key,
          box,
          order: "",
          ...(fixed ? { sealed: before.shipmentId as string, stops: 4 } : {}),
        };
        b.world.kept.saveShipment(b.world.id, held);
        const { api, asked } = counting(lies ? resealed(b, otherOrder(before)) : before);
        b.told.api = api;
        await b.refused(path, "order");
        // The server's text was not taken for this browser's own, and nothing was asked of the server.
        expect([asked, b.world.kept.shipment(b.world.id)]).toEqual([[], held]);
        // The honest server changes nothing about that.
        b.mend();
        await b.refused(path, "order");
        expect(b.world.kept.shipment(b.world.id)).toEqual(held);
      });

/** A send that is signed and gets no answer. It did not land, and what was sent is kept so that it can land later. */
function unanswered() {
  const tried: Act[] = [];
  const send: Chain["send"] = async (act, by) => {
    await by.payer.transaction("");
    tried.push(act);
    return { kind: "silent", why: "timeout", hash: "ab".repeat(32) };
  };
  return { tried, send };
}
for (const first of PATHS)
  for (const then of PATHS)
    test(`a lock sent from the ${first} screen without an answer is known to the ${then} screen`, async () => {
      const b = await browser();
      const before = await b.honest.get(b.world.id);
      const { tried, send } = unanswered();
      b.told.chain.send = send;
      expect((await (await b.open(first)).press()).ok).toBe(false);
      expect([tried.length, b.world.chain.held()]).toEqual([1, 0n]);
      // Both screens keep the lock in one place and one shape.
      const open = tried[0] as Extract<Act, { kind: "open" }>;
      const runs = Object.values(b.world.kept.runs()).filter((run) => run.signed);
      expect(runs).toEqual([
        {
          readings: [],
          salt: expect.stringMatching(/^[0-9a-f]{64}$/),
          refusals: [],
          signed: JSON.parse(
            JSON.stringify(open.terms, (_, v) => (typeof v === "bigint" ? String(v) : v)),
          ),
          called: before.trips[0]?.carrier?.name as string,
        },
      ]);
      // A press on the other screen that fails for sure did not make that note, and does not take it back.
      b.told.chain.send = async () => ({ kind: "failed", why: "wallet" });
      expect((await (await b.open(then)).press()).ok).toBe(false);
      expect(Object.values(b.world.kept.runs()).filter((run) => run.signed)).toEqual(runs);

      // The server forgets the plan's times. New times would be new terms for a lock that may still land.
      b.mend();
      b.pass(30);
      b.told.api = forgetful(before);
      await b.refused(then, "pending");
      // Nor with other times that the server makes up for the same try.
      b.told.api = forgetful(dated(before, START + 31));
      await b.refused(then, "pending");
      // The first send lands after all. With the honest server the other two follow, and trip 1 is locked once.
      b.mend();
      const late = await b.world.chain.send(open, { payer: b.shipper.signer, signers: [] });
      expect([late.kind, b.world.chain.held()]).toEqual(["ok", 80n * XLM]);
      expect((await (await b.open(then)).press()).ok).toBe(true);
      expect([b.world.chain.dump().rows.size, b.world.chain.held()]).toEqual([3, 235n * XLM]);
    });

for (const first of PATHS)
  for (const then of PATHS)
    test(`trip 2 locked from the ${first} screen and replaced after a refund is locked once more from the ${then} screen`, async () => {
      const b = await browser();
      await b.lockFrom(first, 3);
      const { office } = b;
      const second = (s: Shipment) => s.trips.find((t) => t.live && t.position === 2) as Trip;
      const shown = await b.honest.get(b.world.id);
      expect((await giveBack(office, b.world.id, shown, second(shown)))?.back).toBe(true);
      expect(b.world.chain.held()).toBe(120n * XLM);
      const terms = { ...second(shown).terms, pickupBy: 600, deliverBy: 1200 };
      const to = { ...terms, carrier: "same" } as const;

      // The server offers the second try, and the shipper has not pressed Replace in this browser.
      b.pass(30);
      await b.honest.saveTrip(b.world.id, 2, { attempt: 1, terms, newCarrier: false, giver: "stop" });
      await b.refused(then, "ledger");
      // The shipper presses Replace. The new try is locked once, with its own nonce.
      const gone = await b.honest.get(b.world.id);
      await planAgain(office, b.world.id, gone, second(gone), to);
      const page = await b.open(then);
      expect((await page.press()).ok).toBe(true);
      expect([b.opens(), b.world.chain.dump().rows.size, b.world.chain.held()]).toEqual([
        4,
        4,
        235n * XLM,
      ]);
      // A second press, and the other screen, find it locked and send nothing.
      expect((await page.press()).ok).toBe(true);
      expect((await (await b.open(first)).press()).ok).toBe(true);
      expect([b.opens(), b.world.chain.held()]).toEqual([4, 235n * XLM]);
    });

/**
 * Trip 2 is locked and picked up, perhaps delivered, and refunded after its deadline. The shipper presses Replace.
 * Then the server names that try's carrier as the one who hands the box to a new carrier.
 */
async function handedOn(b: Browser, delivered: boolean) {
  await b.lockFrom("plan", 3);
  const { id } = b.world;
  const second = (s: Shipment) => s.trips.find((t) => t.live && t.position === 2) as Trip;
  const shown = await b.honest.get(id);
  const { carrier, giver, receiver } = second(shown);
  const waybill = second(shown).waybillId as string;
  const signer = (company: Trip["carrier"]) =>
    (b.world.seats.find((seat) => seat.signer.address === company?.address) as Seat).signer;
  const send = (kind: "pickup" | "deliver" | "refund", payer: Signer, signers: Signer[] = []) =>
    b.world.chain.send({ kind, id: waybill }, { payer, signers });
  expect((await send("pickup", signer(carrier), [signer(giver)])).kind).toBe("ok");
  b.pass(20);
  if (delivered) expect((await send("deliver", signer(receiver))).kind).toBe("ok");
  // Nobody delivers, or nobody proves. After the deadline the money that is left goes back.
  b.pass(delivered ? 400 : 3600);
  expect((await send("refund", b.world.seats[0]?.signer as Signer)).kind).toBe("ok");
  const row = b.world.chain.dump().rows.get(waybill) as Waybill;
  expect([row.state, row.picked_at > 0, row.delivered_at > 0]).toEqual(["Refunded", true, delivered]);
  const gone = await b.honest.get(id);
  const terms = { ...second(gone).terms, pickupBy: 600, deliverBy: 1200 };
  await planAgain(b.office, id, gone, second(gone), { ...terms, carrier: "same" });
  /** The server plans the new try with this giver, for this browser's ninth company as carrier. */
  const plans = async (from: "stop" | "carrier") => {
    await b.honest.saveTrip(id, 2, { attempt: 1, terms, newCarrier: true, giver: from });
    const ninth = b.world.seats[8] as Seat;
    const [invite] = await b.honest.invite(id, [{ slot: "carrier:2", label: ninth.name }]);
    await b.world.api.as(ninth.signer.address).accept(invite?.token as string);
    return second(await b.honest.get(id));
  };
  expect((await plans("carrier")).giver?.address).toBe(carrier?.address as string);
  const last = () => [...b.world.chain.dump().rows.values()].at(-1)?.terms;
  return { old: carrier?.address as string, stop: giver?.address as string, plans, last };
}
for (const path of PATHS) {
  test(`a carrier that picked trip 2 up and never delivered it hands the box to the next try, locked from the ${path} screen`, async () => {
    const b = await browser();
    const { old, last } = await handedOn(b, false);
    const page = await b.open(path);
    expect((await page.press()).ok).toBe(true);
    expect([b.opens(), b.world.chain.dump().rows.size]).toEqual([4, 4]);
    expect(last()).toMatchObject({ giver: old, carrier: (b.world.seats[8] as Seat).signer.address });
    // A second press finds it locked.
    expect((await page.press()).ok).toBe(true);
    expect(b.opens()).toBe(4);
  });
  test(`a carrier that delivered trip 2 does not hold the box, and the ${path} screen locks no next try with it as giver`, async () => {
    const b = await browser();
    const { stop, plans, last } = await handedOn(b, true);
    await b.refused(path, "giver");
    expect([b.opens(), b.world.chain.dump().rows.size]).toEqual([3, 4 - 1]);
    // The stop before the trip gives the box. That try is locked.
    expect((await plans("stop")).giver?.address).toBe(stop);
    expect((await (await b.open(path)).press()).ok).toBe(true);
    expect([b.opens(), b.world.chain.dump().rows.size]).toEqual([4, 4]);
    expect(last()).toMatchObject({ giver: stop });
  });
}

test("a press on Replace saves nothing and notes nothing for a shipment that is not the one this browser sealed", async () => {
  const b = await browser();
  await b.lockFrom("plan", 3);
  const second = (s: Shipment) => s.trips.find((t) => t.live && t.position === 2) as Trip;
  const shown = await b.honest.get(b.world.id);
  expect((await giveBack(b.office, b.world.id, shown, second(shown)))?.back).toBe(true);
  // The server now names another company at the last stop, with the shipment id that fits it.
  const gone = resealed(b, otherEnd(await b.honest.get(b.world.id), b.seats));
  let saved = 0;
  b.told.api = {
    ...b.honest,
    saveTrip: async (...given) => {
      saved++;
      return b.honest.saveTrip(...given);
    },
  };
  const to = { ...second(gone).terms, pickupBy: 600, deliverBy: 1200, carrier: "same" } as const;
  const pressed = planAgain(b.office, b.world.id, gone, second(gone), to);
  expect(await pressed.catch((fault: Error) => fault.message)).toBe(NOT_THE_SEALED);
  expect(saved).toBe(0);
  expect(Object.values(b.world.kept.runs()).some((run) => run.next)).toBe(false);
  // For the shipment as it was sealed, the same press is noted and saved.
  const honest = await b.honest.get(b.world.id);
  await planAgain(b.office, b.world.id, honest, second(honest), to);
  expect(saved).toBe(1);
  expect(Object.values(b.world.kept.runs()).filter((run) => run.next).length).toBe(1);
});

for (const path of PATHS)
  test(`a browser that kept a shipment id without its number of stops, and has locked nothing, locks once from the ${path} screen`, async () => {
    const b = await browser();
    const before = await b.honest.get(b.world.id);
    const { key, box } = b.world;
    const sealed = before.shipmentId as string;
    b.world.kept.saveShipment(b.world.id, { key, box, order: before.orderFile as string, sealed });
    expect((await (await b.open(path)).press()).ok).toBe(true);
    expect(b.world.kept.shipment(b.world.id)).toMatchObject({ sealed, stops: 4 });
    expect([b.opens(), b.world.chain.held()]).toEqual([3, 235n * XLM]);
  });

test("a tab on the plan and a tab on the trip screen lock once between them", async () => {
  const taken = new Set<string>();
  const before = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  // The browser's own locks, shared by every tab: a name that is taken is not waited for.
  const locks = {
    async request(name: string, _: unknown, work: (lock: object | null) => unknown) {
      if (taken.has(name)) return work(null);
      taken.add(name);
      try {
        return await work({});
      } finally {
        taken.delete(name);
      }
    },
  };
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { locks } });
  try {
    for (const first of PATHS) {
      const b = await browser();
      const then = first === "plan" ? "trip" : "plan";
      let land = () => {};
      const held = new Promise<void>((done) => {
        land = done;
      });
      b.told.chain.send = async (act, by) => {
        await held;
        return b.world.chain.send(act, by);
      };
      const [slow, other] = [await b.open(first, { alone }), await b.open(then, { alone })];
      const early = slow.press();
      for (let n = 0; n < 50 && !taken.size; n++) await new Promise((done) => setTimeout(done, 0));
      const signed = b.told.signed;
      // The other tab sends nothing while the first one is locking.
      expect((await other.press()).ok).toBe(false);
      expect([b.told.signed, b.world.chain.sent]).toEqual([signed, []]);
      land();
      expect((await early).ok).toBe(true);
      expect([b.opens(), b.world.chain.held()]).toEqual([3, 235n * XLM]);
    }
  } finally {
    if (before) Object.defineProperty(globalThis, "navigator", before);
    else Reflect.deleteProperty(globalThis, "navigator");
  }
});

// A row that is no longer a trip's live one is not on the page's plan, and no check of the plan reads it. The server may
// put any carrier and any fee on it.
/** Trip 1 once more, as a dead row that waits, for a stranger at 900 XLM. Its deadlines are times already. */
function deadRow(answer: Shipment, position: number, waybillId: string | null = null): Shipment {
  const live = answer.trips.find((trip) => trip.live && trip.position === position) as Trip;
  const row: Trip = {
    ...live,
    live: false,
    status: "planned",
    waybillId,
    carrier: { address: fakeSigner("5a".repeat(32)).address, name: live.carrier?.name ?? "" },
    terms: { ...live.terms, pickupBy: START + 600, deliverBy: START + 1200, deliveryFee: "9000000000" },
  };
  return { ...answer, trips: [...answer.trips, row] };
}
for (const path of PATHS) {
  test(`the ${path} screen signs only for the live trips when the server lists a dead row that waits, for a stranger at 900 XLM`, async () => {
    const b = await browser();
    const page = await b.open(path);
    // The server takes every waybill it is told, for the live row first and then for the dead one.
    const server = forgetful(await b.honest.get(b.world.id));
    let extra: string | null = null;
    b.told.api = {
      ...server,
      async link(id, position, attempt, waybill) {
        const plan = await server.get(id);
        const held = plan.trips.find((trip) => trip.live && trip.position === position)?.waybillId;
        if (!held || held === waybill) return server.link(id, position, attempt, waybill);
        extra = waybill;
        return plan;
      },
    };
    b.told.lie = (answer) => deadRow(answer, 1, extra);
    expect((await page.press()).ok).toBe(true);
    const own = (await b.honest.get(b.world.id)).trips.map((trip) => trip.carrier?.address);
    expect(
      b.world.chain.sent.map((act) => (act.kind === "open" ? act.terms.carrier : act.kind)),
    ).toEqual(own as string[]);
    expect([extra, b.world.chain.held()]).toEqual([null, 235n * XLM]);
  });
  test(`the ${path} screen signs nothing for a trip 2 that only a dead row on the page showed as waiting`, async () => {
    const b = await browser();
    const shows = (status: Trip["status"]) => (answer: Shipment) =>
      deadRow(
        withTrip(answer, 2, (trip) => ({ ...trip, status })),
        2,
      );
    b.told.lie = shows("cold");
    const page = await b.open(path);
    b.told.lie = shows("planned");
    const { ok, said } = await page.press();
    expect([ok, said]).toEqual([false, SAID[path].plan as string]);
    expect([b.told.signed, b.world.chain.sent, b.world.chain.held()]).toEqual([0, [], 0n]);
  });
}

test("the trip screen locks no shipment that the server shows as not sealed", async () => {
  const b = await browser();
  const { api, asked } = counting({ ...(await b.honest.get(b.world.id)), shipmentId: null });
  b.told.api = api;
  const page = await b.open("trip");
  expect((await page.press()).ok).toBe(false);
  expect([asked, b.told.signed, b.world.chain.sent, b.world.chain.held()]).toEqual([[], 0, [], 0n]);
  expect(b.world.kept.shipment(b.world.id)?.sealed).toBeUndefined();
  b.mend();
  await page.refresh();
  expect((await page.press()).ok).toBe(true);
  expect([b.opens(), b.world.chain.held()]).toEqual([3, 235n * XLM]);
});

test("the trip screen locks nothing when the server did not answer the read of that press", async () => {
  const b = await browser();
  const page = await b.open("trip");
  const { api, asked } = counting(await b.honest.get(b.world.id));
  // One read fails, and the server answers everything after it.
  let reads = 0;
  b.told.api = {
    ...api,
    get: (id) => (++reads === 1 ? Promise.reject(Error("down")) : api.get(id)),
  };
  expect((await page.press()).ok).toBe(false);
  expect([asked, b.told.signed, b.world.chain.sent, b.world.chain.held()]).toEqual([[], 0, [], 0n]);
  b.mend();
  await page.refresh();
  expect((await page.press()).ok).toBe(true);
  expect([b.opens(), b.world.chain.held()]).toEqual([3, 235n * XLM]);
});

for (const path of PATHS) {
  test(`a plan with a deadline that is no whole second gets no signature on the ${path} screen, and is not called locked`, async () => {
    const b = await browser();
    // The page shows it too, so the answer is the plan on the page.
    b.told.lie = (answer) =>
      withTrip(dated(answer, START), 2, (trip) => ({
        ...trip,
        terms: { ...trip.terms, pickupBy: trip.terms.pickupBy + 0.5 },
      }));
    await b.refused(path, "plan");
    expect(b.world.kept.shipment(b.world.id)?.sealed).toBeUndefined();
  });
  test(`the ${path} screen signs nothing when the server moves the deadlines that this press wrote`, async () => {
    const b = await browser();
    const page = await b.open(path);
    // Twenty seconds are inside the minute that another tab's own deadlines may be old.
    b.told.lie = (answer) => ({
      ...answer,
      trips: answer.trips.map((trip) => {
        const { pickupBy, deliverBy } = trip.terms;
        return isOffset(pickupBy)
          ? trip
          : { ...trip, terms: { ...trip.terms, pickupBy: pickupBy - 20, deliverBy: deliverBy - 20 } };
      }),
    });
    const { ok, said } = await page.press();
    expect([ok, said]).toEqual([false, SAID[path].plan as string]);
    expect([b.told.signed, b.world.chain.sent, b.world.chain.held()]).toEqual([0, [], 0n]);
    b.mend();
    await page.refresh();
    expect((await page.press()).ok).toBe(true);
    expect([b.opens(), b.world.chain.held()]).toEqual([3, 235n * XLM]);
  });
  test(`a lock from the ${path} screen that fails for sure twice leaves no note of a signed lock`, async () => {
    const b = await browser();
    b.told.chain.send = async () => ({ kind: "failed", why: "wallet" });
    for (let press = 0; press < 2; press++) {
      expect((await (await b.open(path)).press()).ok).toBe(false);
      // The first press leaves the waybill's run behind, without signed terms. That run is no earlier send.
      const runs = Object.values(b.world.kept.runs());
      expect([runs.length, runs.filter((run) => run.signed).length]).toEqual([1, 0]);
    }
  });
}

// One answer on the way to the lock is another plan. The table above holds this for a sealed shipment.
const longerDue = (part: "pickupBy" | "deliverBy") => (answer: Shipment) =>
  withTrip(answer, 1, (trip) => ({
    ...trip,
    terms: { ...trip.terms, [part]: trip.terms[part] + 60 },
  }));
const due: [string, (answer: Shipment) => Shipment][] = [
  ["a longer time to deliver", longerDue("deliverBy")],
  ["a longer time to pick up", longerDue("pickupBy")],
];
/** A second shipment, written in this browser, with every place taken and nothing sealed. */
async function another(b: Browser) {
  const orderFile = DRAFT.orderFile.replace("204", "205");
  const { id, key } = await b.honest.create({ ...DRAFT, orderFile }, "two");
  b.world.kept.saveShipment(id, { key: key ?? b.world.key, box: b.world.box, order: orderFile });
  const seat = (name: string) => b.world.seats[SEATS.findIndex((s) => s.key === name)] as Seat;
  const places = [
    ...STOPS.map((s) => [`stop:${s.position}`, seat(s.company)] as const),
    ...TRIPS.map((t) => [`carrier:${t.position}`, seat(t.carrier)] as const),
  ];
  for (const [slot, who] of places) {
    const [invite] = await b.honest.invite(id, [{ slot, label: who.name }]);
    await b.world.api.as(who.signer.address).accept(invite?.token as string);
  }
  return id;
}
const wanted = ["another carrier address", "a higher fee", "a swapped stop", "a changed order"];
for (const [name, lie] of [...lies.filter(([name]) => wanted.includes(name)), ...due])
  for (const on of ["get", "seal", "saveTrip", "link"])
    test(`the plan screen signs nothing for a new order when the server answers ${on} with ${name}`, async () => {
      const b = await browser();
      const id = await another(b);
      expect((await b.honest.get(id)).shipmentId).toBeNull();
      const page = await b.open("plan", {}, id);
      b.told.lie = (answer) => lie(answer, b);
      b.told.on = [on];
      const { ok, said } = await page.press();
      expect([ok, said]).toEqual([false, SAID.plan.plan as string]);
      expect([b.told.signed, b.world.chain.sent, b.world.chain.held()]).toEqual([0, [], 0n]);
    });
for (const path of PATHS)
  for (const [name, lie] of due)
    for (const on of ["get", "saveTrip", "link"])
      test(`the ${path} screen signs nothing for a sealed shipment when the server answers ${on} with ${name}`, async () => {
        const b = await browser();
        const page = await b.open(path);
        b.told.lie = lie;
        b.told.on = [on];
        const { ok, said } = await page.press();
        expect([ok, said]).toEqual([false, SAID[path].plan as string]);
        expect([b.told.signed, b.world.chain.sent, b.world.chain.held()]).toEqual([0, [], 0n]);
      });

for (const path of PATHS) {
  test(`a lock from the ${path} screen whose answer was lost and that landed is read, not sent again`, async () => {
    const b = await browser();
    let sends = 0;
    b.told.chain.send = (act, by) => {
      if (++sends === 2) silence(1, { lands: true });
      return b.world.chain.send(act, by);
    };
    expect((await (await b.open(path)).press()).ok).toBe(true);
    expect([sends, b.opens(), b.world.chain.dump().rows.size, b.world.chain.held()]).toEqual([
      3,
      3,
      3,
      235n * XLM,
    ]);
    const signed = Object.values(b.world.kept.runs()).filter((run) => run.signed);
    expect(signed.map((run) => run.landed)).toEqual([true, true, true]);
  });
  test(`with every trip locked, the ${path} screen says that half a search is not the whole answer, and signs nothing`, async () => {
    const b = await browser();
    await b.lockFrom("plan", 3);
    // The server is honest. Only Stellar's search stops halfway.
    b.told.chain.opened = async () => ({ kind: "ok", value: { ids: [], complete: false } });
    expect(SAID[path].partial).toContain("Stellar did not give the whole answer.");
    await b.refused(path, "partial");
    expect([b.opens(), b.world.chain.held()]).toEqual([3, 235n * XLM]);
  });
  test(`the ${path} screen locks a replacement under the nonce of try 1`, async () => {
    const b = await browser();
    await b.lockFrom(path, 3);
    const { id, key } = b.world;
    const second = (s: Shipment) => s.trips.find((t) => t.live && t.position === 2) as Trip;
    const shown = await b.honest.get(id);
    expect((await giveBack(b.office, id, shown, second(shown)))?.back).toBe(true);
    b.pass(30);
    const gone = await b.honest.get(id);
    const to = { ...second(gone).terms, pickupBy: 600, deliverBy: 1200, carrier: "same" } as const;
    await planAgain(b.office, id, gone, second(gone), to);
    expect((await (await b.open(path)).press()).ok).toBe(true);
    const open = b.world.chain.sent.findLast((act) => act.kind === "open");
    expect(open?.kind === "open" && open.terms.nonce).toBe(
      tripNonce(key, shown.shipmentId as string, 2, 1),
    );
    expect([b.opens(), b.world.chain.held()]).toEqual([4, 235n * XLM]);
  });
  test(`a server that forgets the locks and raises the try gets no signature on the ${path} screen when only the notes know the locks`, async () => {
    const b = await browser();
    const before = await b.honest.get(b.world.id);
    await b.lockFrom("plan", 3);
    b.pass(30);
    b.told.api = forgetful(raised(before));
    // The ledger's search is whole and finds nothing. The browser's own notes name the waybills.
    b.told.chain.opened = async () => ({ kind: "ok", value: { ids: [], complete: true } });
    await b.refused(path, "ledger");
    expect([b.opens(), b.world.chain.held()]).toEqual([3, 235n * XLM]);
  });
}
for (const first of PATHS)
  for (const then of PATHS)
    test(`terms sent from the ${first} screen without an answer go out again from the ${then} screen as they were`, async () => {
      const b = await browser();
      const { tried, send } = unanswered();
      b.told.chain.send = send;
      expect((await (await b.open(first)).press()).ok).toBe(false);
      b.mend();
      b.pass(30);
      expect((await (await b.open(then)).press()).ok).toBe(true);
      expect([tried.length, b.world.chain.sent[0]]).toEqual([1, tried[0] as Act]);
      expect([b.opens(), b.world.chain.dump().rows.size, b.world.chain.held()]).toEqual([
        3,
        3,
        235n * XLM,
      ]);
    });
