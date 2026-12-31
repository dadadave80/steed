import { expect, test } from "bun:test";
import type { Shipment, Trip } from "@steed/sdk/shipment-wire";
import type { Waybill } from "@steed/sdk/waybill-types";
import { type Book, notesOf, type Sealed, wholeId } from "./agreed";
import { fakeWorld, silence } from "./fake";
import { type Lock, lockTrips as lockAt } from "./lock";
import {
  Astray,
  giveBack as giveBackAt,
  keep,
  lockedWords,
  type Office,
  planAgain as planAgainAt,
  sorryWords,
  storeNotes,
  storeSealed,
} from "./office";
import { DRAFT, SEATS, START, STOPS, TRIPS } from "./sample";
import { change, StoreFault, stored } from "./store";
import type { Seat, ShipApi } from "./types";

// A press on the page of the shipment that was asked for. A test of another id names the one that was asked for.
type Desk = Parameters<typeof lockAt>[0];
const lockTrips = (office: Desk, shown: Shipment, route = shown.id) => lockAt(office, route, shown);
const giveBack = (office: Parameters<typeof giveBackAt>[0], shown: Shipment, trip: Trip) =>
  giveBackAt(office, shown.id, shown, trip);
type Route = "get" | "seal" | "saveTrip" | "link";
/** What a browser keeps about its waybills, in memory. */
function notes() {
  const runs: ReturnType<Book["runs"]> = {};
  return notesOf({
    runs: () => runs,
    saveRun(id, run) {
      runs[id] = run;
    },
  });
}
/** What the browser's own store keeps for a shipment. */
const storeHeld = (id: string) => stored().shipments[id];
/** The shipment ids a browser fixed at its first locks, in memory. */
function fixed(): Sealed {
  const ids = new Map<string, [string, number]>();
  return {
    of: (id) => ids.get(id)?.[0],
    stops: (id) => ids.get(id)?.[1],
    keep: (id, to, stops) => void ids.set(id, [to, stops]),
  };
}
async function ground() {
  let now = START;
  const w = await fakeWorld(() => now);
  const shipper = w.seats[0] as Seat;
  let signed = 0;
  const count =
    <A extends unknown[], R>(sign: (...given: A) => R) =>
    (...given: A) => {
      signed++;
      return sign(...given);
    };
  const { address, message, authorize, transaction } = shipper.signer;
  const signer = {
    address,
    message: count(message),
    authorize: count(authorize),
    transaction: count(transaction),
  };
  const api = w.api.as(address);
  // What this browser kept when each order was written in it: one key and box, and each order's own text.
  const orders = new Map([[w.id, DRAFT.orderFile]]);
  const office = {
    me: { ...shipper, signer },
    api,
    chain: w.chain,
    held: (id: string) => {
      const order = orders.get(id);
      return order === undefined ? undefined : { key: w.key, box: w.box, order };
    },
    signed: notes(),
    sealed: fixed(),
  } satisfies Partial<Office>;
  /** The Steed server, with one route's answers changed. */
  const lying = (route: Route, lie: (s: Shipment) => void): ShipApi => ({
    ...api,
    [route]: async (...given: never[]) => {
      const answer = structuredClone(
        await (api[route] as (...g: never[]) => Promise<Shipment>)(...given),
      );
      lie(answer);
      return answer;
    },
  });
  /** A second shipment, written in this browser, with every place taken and nothing sealed. */
  async function another() {
    const orderFile = DRAFT.orderFile.replace("204", "205");
    const { id } = await api.create({ ...DRAFT, orderFile }, "two");
    orders.set(id, orderFile);
    const seat = (key: string) => w.seats[SEATS.findIndex((s) => s.key === key)] as Seat;
    const places = [
      ...STOPS.map((s) => [`stop:${s.position}`, seat(s.company)] as const),
      ...TRIPS.map((t) => [`carrier:${t.position}`, seat(t.carrier)] as const),
    ];
    for (const [slot, who] of places) {
      const [invite] = await api.invite(id, [{ slot, label: who.name }]);
      await w.api.as(who.signer.address).accept(invite?.token as string);
    }
    return id;
  }
  /** A server that holds only this plan, has forgotten every lock, and agrees to whatever it is asked. */
  const forgetful = (plan: Shipment): ShipApi => {
    const held = structuredClone(plan);
    const trip = (position: number) => held.trips.find((t) => t.live && t.position === position) as Trip;
    const answer = async () => structuredClone(held);
    return {
      ...api,
      get: answer,
      seal: answer,
      saveTrip(_, position, { attempt, terms }) {
        Object.assign(trip(position), { attempt, terms });
        return answer();
      },
      link(_, position, __, waybill) {
        trip(position).waybillId = waybill;
        return answer();
      },
    };
  };
  /** A search of the ledger that finds only these waybills. */
  const finds = (ids: string[], complete = true) => ({
    ...w.chain,
    opened: async () => ({ kind: "ok", value: { ids, complete } }) as const,
  });
  return {
    w,
    api,
    office,
    lying,
    forgetful,
    finds,
    another,
    signed: () => signed,
    wait: (secs: number) => (now += secs),
  };
}
const first = (s: Shipment) => s.trips[0] as Trip;
const wrong = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const lies: [string, (s: Shipment) => void][] = [
  [
    "another carrier",
    (s) => {
      first(s).carrier = { address: wrong, name: "Brine Line Marine" };
    },
  ],
  [
    "a higher fee",
    (s) => {
      first(s).terms.deliveryFee = "900000000";
    },
  ],
  [
    "a longer time limit",
    (s) => {
      first(s).terms.deliverBy += 60;
    },
  ],
  [
    "a swapped stop",
    (s) => {
      const [a, b] = [s.stops[1], s.stops[2]];
      if (a && b) [a.company, b.company] = [b.company, a.company];
    },
  ],
  [
    "a changed order",
    (s) => {
      s.orderFile = s.orderFile?.replace("400", "401");
    },
  ],
];

test("a lock signs nothing when the server names another shipment or another waybill", async () => {
  for (const [route, lie] of [
    [
      "seal",
      (s: Shipment) => {
        s.shipmentId = "ab".repeat(32);
      },
    ],
    [
      "link",
      (s: Shipment) => {
        first(s).waybillId = "ab".repeat(32);
      },
    ],
  ] as const) {
    const { w, api, office, lying, another, signed } = await ground();
    const shown = await api.get(await another());
    const lock = await lockTrips({ ...office, api: lying(route, lie) }, shown);
    expect(lock?.answer.kind).toBe("unmatched");
    expect(signed()).toBe(0);
    expect(w.chain.sent).toEqual([]);
  }
});

/** A server that gives every carrier another name. The addresses are right. */
const renamed = (s: Shipment) => {
  for (const { carrier } of s.trips) if (carrier) carrier.name = "Marlow Haulage";
};
test("a lock notes each carrier's name as the shipper read it, and nothing that comes later changes it", async () => {
  const { w, api, office, lying } = await ground();
  const shown = await api.get(w.id);
  const [first] = shown.trips.map((trip) => trip.carrier?.name as string);
  const called = async () =>
    (await api.get(shown.id)).trips.map((trip) => office.signed.called(trip.waybillId as string));
  const chain = { ...office.chain, send: async () => ({ kind: "silent", why: "down" }) as const };
  // The first press gets no answer, so its note stays, and the second sends the same terms again.
  expect((await lockTrips({ ...office, chain, api: lying("get", renamed) }, shown))?.answer.kind).toBe(
    "silent",
  );
  expect(await called()).toEqual([first, undefined, undefined]);
  const again = await api.get(shown.id);
  renamed(again);
  expect((await lockTrips(office, again))?.locked).toEqual([1, 2, 3]);
  expect(await called()).toEqual([first, "Marlow Haulage", "Marlow Haulage"]);
});

test("a lock that is approved trip by trip notes the name that the approval showed", async () => {
  const { w, api, office, lying } = await ground();
  const shown = await api.get(w.id);
  const asked: (string | null | undefined)[] = [];
  await lockAt(
    { ...office, api: lying("get", renamed) },
    shown.id,
    shown,
    async ({ trip }) => {
      asked.push(trip.carrier?.name);
      return asked.length === 1;
    },
    async () => {},
  );
  expect(asked[0]).toBeString();
  const [trip] = (await api.get(shown.id)).trips;
  expect(office.signed.called(trip?.waybillId as string)).toBe(asked[0] as string);
});

test("one press seals a new order, registers its waybills and opens all three", async () => {
  const { w, api, office, another } = await ground();
  const id = await another();
  const shown = await api.get(id);
  expect(shown.shipmentId).toBeNull();
  expect(await lockTrips(office, shown)).toEqual({
    answer: { kind: "ok", value: null },
    locked: [1, 2, 3],
    already: [],
  });
  const after = await api.get(id);
  expect(after.shipmentId).toMatch(/^[0-9a-f]{64}$/);
  expect(after.trips.map((t) => t.status)).toEqual(["open", "open", "open"]);
  expect(first(after).terms).toMatchObject({ pickupBy: START + 600, deliverBy: START + 1200 });
  expect(w.chain.held()).toBe(2_350_000_000n);
  // The id every nonce came from is fixed in this browser from now on.
  expect(office.sealed.of(id)).toBe(after.shipmentId as string);
});

test("the plan fixes a new order's shipment id in this browser before the server is asked to seal it", async () => {
  const { w, api, office, another, signed, finds } = await ground();
  const id = await another();
  const shown = await api.get(id);
  // Stellar gives half an answer about the shipper's waybills. Nothing is kept and the server is not asked.
  const at: (string | number | undefined)[][] = [];
  const lost: ShipApi = {
    ...api,
    seal: async (...given) => {
      at.push([given[2], office.sealed.of(id), office.sealed.stops(id)]);
      await api.seal(...given);
      // The server sealed, and its answer never came.
      throw Error("lost");
    },
  };
  expect(await lockTrips({ ...office, api: lost, chain: finds([], false) }, shown)).toMatchObject({
    answer: { kind: "partial" },
  });
  expect([at, office.sealed.of(id)]).toEqual([[], undefined]);
  // With the ledger read, the id and the number of stops are kept first. Then the server is asked.
  expect(await lockTrips({ ...office, api: lost }, shown)?.catch(() => "lost")).toBe("lost");
  const fixed = (await api.get(id)).shipmentId as string;
  expect(fixed).toMatch(/^[0-9a-f]{64}$/);
  expect(at).toEqual([[fixed, fixed, 4]]);
  expect([office.sealed.of(id), office.sealed.stops(id), signed(), w.chain.sent]).toEqual([
    fixed,
    4,
    0,
    [],
  ]);
  // The next press finds the shipment sealed under the id this browser kept, and locks it.
  expect((await lockTrips({ ...office, api: lost }, await api.get(id)))?.locked).toEqual([1, 2, 3]);
  expect(at.length).toBe(1);
});

test("a browser whose box has locked before keeps no new shipment id and asks for no seal", async () => {
  const { w, api, office, forgetful, signed } = await ground();
  const before = await api.get(w.id);
  expect((await lockTrips(office, before))?.locked).toEqual([1, 2, 3]);
  // The browser loses the id it fixed. The server forgets the locks and shows the order as new, with another company
  // at the last stop, so every nonce would be new.
  const lost = { ...office, sealed: fixed() };
  let asked = 0;
  const ninth = { address: (w.seats[8] as Seat).signer.address, name: (w.seats[8] as Seat).name };
  const plan: Shipment = {
    ...before,
    shipmentId: null,
    stops: before.stops.map((stop) => (stop.position === 3 ? { ...stop, company: ninth } : stop)),
    trips: before.trips.map((trip) => (trip.position === 3 ? { ...trip, receiver: ninth } : trip)),
  };
  expect(wholeId(plan, w.key, plan.shipper.address)).not.toBe(before.shipmentId as string);
  const server: ShipApi = {
    ...forgetful(plan),
    seal: async () => {
      asked++;
      return { ...plan, shipmentId: wholeId(plan, w.key, plan.shipper.address) };
    },
  };
  const count = signed();
  expect(await lockTrips({ ...lost, api: server }, await server.get(w.id))).toEqual({
    answer: { kind: "unmatched", with: "sealed" },
    locked: [],
    already: [],
  });
  expect([asked, lost.sealed.of(w.id), signed() - count, w.chain.held()]).toEqual([
    0,
    undefined,
    0,
    2_350_000_000n,
  ]);
});

test("a new order is sealed only with the text this browser kept", async () => {
  const { w, api, office, another, signed } = await ground();
  const id = await another();
  const typed = DRAFT.orderFile.replace("204", "205");
  // The server shows the order with one figure changed, in its text and in its goods, on the page and in every
  // answer after it.
  let sealed = 0;
  const other = (s: Shipment) => ({
    ...s,
    orderFile: s.orderFile?.replace("400", "401"),
    goods: s.goods.map((g) => ({ ...g, quantity: 401 })),
  });
  const rewrites: ShipApi = {
    ...api,
    get: async (at) => other(await api.get(at)),
    seal: async (...given) => {
      sealed++;
      return other(await api.seal(...given));
    },
  };
  const shown = await rewrites.get(id);
  expect(shown.orderFile).not.toBe(typed);
  const at = office;
  expect(at.held(id)?.order).toBe(typed);
  const lock = (await lockTrips({ ...at, api: rewrites }, shown)) as Lock;
  expect(lock).toEqual({ answer: { kind: "unmatched", with: "sealed" }, locked: [], already: [] });
  expect([sealed, signed(), w.chain.sent]).toEqual([0, 0, []]);
  expect((await api.get(id)).shipmentId).toBeNull();
  // The honest server shows the text as it was typed. It is sealed and locked.
  expect((await lockTrips(at, await api.get(id)))?.locked).toEqual([1, 2, 3]);
});

test("two presses on the lock send three opens", async () => {
  const { w, api, office } = await ground();
  const shown = await api.get(w.id);
  const [one, two] = [lockTrips(office, shown), lockTrips(office, shown)];
  expect(two).toBeNull();
  expect((await one)?.locked).toEqual([1, 2, 3]);
  expect(w.chain.sent).toHaveLength(3);
});

test("a lock whose answer was lost is read, not sent again, and its note says that it landed", async () => {
  const { w, api, office } = await ground();
  const { send } = w.chain;
  let n = 0;
  w.chain.send = (act, by) => {
    if (++n === 2) silence(1, { lands: true });
    return send(act, by);
  };
  const lock = await lockTrips(office, await api.get(w.id));
  expect(lock?.locked).toEqual([1, 2, 3]);
  expect(w.chain.sent).toHaveLength(3);
  // The second lock was found by the read after its lost answer. Its note is marked like the other two.
  expect(office.signed.all().filter((note) => note.terms && note.landed)).toHaveLength(3);
});

test("a return signs only for the trip on the page", async () => {
  const { w, api, office, signed } = await ground();
  await lockTrips(office, await api.get(w.id));
  const shown = await api.get(w.id);
  const [before, sent] = [signed(), w.chain.sent.length];
  const refused = async (lie: (s: Shipment) => void, at: Partial<typeof office> = {}) => {
    const page = structuredClone(shown);
    lie(page);
    const said = await giveBack({ ...office, ...at }, page, first(page));
    expect(said).toEqual({
      words:
        "The server's answer does not match the ledger. Nothing was signed and nothing was sent. Load the page again.",
      back: false,
      over: false,
    });
    expect(signed()).toBe(before);
    expect(w.chain.sent).toHaveLength(sent);
  };
  // Trip 3's waybill under trip 1's name, as it is and with trip 3's own companies and prices.
  await refused((s) => {
    first(s).waybillId = s.trips[2]?.waybillId ?? null;
  });
  await refused((s) => {
    s.trips[0] = { ...(s.trips[2] as Trip), position: 1 };
  });
  for (const [name, lie] of lies) if (name !== "a swapped stop") await refused(lie);
  await refused((s) => {
    first(s).receiver = s.trips[1]?.receiver ?? null;
  });
  await refused((s) => {
    first(s).terms.bonus = "1";
  });
  await refused((s) => {
    s.shipper = { address: wrong, name: null };
  });
  // Another key or logger in this browser, and another company at the desk.
  const order = DRAFT.orderFile;
  await refused(() => {}, { held: () => ({ key: "11".repeat(32), box: w.box, order }) });
  await refused(() => {}, { held: () => ({ key: w.key, box: "11".repeat(32), order }) });
  await refused(() => {}, { me: { ...office.me, signer: { ...office.me.signer, address: wrong } } });
  // A node whose waybill does not hash to its own id.
  const read = async (ids: readonly string[]) => {
    const answer = await w.chain.read(ids);
    if (answer.kind !== "ok") return answer;
    const [found] = answer.value as [Waybill];
    return { ...answer, value: [{ ...found, terms: { ...found.terms, nonce: "11".repeat(32) } }] };
  };
  await refused(() => {}, { chain: { ...w.chain, read }, held: () => undefined });

  // The truth goes through, with and without the secrets.
  expect((await giveBack(office, shown, first(shown)))?.back).toBe(true);
  const two = shown.trips[1] as Trip;
  expect((await giveBack({ ...office, held: () => undefined }, shown, two))?.back).toBe(true);
});

test("a return signs only for a shipment that this browser sealed or locked, and an honest one still goes", async () => {
  const { w, api, office, signed } = await ground();
  await lockTrips(office, await api.get(w.id));
  const shown = await api.get(w.id);
  const sealed = shown.shipmentId as string;
  const whole = { key: w.key, box: w.box, order: DRAFT.orderFile };
  const bare = { ...whole, order: "" };
  const sent = w.chain.sent.length;
  const stops = async (at: Partial<typeof office>) => {
    const before = signed();
    expect(await giveBack({ ...office, ...at }, shown, first(shown))).toEqual({
      words: NOT_THE_LEDGER,
      back: false,
      over: false,
    });
    expect(signed()).toBe(before);
    expect(w.chain.sent).toHaveLength(sent);
  };
  // An old record with no sealed id, and no lock of this waybill signed here.
  await stops({ held: () => whole, signed: notes() });
  // A record without its order still names the shipment that was sealed here.
  await stops({ held: () => ({ ...bare, sealed: "11".repeat(32) }) });

  const goes = async (at: Partial<typeof office>, trip: Trip) =>
    expect((await giveBack({ ...office, ...at }, shown, trip))?.back).toBe(true);
  // The same old record, where the lock was signed here.
  await goes({ held: () => whole }, first(shown));
  await goes({ held: () => ({ ...bare, sealed }), signed: notes() }, second(shown));
  // Another company or a new device keeps no record at all.
  await goes({ held: () => undefined, signed: notes() }, shown.trips[2] as Trip);
});

const NOT_THE_LEDGER =
  "The server's answer does not match the ledger. Nothing was signed and nothing was sent. Load the page again.";
test("a waybill that does not hash to its own id stops the lock", async () => {
  const { w, api, office, forgetful, signed, wait } = await ground();
  const planned = await api.get(w.id);
  expect((await lockTrips(office, planned))?.locked).toEqual([1, 2, 3]);
  wait(30);
  const read = async (ids: readonly string[]) => {
    const answer = await w.chain.read(ids);
    if (answer.kind !== "ok") return answer;
    return {
      ...answer,
      value: answer.value.map(
        (each) => each && { ...each, terms: { ...each.terms, nonce: "11".repeat(32) } },
      ),
    };
  };
  const [before, sent] = [signed(), w.chain.sent.length];
  const lock = await lockTrips(
    { ...office, api: forgetful(planned), chain: { ...w.chain, read } },
    planned,
  );
  expect(lock?.answer).toEqual({ kind: "unmatched", with: "ledger" });
  expect(signed()).toBe(before);
  expect(w.chain.sent).toHaveLength(sent);
});

const again = (trip: Trip) => ({
  ...trip.terms,
  pickupBy: 600,
  deliverBy: 1200,
  carrier: "same" as const,
});
const second = (s: Shipment) => s.trips.find((t) => t.live && t.position === 2) as Trip;

test("a lock that may still land is sent again with the terms this browser signed, and no others", async () => {
  const { w, api, office, forgetful, signed, wait } = await ground();
  const planned = await api.get(w.id);
  // Stellar is silent at the first lock, and the lock does not land.
  const { send } = w.chain;
  let n = 0;
  w.chain.send = (act, by) => {
    if (++n === 1) silence(1);
    return send(act, by);
  };
  const quiet = (await lockTrips(office, planned)) as Lock;
  expect(quiet).toMatchObject({ answer: { kind: "silent" }, locked: [], already: [] });
  expect(w.chain.held()).toBe(0n);
  expect(office.signed.all().filter((note) => note.terms)).toHaveLength(1);

  // A server that forgot the deadlines asks for other terms under the same nonce.
  wait(30);
  const count = signed();
  const lock = (await lockTrips({ ...office, api: forgetful(planned) }, planned)) as Lock;
  expect(lock).toEqual({
    answer: { kind: "pending", position: 1, until: START + 600, now: START + 30 },
    locked: [],
    already: [],
  });
  // The first terms cannot be put back by hand, and a lock is not "a moment ago" for the ten minutes it can land in.
  expect(lockedWords(lock, planned.trips, "A")).toBe(
    "This browser already signed trip 1 with other terms, and that lock may still land. Nothing was signed and nothing was sent. Trip 1 can be locked with new terms from 08:10, when the first pickup time has passed.",
  );
  const at = (until: number, now = START + 30) =>
    lockedWords({ ...lock, answer: { kind: "pending", position: 1, until, now } }, planned.trips, "A");
  expect(at(START + 601)).toContain("from 08:11, when");
  // A plan may run for days. An hour alone would come round before the trip is free.
  expect(at(START + 2 * 86_400 + 600)).toContain("from 08:10 on 17 January, when");
  expect(at(START + 86_400 - 600)).toContain("from 07:50 on 16 January, when");
  expect(at(START + 16 * 3600 - 1)).toContain("from 00:00 on 16 January, when");
  expect(at(START + 16 * 3600 - 60)).toContain("from 23:59, when");
  expect(at(START + 16 * 3600 + 600, START + 16 * 3600)).toContain("from 00:10, when");
  expect(signed()).toBe(count);
  expect(w.chain.sent).toHaveLength(1);

  // The page as the server has it holds the signed terms. They go out again, and each trip is locked once.
  expect(await lockTrips(office, await api.get(w.id))).toEqual({
    answer: { kind: "ok", value: null },
    locked: [1, 2, 3],
    already: [],
  });
  expect(w.chain.held()).toBe(2_350_000_000n);
  wait(30);
  expect(await lockTrips({ ...office, api: forgetful(planned) }, planned)).toMatchObject({
    locked: [],
    already: [1, 2, 3],
  });
  expect(w.chain.held()).toBe(2_350_000_000n);
});

test("signed terms that can no longer land do not hold a trip for ever", async () => {
  const { w, api, office, forgetful, wait } = await ground();
  const planned = await api.get(w.id);
  const { send } = w.chain;
  w.chain.send = (act, by) => {
    w.chain.send = send;
    silence(1);
    return send(act, by);
  };
  expect((await lockTrips(office, planned))?.answer.kind).toBe("silent");
  // Trip 1 must be picked up within 600 seconds of the lock. After that its signed terms are refused for good.
  wait(601);
  expect(await lockTrips({ ...office, api: forgetful(planned) }, planned)).toEqual({
    answer: { kind: "ok", value: null },
    locked: [1, 2, 3],
    already: [],
  });
  expect(w.chain.held()).toBe(2_350_000_000n);
});

test("an answer under another shipment id gets no key of its own and nothing is signed for it", async () => {
  const { w, api, office, forgetful, signed, wait } = await ground();
  const planned = await api.get(w.id);
  expect((await lockTrips(office, planned))?.locked).toEqual([1, 2, 3]);
  wait(30);
  // This browser keeps its secrets by shipment id, as the real store does, and has none for an id it never saw.
  const made = { key: "5e".repeat(32), box: "b0".repeat(32) };
  const mine = { key: w.key, box: w.box, order: DRAFT.orderFile };
  let asked: string[] = [];
  const at = {
    ...office,
    held: (id: string) => {
      asked.push(id);
      return id === w.id ? mine : undefined;
    },
  };
  // The server returns the same shipment under another id, with the key and the shipment id that go with it.
  const moved = (from: Shipment) => {
    const lie = structuredClone(from);
    lie.id = "another-id";
    return lie;
  };
  const lie = moved(planned);
  lie.key = made.key;
  lie.shipmentId = wholeId(lie, made.key, lie.shipper.address);
  const [count, sent] = [signed(), w.chain.sent.length];
  const lock = (await lockTrips({ ...at, api: forgetful(lie) }, lie, w.id)) as Lock;
  expect(lock).toEqual({ answer: { kind: "unmatched", with: "shipment" }, locked: [], already: [] });
  const elsewhere =
    "The server answered about another shipment. Nothing was signed and nothing was sent. Load the page again.";
  expect(lockedWords(lock, lie.trips, "A")).toBe(elsewhere);

  // A return and a Replace on such an answer sign nothing and note nothing.
  const shown = moved(await api.get(w.id));
  expect(await giveBackAt(at, w.id, shown, first(shown))).toEqual({
    words: NOT_THE_LEDGER,
    back: false,
    over: false,
  });
  let saved = 0;
  const counts: ShipApi = { ...api, saveTrip: async () => void saved++ as never };
  const whole = { ...at, api: counts, seats: w.seats, spare: null, secrets: () => mine };
  const pressed = planAgainAt(whole, w.id, shown, second(shown), again(second(shown)));
  const fault = await pressed.catch((thrown) => thrown);
  expect(fault).toBeInstanceOf(Astray);
  expect(sorryWords(fault, "A")).toMatchObject({ head: elsewhere });
  expect(saved).toBe(0);
  expect(signed()).toBe(count);
  expect(w.chain.sent).toHaveLength(sent);
  expect(w.chain.held()).toBe(2_350_000_000n);
  expect(asked.filter((id) => id !== w.id)).toEqual([]);

  // The page's own id finds the keys: the true answer is still returned on.
  asked = [];
  const real = await api.get(w.id);
  expect((await giveBackAt(at, w.id, real, first(real)))?.back).toBe(true);
  expect(asked).toEqual([w.id]);
});

test("a trip the ledger holds for another carrier or price is not called already locked", async () => {
  for (const [name, lie] of lies.slice(0, 2)) {
    const { w, api, office, forgetful, signed, wait } = await ground();
    const planned = await api.get(w.id);
    expect((await lockTrips(office, planned))?.locked).toEqual([1, 2, 3]);
    wait(30);
    // The server forgot the locks, and its plan now pays somebody else or more for trip 1.
    const shown = structuredClone(planned);
    lie(shown);
    const [count, sent] = [signed(), w.chain.sent.length];
    const lock = await lockTrips({ ...office, api: forgetful(shown) }, shown);
    expect([name, lock]).toEqual([
      name,
      { answer: { kind: "unmatched", with: "ledger" }, locked: [], already: [] },
    ]);
    expect(signed()).toBe(count);
    expect(w.chain.sent).toHaveLength(sent);
    expect(w.chain.held()).toBe(2_350_000_000n);
  }
});

test("a lock that certainly did not land leaves no note behind", async () => {
  const { w, api, office } = await ground();
  const { send } = w.chain;
  w.chain.send = async () => ({ kind: "failed", why: "funds" });
  const lock = await lockTrips(office, await api.get(w.id));
  expect(lock).toMatchObject({ answer: { kind: "failed", why: "funds" }, locked: [] });
  expect(office.signed.all().filter((note) => note.terms)).toEqual([]);
  w.chain.send = send;
  expect((await lockTrips(office, await api.get(w.id)))?.locked).toEqual([1, 2, 3]);
  expect(office.signed.all().filter((note) => note.terms)).toHaveLength(3);
});

/** Runs with a stand-in for the browser's own storage, and puts back what was there. */
async function withStore(work: () => Promise<void>) {
  const held = new Map<string, string>();
  const before = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => held.get(key) ?? null,
      setItem: (key: string, value: string) => void held.set(key, value),
      removeItem: (key: string) => void held.delete(key),
    },
  });
  try {
    await work();
  } finally {
    if (before) Object.defineProperty(globalThis, "localStorage", before);
    else Reflect.deleteProperty(globalThis, "localStorage");
  }
}

test("an invitation sent before the first lock leaves no order behind", () =>
  withStore(async () => {
    const { w, api, office, signed } = await ground();
    const planned = await api.get(w.id);
    // The plan makes the box's secret for an invitation's link. The order the server shows is not this browser's own.
    expect(keep(w.id, planned)).toMatchObject({ key: w.key, order: "" });
    expect(stored().shipments[w.id]?.order).toBe("");
    // The plan showed the order and the shipper pressed Lock. That does not make the text this browser's own either:
    // nothing is locked, and nothing more is kept.
    const invited = structuredClone(stored().shipments[w.id]);
    // Neither the server nor Stellar is asked anything for it.
    const asked: string[] = [];
    const counted = <T extends object>(real: T) =>
      new Proxy(real, {
        get(from, name) {
          const call = Reflect.get(from, name);
          if (typeof call !== "function") return call;
          return (...given: unknown[]) => {
            asked.push(String(name));
            return call.apply(from, given);
          };
        },
      });
    const at = {
      ...office,
      api: counted(api),
      chain: counted(w.chain),
      held: storeHeld,
      signed: storeNotes,
      sealed: storeSealed,
    };
    const lock = (await lockTrips(at, planned)) as Lock;
    expect(lock).toEqual({ answer: { kind: "unmatched", with: "order" }, locked: [], already: [] });
    expect(asked).toEqual([]);
    expect(lockedWords(lock, planned.trips, "A")).toBe(
      "This order was written in another browser. Lock it there. Nothing was signed and nothing was sent.",
    );
    expect([stored().shipments[w.id], signed(), w.chain.sent]).toEqual([invited, 0, []]);
    // An order is kept with the first secrets made for its shipment, and only then. A text typed later is not put
    // beside secrets that an invitation made, and no other text takes the place of one that was typed.
    expect(keep(w.id, planned, "typed later").order).toBe("");
    expect(keep("a new order", {}, "typed here")).toMatchObject({ order: "typed here" });
    expect(keep("a new order", planned, "another order").order).toBe("typed here");
    expect(stored().shipments["a new order"]?.key).not.toBe(w.key);
  }));

test("the honest shipper on a second visit still locks", () =>
  withStore(async () => {
    const { w, api, office, another } = await ground();
    const id = await another();
    const typed = DRAFT.orderFile.replace("204", "205");
    // The first visit: the order is typed here, and an invitation is made.
    expect(keep(id, {}, typed).order).toBe(typed);
    expect(keep(id, await api.get(id)).order).toBe(typed);
    // The second visit: the page is loaded again and the shipper locks.
    const at = { ...office, held: storeHeld, signed: storeNotes, sealed: storeSealed };
    expect((await lockTrips(at, await api.get(id)))?.locked).toEqual([1, 2, 3]);
    expect(stored().shipments[id]).toMatchObject({
      order: typed,
      sealed: (await api.get(id)).shipmentId,
    });
    // A third visit finds everything locked and sends nothing.
    expect(await lockTrips(at, await api.get(id))).toMatchObject({ locked: [], already: [] });
    expect(w.chain.held()).toBe(2_350_000_000n);
  }));

test("a lock's note sits with the waybill's run in the browser's store and comes back after a reload", async () => {
  const held = new Map<string, string>();
  let room = Number.POSITIVE_INFINITY;
  const before = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => held.get(key) ?? null,
      setItem(key: string, value: string) {
        if (value.length > room) throw new DOMException("full", "QuotaExceededError");
        held.set(key, value);
      },
      removeItem: (key: string) => void held.delete(key),
    },
  });
  try {
    const { w, api, office } = await ground();
    // The shipment's key and order are in the store before a lock, and the sealed id is kept beside them.
    change((store) => {
      store.shipments[w.id] = { key: w.key, box: w.box, order: DRAFT.orderFile };
    });
    const at = { ...office, held: storeHeld, signed: storeNotes, sealed: storeSealed };
    const planned = await api.get(w.id);
    expect((await lockTrips(at, planned))?.locked).toEqual([1, 2, 3]);
    expect(storeSealed.of(w.id)).toBe(planned.shipmentId as string);
    expect(stored().shipments[w.id]).toEqual({
      key: w.key,
      box: w.box,
      order: DRAFT.orderFile,
      sealed: planned.shipmentId,
      stops: 4,
    } as never);
    expect(storeSealed.of("a shipment this browser never saw")).toBeUndefined();
    expect(() => storeSealed.keep("a shipment this browser never saw", "ab".repeat(32), 4)).toThrow(
      StoreFault,
    );
    const rows = w.chain.dump().rows;
    const notes = storeNotes.all();
    expect(notes.map((note) => note.id).sort()).toEqual([...rows.keys()].sort());
    for (const { id, terms, landed } of notes)
      expect([terms, landed]).toEqual([rows.get(id)?.terms, true]);
    // The trip screen keeps its locks in the same place and form, so each lock path reads the other's notes.
    for (const [id, run] of Object.entries(stored().runs))
      expect((run as { signed?: { nonce: string; bonus: string } }).signed).toMatchObject({
        nonce: rows.get(id)?.terms.nonce,
        bonus: String(rows.get(id)?.terms.bonus),
      });
    // The run is one the play can go on with: no readings yet, and a salt for the logger's record.
    for (const run of Object.values(stored().runs))
      expect(run).toMatchObject({
        readings: [],
        salt: expect.stringMatching(/^[0-9a-f]{64}$/),
        refusals: [],
      });

    // A run the play made keeps its readings and its salt when a note is added to it.
    const [id] = [...rows.keys()] as [string];
    change((store) => {
      store.runs[id] = { readings: [{ at: 5, centi: 460, opened: false }], salt: "5a", refusals: [] };
    });
    storeNotes.keep({ id, next: "0e".repeat(32) });
    expect(stored().runs[id]).toMatchObject({
      readings: [{ at: 5 }],
      salt: "5a",
      next: "0e".repeat(32),
    });
    expect(storeNotes.all().find((note) => note.id === id)).toEqual({
      id,
      terms: undefined,
      landed: false,
      next: "0e".repeat(32),
    });

    // A browser with no room left keeps no note, so it locks nothing.
    held.clear();
    room = 0;
    expect(() => storeNotes.keep({ id, next: "0e".repeat(32) })).toThrow(StoreFault);
    const full = await ground();
    const lock = await lockTrips({ ...full.office, signed: storeNotes }, await full.api.get(full.w.id));
    expect(lock).toEqual({ answer: { kind: "unkept" }, locked: [], already: [] });
    expect(full.w.chain.sent).toEqual([]);
  } finally {
    if (before) Object.defineProperty(globalThis, "localStorage", before);
    else Reflect.deleteProperty(globalThis, "localStorage");
  }
});

test("after the wait for test money the ledger's time is read again, so no deadline is counted from before it", async () => {
  const g = await ground();
  const made = (s: Shipment) => {
    for (const trip of s.trips) if (trip.carrier) trip.carrier.usual = wrong;
    return s;
  };
  const told =
    (route: Route) =>
    async (...given: never[]) =>
      made(structuredClone(await (g.api[route] as (...a: never[]) => Promise<Shipment>)(...given)));
  const api = {
    ...g.api,
    ...{ get: told("get"), seal: told("seal"), saveTrip: told("saveTrip"), link: told("link") },
  } as ShipApi;
  const sent: Waybill["terms"][] = [];
  const send: typeof g.w.chain.send = (act, by) => {
    if (act.kind === "open") sent.push(act.terms);
    return g.w.chain.send(act, by);
  };
  let waited = 0;
  const ready = async () => {
    // Test money takes its time to come.
    if (!waited++) g.wait(90);
    return { kind: "ok" as const };
  };
  const shown = await api.get(g.w.id);
  const { answer } = (await lockTrips(
    { ...g.office, api, chain: { ...g.w.chain, send }, ready },
    shown,
  )) as Lock;
  expect(answer.kind).toBe("ok");
  expect(waited).toBeGreaterThan(0);
  expect(Number(sent[0]?.pickup_by)).toBe(START + 90 + first(shown).terms.pickupBy);
});
