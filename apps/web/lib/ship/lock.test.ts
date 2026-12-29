import { expect, test } from "bun:test";
import type { Shipment, Trip } from "@steed/sdk/shipment-wire";
import type { Waybill } from "@steed/sdk/waybill-types";
import { fakeWorld, silence } from "./fake";
import { type Lock, lockTrips as lockAt } from "./lock";
import { sealedId } from "./matches";
import {
  Astray,
  giveBack as giveBackAt,
  lockedWords,
  notesOf,
  type Office,
  planAgain as planAgainAt,
  type Sealed,
  sorryWords,
  storeNotes,
  storeSealed,
} from "./office";
import { DRAFT, SEATS, START, STOPS, TRIPS } from "./sample";
import { change, type Store, StoreFault, stored } from "./store";
import type { Seat, ShipApi } from "./types";

// A press on the page of the shipment that was asked for. A test of another id names the one that was asked for.
type Desk = Parameters<typeof lockAt>[0];
const lockTrips = (office: Desk, shown: Shipment, route = shown.id) => lockAt(office, route, shown);
const giveBack = (office: Parameters<typeof giveBackAt>[0], shown: Shipment, trip: Trip) =>
  giveBackAt(office, shown.id, shown, trip);
const planAgain = (office: Office, shown: Shipment, trip: Trip, to: Parameters<typeof planAgainAt>[4]) =>
  planAgainAt(office, shown.id, shown, trip, to);

type Route = "get" | "seal" | "saveTrip" | "link";
/** What a browser keeps about its waybills, in memory. */
function notes() {
  const runs: Store["runs"] = {};
  return notesOf(
    () => runs,
    (work) => work(runs),
  );
}
/** The shipment ids a browser fixed at its first locks, in memory. */
function fixed(): Sealed {
  const ids = new Map<string, string>();
  return { of: (id) => ids.get(id), keep: (id, to) => void ids.set(id, to) };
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
  const secrets = { key: w.key, box: w.box };
  const office = {
    me: { ...shipper, signer },
    api,
    chain: w.chain,
    secrets: () => secrets,
    held: () => secrets as typeof secrets | undefined,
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
  /** A second shipment with every place taken and nothing sealed. */
  async function another() {
    const { id } = await api.create(
      { ...DRAFT, orderFile: DRAFT.orderFile.replace("204", "205") },
      "two",
    );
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

for (const [name, lie] of lies)
  test(`a lock signs nothing when the server answers with ${name}`, async () => {
    for (const route of ["get", "seal", "saveTrip", "link"] as const) {
      const { w, api, office, lying, another, signed } = await ground();
      const shown = await api.get(await another());
      const lock = (await lockTrips({ ...office, api: lying(route, lie) }, shown)) as Lock;
      expect([route, lock.answer.kind]).toEqual([route, "unmatched"]);
      expect(lockedWords(lock, shown.trips, "A")).toBe(
        "The server's answer does not match the plan on this page. Nothing was signed and nothing was sent. Load the page again.",
      );
      expect(signed()).toBe(0);
      expect(w.chain.sent).toEqual([]);
    }
  });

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

test("two presses on the lock send three opens", async () => {
  const { w, api, office } = await ground();
  const shown = await api.get(w.id);
  const [one, two] = [lockTrips(office, shown), lockTrips(office, shown)];
  expect(two).toBeNull();
  expect((await one)?.locked).toEqual([1, 2, 3]);
  expect(w.chain.sent).toHaveLength(3);
});

test("a server that forgets a lock cannot make the shipper pay twice", async () => {
  const { w, api, office, lying, signed } = await ground();
  const planned = await api.get(w.id);
  await lockTrips(office, planned);
  const before = signed();
  const forgets = lying("get", (s) => void Object.assign(s, structuredClone(planned)));
  const lock = (await lockTrips({ ...office, api: forgets }, planned)) as Lock;
  expect(lock).toEqual({ answer: { kind: "ok", value: null }, locked: [], already: [1, 2, 3] });
  expect(lockedWords(lock, planned.trips, "A")).toBe("Trips 1, 2 and 3 were already locked.");
  expect(signed()).toBe(before);
  expect(w.chain.held()).toBe(2_350_000_000n);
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
  await refused(() => {}, { held: () => ({ key: "11".repeat(32), box: w.box }) });
  await refused(() => {}, { held: () => ({ key: w.key, box: "11".repeat(32) }) });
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

const NOT_THE_LEDGER =
  "The server's answer does not match the ledger. Nothing was signed and nothing was sent. Load the page again.";
/** The plan with every trip on its next try, as a server would show it that forgot the locks. */
const raised = (plan: Shipment) => {
  const lie = structuredClone(plan);
  for (const trip of lie.trips) trip.attempt += 1;
  return lie;
};

test("a half-read ledger is not an empty one: nothing is locked on it", async () => {
  const { w, api, office, forgetful, finds, signed, wait } = await ground();
  const planned = await api.get(w.id);
  await lockTrips(office, planned);
  const [before, sent] = [signed(), w.chain.sent.length];
  wait(30);
  // The search leaves out the three locked trips, the server forgot them, and this browser kept no note.
  for (const shown of [planned, raised(planned)]) {
    const at = { ...office, api: forgetful(shown), chain: finds([], false), signed: notes() };
    const lock = (await lockTrips(at, shown)) as Lock;
    expect(lock).toEqual({ answer: { kind: "partial" }, locked: [], already: [] });
    const words = lockedWords(lock, shown.trips, "A");
    expect(words).toBe(
      "Stellar did not give the whole answer. Nothing was signed and nothing was sent. Try again in a minute.",
    );
    expect(words).not.toMatch(/refus/i);
  }
  expect(signed()).toBe(before);
  expect(w.chain.sent).toHaveLength(sent);
  expect(w.chain.held()).toBe(2_350_000_000n);
});

test("a server that forgets a lock and raises the try cannot make the shipper pay twice", async () => {
  const { w, api, office, forgetful, signed, wait } = await ground();
  const planned = await api.get(w.id);
  await lockTrips(office, planned);
  const [before, sent] = [signed(), w.chain.sent.length];
  wait(30);
  const shown = raised(planned);
  // The ledger's search shows the locks. The browser's own notes are gone.
  const at = { ...office, api: forgetful(shown), signed: notes() };
  const lock = (await lockTrips(at, shown)) as Lock;
  expect(lock).toEqual({ answer: { kind: "unmatched", with: "ledger" }, locked: [], already: [] });
  expect(lockedWords(lock, shown.trips, "A")).toBe(NOT_THE_LEDGER);
  expect(signed()).toBe(before);
  expect(w.chain.sent).toHaveLength(sent);
  expect(w.chain.held()).toBe(2_350_000_000n);
});

test("the browser's own note of a lock counts when the ledger's search is empty", async () => {
  const { w, api, office, forgetful, finds, signed, wait } = await ground();
  const planned = await api.get(w.id);
  await lockTrips(office, planned);
  const [before, sent] = [signed(), w.chain.sent.length];
  wait(30);
  const chain = finds([]);

  // The server forgets the locks and raises the try.
  const shown = raised(planned);
  const more = (await lockTrips({ ...office, api: forgetful(shown), chain }, shown)) as Lock;
  expect(more).toEqual({ answer: { kind: "unmatched", with: "ledger" }, locked: [], already: [] });

  // The server only forgets them: new deadlines under the same nonce would be a second lock.
  const same = { ...office, api: forgetful(planned), chain };
  expect(await lockTrips(same, planned)).toEqual({
    answer: { kind: "ok", value: null },
    locked: [],
    already: [1, 2, 3],
  });
  expect(signed()).toBe(before);
  expect(w.chain.sent).toHaveLength(sent);
  expect(w.chain.held()).toBe(2_350_000_000n);
});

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

test("an honest replacement after a refund still locks, once", async () => {
  const { w, api, office, forgetful, signed } = await ground();
  await lockTrips(office, await api.get(w.id));
  const whole = { ...office, seats: w.seats, spare: null };
  const before = await api.get(w.id);
  expect((await giveBack(office, before, second(before)))?.back).toBe(true);
  expect(w.chain.held()).toBe(1_200_000_000n);
  const gone = await api.get(w.id);
  await planAgain(whole, gone, second(gone), again(second(gone)));
  const shown = await api.get(w.id);
  expect(second(shown)).toMatchObject({ attempt: 1, status: "planned" });
  expect(await lockTrips(office, shown)).toEqual({
    answer: { kind: "ok", value: null },
    locked: [2],
    already: [],
  });
  expect(w.chain.held()).toBe(2_350_000_000n);

  // The server forgets that lock and raises the try once more.
  const [count, sent] = [signed(), w.chain.sent.length];
  const lie = structuredClone(shown);
  second(lie).attempt = 2;
  const lock = await lockTrips({ ...office, api: forgetful(lie) }, lie);
  expect(lock?.answer).toEqual({ kind: "unmatched", with: "ledger" });
  expect(signed()).toBe(count);
  expect(w.chain.sent).toHaveLength(sent);
  expect(w.chain.held()).toBe(2_350_000_000n);
});

test("a new try is not signed before the shipper pressed Replace", async () => {
  const { w, api, office, forgetful, signed } = await ground();
  await lockTrips(office, await api.get(w.id));
  const before = await api.get(w.id);
  await giveBack(office, before, second(before));
  // The server plans the next try by itself.
  const { carrier: _, ...terms } = again(second(before));
  await api.saveTrip(w.id, 2, { attempt: 1, terms, newCarrier: false, giver: "stop" });
  const shown = await api.get(w.id);
  expect(second(shown)).toMatchObject({ attempt: 1, status: "planned" });
  const [count, sent] = [signed(), w.chain.sent.length];
  const lock = (await lockTrips(office, shown)) as Lock;
  expect(lock).toEqual({ answer: { kind: "unmatched", with: "ledger" }, locked: [], already: [] });
  expect(signed()).toBe(count);
  expect(w.chain.sent).toHaveLength(sent);
  expect(w.chain.held()).toBe(1_200_000_000n);

  // A try that is still locked is not replaced, whatever the browser noted.
  const whole = { ...office, seats: w.seats, spare: null };
  const third = shown.trips.find((t) => t.live && t.position === 3) as Trip;
  await planAgain(whole, shown, { ...third, status: "refunded" }, again(third)).catch(() => {});
  const lie = structuredClone(await api.get(w.id));
  const moved = lie.trips.find((t) => t.live && t.position === 3) as Trip;
  Object.assign(moved, { attempt: 1, status: "planned", waybillId: null });
  lie.trips = lie.trips.filter((t) => t.position !== 2);
  const moves = await lockTrips({ ...office, api: forgetful(lie) }, lie);
  expect(moves?.answer).toEqual({ kind: "unmatched", with: "ledger" });
  expect(w.chain.sent).toHaveLength(sent);
  expect(w.chain.held()).toBe(1_200_000_000n);
});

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

test("a lock this browser could not note is not sent", async () => {
  const { w, api, office, signed } = await ground();
  const keep = () => {
    throw new StoreFault();
  };
  const at = { ...office, signed: { ...office.signed, keep } };
  const lock = (await lockTrips(at, await api.get(w.id))) as Lock;
  expect(lock).toEqual({ answer: { kind: "unkept" }, locked: [], already: [] });
  expect(lockedWords(lock, [], "A")).toBe(
    "This browser did not keep a note of the lock, so nothing was signed and nothing was sent.",
  );
  expect(signed()).toBe(0);
  expect(w.chain.sent).toEqual([]);
});

test("a lock this browser could not fix to its shipment id is not sent", async () => {
  const { w, api, office, another, signed } = await ground();
  const sealed = {
    of: () => undefined,
    keep() {
      throw new StoreFault();
    },
  };
  const lock = await lockTrips({ ...office, sealed }, await api.get(await another()));
  expect(lock).toEqual({ answer: { kind: "unkept" }, locked: [], already: [] });
  expect(signed()).toBe(0);
  expect(w.chain.sent).toEqual([]);
  expect(office.signed.all()).toEqual([]);
});

test("a shipment id that this browser did not keep, without saying so, stops the lock", async () => {
  const { w, api, office, another, signed } = await ground();
  // A store that takes the id and gives nothing back.
  const sealed = { of: () => undefined, keep() {} };
  const lock = (await lockTrips({ ...office, sealed }, await api.get(await another()))) as Lock;
  expect(lock).toEqual({ answer: { kind: "unkept" }, locked: [], already: [] });
  expect(lockedWords(lock, [], "A")).toBe(
    "This browser did not keep a note of the lock, so nothing was signed and nothing was sent.",
  );
  expect(signed()).toBe(0);
  expect(w.chain.sent).toEqual([]);
  expect(office.signed.all()).toEqual([]);
});

test("a press that fails for certain keeps the note of an earlier silent lock of the same waybill", async () => {
  const { w, api, office, forgetful, signed, wait } = await ground();
  const planned = await api.get(w.id);
  const { send } = w.chain;
  // Stellar is silent at the first lock. Nobody knows yet whether it landed.
  w.chain.send = (act, by) => {
    w.chain.send = send;
    silence(1);
    return send(act, by);
  };
  expect((await lockTrips(office, planned))?.answer.kind).toBe("silent");
  const [note] = office.signed.all().filter((each) => each.terms);
  // The wallet is closed at the second press, for the same terms.
  w.chain.send = async () => ({ kind: "failed", why: "wallet" });
  const shut = await lockTrips(office, await api.get(w.id));
  expect(shut).toMatchObject({ answer: { kind: "failed", why: "wallet" }, locked: [] });
  w.chain.send = send;
  expect(office.signed.all().filter((each) => each.terms)).toEqual([note as NonNullable<typeof note>]);

  // A server that forgot the lock gives new deadlines. The first lock may still land, so no second one is signed.
  wait(30);
  const [count, sent] = [signed(), w.chain.sent.length];
  const lock = await lockTrips({ ...office, api: forgetful(planned) }, planned);
  expect(lock).toEqual({
    answer: { kind: "pending", position: 1, until: START + 600, now: START + 30 },
    locked: [],
    already: [],
  });
  expect(signed()).toBe(count);
  expect(w.chain.sent).toHaveLength(sent);
  expect(w.chain.held()).toBe(0n);

  // The first lock lands after all. The page then locks the two trips that are left, and each trip is locked once.
  const first = note?.terms as NonNullable<NonNullable<typeof note>["terms"]>;
  expect(
    (await send({ kind: "open", terms: first }, { payer: office.me.signer, signers: [] })).kind,
  ).toBe("ok");
  expect(await lockTrips(office, await api.get(w.id))).toEqual({
    answer: { kind: "ok", value: null },
    locked: [2, 3],
    already: [],
  });
  expect(w.chain.held()).toBe(2_350_000_000n);
  expect(w.chain.dump().rows.size).toBe(3);
});

const NOT_SEALED_HERE =
  "This shipment does not match the one this browser sealed. Nothing was signed and nothing was sent.";
/** What a server can change so that every nonce changes: the order, or the company at the last stop. */
const moves: [string, (s: Shipment) => void][] = [
  [
    "the order",
    (s) => {
      s.orderFile = s.orderFile?.replace("400", "401");
    },
  ],
  [
    "the last stop's company",
    (s) => {
      const last = s.stops.at(-1);
      if (last) last.company = { address: wrong, name: "Harbor Street Clinic" };
    },
  ],
];
for (const [name, move] of moves)
  test(`the shipment id is fixed at the first lock: a server that changes ${name} locks nothing`, async () => {
    const { w, api, office, forgetful, signed, wait } = await ground();
    const planned = await api.get(w.id);
    expect((await lockTrips(office, planned))?.locked).toEqual([1, 2, 3]);
    expect(office.sealed.of(w.id)).toBe(planned.shipmentId as string);
    wait(30);
    // The server forgets the locks and changes the shipment the same way in every answer, id included.
    const lie = structuredClone(planned);
    move(lie);
    lie.shipmentId = sealedId(lie, w.key);
    expect(lie.shipmentId).toMatch(/^[0-9a-f]{64}$/);
    expect(lie.shipmentId).not.toBe(planned.shipmentId);
    const [count, sent] = [signed(), w.chain.sent.length];
    const lock = (await lockTrips({ ...office, api: forgetful(lie) }, lie)) as Lock;
    expect(lock).toEqual({ answer: { kind: "unmatched", with: "sealed" }, locked: [], already: [] });
    expect(lockedWords(lock, lie.trips, "A")).toBe(NOT_SEALED_HERE);
    expect(signed()).toBe(count);
    expect(w.chain.sent).toHaveLength(sent);
    expect(w.chain.held()).toBe(2_350_000_000n);

    // Replace is not noted for it either, and the server is not asked to plan the trip again.
    const real = await api.get(w.id);
    expect((await giveBack(office, real, second(real)))?.back).toBe(true);
    const gone = structuredClone(await api.get(w.id));
    move(gone);
    gone.shipmentId = lie.shipmentId;
    let saved = 0;
    const counts: ShipApi = { ...api, saveTrip: async () => void saved++ as never };
    const whole = { ...office, api: counts, seats: w.seats, spare: null };
    const pressed = planAgain(whole, gone, second(gone), again(second(gone)));
    expect(await pressed.catch((fault) => fault)).toBeInstanceOf(Astray);
    expect(sorryWords(await pressed.catch((fault) => fault), "A")).toMatchObject({
      head: NOT_SEALED_HERE,
    });
    expect(saved).toBe(0);
    expect(office.signed.all().filter((note) => note.next)).toEqual([]);
    // The true plan is planned again, and locked once.
    await planAgain({ ...whole, api }, await api.get(w.id), second(gone), again(second(gone)));
    expect((await lockTrips(office, await api.get(w.id)))?.locked).toEqual([2]);
    expect(w.chain.held()).toBe(2_350_000_000n);
  });

// The trip number is turned into the same bytes whether it comes as 1 or as "1", so both name one trip.
for (const [name, position] of [
  ["twice", 1],
  ["once as a number and once as text", "1"],
] as const)
  test(`an answer that lists one trip ${name} as live locks nothing`, async () => {
    const { w, api, office, forgetful, signed } = await ground();
    const planned = await api.get(w.id);
    // Two live rows for trip 1 on the same try, with pickup times a minute apart.
    const twice = structuredClone(planned);
    const one = first(twice);
    one.terms = { ...one.terms, pickupBy: START + 600, deliverBy: START + 1200 };
    const twin = structuredClone(one);
    twin.position = position as number;
    twin.terms.pickupBy += 60;
    twice.trips.splice(1, 0, twin);
    const lock = (await lockTrips({ ...office, api: forgetful(twice) }, twice)) as Lock;
    expect(lock).toEqual({ answer: { kind: "unmatched", with: "plan" }, locked: [], already: [] });
    expect(signed()).toBe(0);
    expect(w.chain.sent).toEqual([]);
    expect(w.chain.held()).toBe(0n);
    expect(office.signed.all()).toEqual([]);
  });

test("a trip number that is not a whole number from 1 up locks nothing", async () => {
  for (const position of ["1", 1.5, 0, -1, null]) {
    const { w, api, office, forgetful, signed } = await ground();
    const odd = await api.get(w.id);
    first(odd).position = position as number;
    const lock = (await lockTrips({ ...office, api: forgetful(odd) }, odd)) as Lock;
    expect([position, lock]).toEqual([
      position,
      { answer: { kind: "unmatched", with: "plan" }, locked: [], already: [] },
    ]);
    expect(signed()).toBe(0);
    expect(w.chain.sent).toEqual([]);
  }
});

test("an answer under another shipment id gets no key of its own and nothing is signed for it", async () => {
  const { w, api, office, forgetful, signed, wait } = await ground();
  const planned = await api.get(w.id);
  expect((await lockTrips(office, planned))?.locked).toEqual([1, 2, 3]);
  wait(30);
  // This browser keeps its secrets by shipment id, as the real store does, and makes new ones for an id it never saw.
  const made = { key: "5e".repeat(32), box: "b0".repeat(32) };
  const mine = { key: w.key, box: w.box };
  let asked: string[] = [];
  const at = {
    ...office,
    secrets: (id: string) => {
      asked.push(id);
      return id === w.id ? mine : made;
    },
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
  lie.shipmentId = sealedId(lie, made.key);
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
  const whole = { ...at, api: counts, seats: w.seats, spare: null };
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

test("a lock the ledger once showed is never free again, even when a node no longer returns it", async () => {
  const { w, api, office, forgetful, finds, signed, wait } = await ground();
  const planned = await api.get(w.id);
  const { send } = w.chain;
  // The first lock lands, but its answer and the read after it are both lost.
  w.chain.send = (act, by) => {
    w.chain.send = send;
    silence(2, { lands: true });
    return send(act, by);
  };
  expect((await lockTrips(office, planned))?.answer.kind).toBe("silent");
  expect(office.signed.all().filter((note) => note.landed)).toEqual([]);
  // The next press reads the ledger, marks that lock as landed, and locks the other two.
  expect(await lockTrips(office, await api.get(w.id))).toMatchObject({ locked: [2, 3], already: [] });
  expect(office.signed.all().filter((note) => note.terms && note.landed)).toHaveLength(3);

  // Forty days on the node returns none of them, by search or by id, and the server has forgotten them.
  wait(40 * 86_400);
  const nothing = {
    ...finds([]),
    read: async (ids: readonly string[]) => ({ kind: "ok", value: ids.map(() => null) }) as const,
  };
  const [count, sent] = [signed(), w.chain.sent.length];
  const lock = await lockTrips({ ...office, api: forgetful(planned), chain: nothing }, planned);
  expect(lock).toEqual({ answer: { kind: "unmatched", with: "ledger" }, locked: [], already: [] });
  expect(signed()).toBe(count);
  expect(w.chain.sent).toHaveLength(sent);
  expect(w.chain.held()).toBe(2_350_000_000n);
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
    // The shipment's key is in the store before a lock, and the sealed id is kept beside it.
    change((store) => {
      store.shipments[w.id] = { key: w.key, box: w.box, order: "" };
    });
    const at = { ...office, signed: storeNotes, sealed: storeSealed };
    const planned = await api.get(w.id);
    expect((await lockTrips(at, planned))?.locked).toEqual([1, 2, 3]);
    expect(storeSealed.of(w.id)).toBe(planned.shipmentId as string);
    expect(stored().shipments[w.id]).toEqual({
      key: w.key,
      box: w.box,
      order: "",
      sealed: planned.shipmentId,
    } as never);
    expect(storeSealed.of("a shipment this browser never saw")).toBeUndefined();
    expect(() => storeSealed.keep("a shipment this browser never saw", "ab".repeat(32))).toThrow(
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
