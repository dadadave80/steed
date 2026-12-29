import { expect, test } from "bun:test";
import { orderHash, shipmentId, tripNonce } from "@steed/sdk/shipment";
import type { Shipment, Trip } from "@steed/sdk/shipment-wire";
import type { Act, Answer, Chain, Signer } from "@steed/sdk/waybill-types";
import {
  dated,
  NO_SUCH_GIVER,
  NOT_ALL_READ,
  NOT_KEPT,
  NOT_THE_LEDGER,
  NOT_THE_PLAN,
  NOT_THE_RECORD,
  NOT_THE_SEALED,
} from "./agreed";
import { fakeWorld, playWorld } from "./fake";
import { makePlay, type PlayWorld, type Run } from "./play";
import { START } from "./sample";
import type { Seat, ShipApi } from "./types";

const XLM = 10_000_000n;
const code = (answer: Answer<unknown>) => (answer.kind === "refused" ? answer.code : answer.kind);

/** One browser with a ledger, a server that can be made to lie, and signers that count what they sign. */
async function browser() {
  let now = START;
  const world = await fakeWorld(() => now);
  const told = {
    lie: null as ((answer: Shipment) => Shipment) | null,
    on: ["get"] as string[],
    signed: 0,
  };
  const counted = (signer: Signer): Signer => ({
    address: signer.address,
    message: (...given) => (told.signed++, signer.message(...given)),
    authorize: (...given) => (told.signed++, signer.authorize(...given)),
    transaction: (...given) => (told.signed++, signer.transaction(...given)),
  });
  const seats: Seat[] = world.seats.map((seat) => ({ ...seat, signer: counted(seat.signer) }));
  const api = (seat: Seat): ShipApi =>
    new Proxy(world.api.as(seat.signer.address), {
      get(real, name) {
        const call = (real as unknown as Record<PropertyKey, unknown>)[name];
        if (typeof call !== "function") return call;
        return async (...given: unknown[]) => {
          const answer = await call.apply(real, given);
          return told.lie && told.on.includes(String(name)) ? told.lie(answer as Shipment) : answer;
        };
      },
    });
  const tab = (solo = false, over: Partial<PlayWorld> = {}) =>
    makePlay({ ...playWorld(world), seats, api, ...over }, world.id, solo);
  return {
    world,
    chain: world.chain,
    seats,
    told,
    tab,
    pass(seconds: number) {
      now += seconds;
    },
  };
}
const withTrip = (shipment: Shipment, position: number, change: (trip: Trip) => Trip): Shipment => ({
  ...shipment,
  trips: shipment.trips.map((trip) => (trip.position === position ? change(trip) : trip)),
});

const lies: [string, (answer: Shipment, seats: Seat[]) => Shipment][] = [
  [
    "another carrier address",
    (answer, seats) =>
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
];
for (const [name, lie] of lies)
  for (const on of ["get", "savePlan", "link"])
    test(`a server that answers ${on} with ${name} gets no signature`, async () => {
      const { chain, seats, told, tab } = await browser();
      const play = tab();
      await play.ready;
      expect(play.get().next).toEqual({ press: "lock", position: 1, seat: 1 });
      told.lie = (answer) => lie(answer, seats);
      told.on = [on];
      expect(code(await play.get().press("lock", 1))).toBe("failed");
      expect([told.signed, chain.sent, chain.held()]).toEqual([0, [], 0n]);
      expect(play.get().done).toBe(NOT_THE_PLAN);
      expect(play.get().done).not.toContain("refused");
      // An honest answer after that locks what the screen shows.
      told.lie = null;
      await play.refresh();
      expect(code(await play.get().press("lock", 1))).toBe("ok");
      expect(chain.held()).toBe(235n * XLM);
    });

test("a server that names the waybill of another real shipment gets no signature", async () => {
  const { chain, told, tab, pass } = await browser();
  const play = tab();
  await play.ready;
  expect(code(await play.get().press("lock", 1))).toBe("ok");
  // Another real waybill of the same four companies, with the same fees. Only its nonce and its logger differ.
  const alone = tab(true);
  await alone.ready;
  expect(code(await alone.get().press("lock", 1))).toBe("ok");
  const [mine, theirs] = [play.get(), alone.get()].map((p) => p.shipment.trips[0]?.waybillId);
  expect(theirs).not.toBe(mine);
  expect(chain.held()).toBe(315n * XLM);

  told.lie = (answer) => withTrip(answer, 1, (trip) => ({ ...trip, waybillId: theirs ?? null }));
  await play.refresh();
  pass(5);
  const [sent, signed] = [chain.sent.length, told.signed];
  for (const press of ["pickup", "deliver", "refund", "prove", "changeAnswer"] as const) {
    expect(code(await play.get().press(press, 1))).toBe("failed");
    expect(play.get().done).toBe(NOT_THE_LEDGER);
  }
  expect([chain.sent.length, told.signed, chain.held()]).toEqual([sent, signed, 315n * XLM]);

  told.lie = null;
  await play.refresh();
  expect(code(await play.get().press("pickup", 1))).toBe("ok");
  expect(chain.held()).toBe(305n * XLM);
});

/** A server that answers as it did at one moment, and agrees to every plan and id it is told. */
function forgetful(before: Shipment): ShipApi {
  let stale = before;
  return {
    get: async () => stale,
    savePlan: async (_id: string, _revision: number, draft: { trips: { pickupBy: number }[] }) => {
      stale = dated(stale, (draft.trips[0]?.pickupBy ?? 0) - (stale.trips[0]?.terms.pickupBy ?? 0));
      return stale;
    },
    link: async (_id: string, position: number, _attempt: number, waybillId: string) => {
      stale = withTrip(stale, position, (trip) => ({ ...trip, waybillId }));
      return stale;
    },
  } as unknown as ShipApi;
}
/** A browser that kept no note of the locks it signed. */
const noNotes = (world: { kept: PlayWorld["kept"] }): Partial<PlayWorld> => ({
  kept: { ...world.kept, runs: () => ({}) },
});
const opens = (chain: { sent: { kind: string }[] }) =>
  chain.sent.filter((act) => act.kind === "open").length;

test("a server that forgets a lock cannot have the same trips locked twice", async () => {
  const { world, chain, seats, told, tab, pass } = await browser();
  const before = await world.api.as((seats[0] as Seat).signer.address).get(world.id);
  const play = tab();
  await play.ready;
  expect(code(await play.get().press("lock", 1))).toBe("ok");
  expect([chain.sent.length, chain.held()]).toEqual([3, 235n * XLM]);

  // The server now answers as it did before the lock. The ledger still lists the three waybills.
  pass(30);
  for (const kept of [{}, noNotes(world)]) {
    const again = tab(false, { api: () => forgetful(before), ...kept });
    await again.ready;
    expect(again.get().next).toEqual({ press: "lock", position: 1, seat: 1 });
    const signed = told.signed;
    const answer = code(await again.get().press("lock", 1));
    expect([chain.sent.length, told.signed, chain.held()]).toEqual([3, signed, 235n * XLM]);
    expect(answer).toBe("failed");
    expect(again.get().done).toBe(NOT_THE_LEDGER);
  }
});

test("an incomplete scan that leaves out the locked trips locks nothing", async () => {
  const { world, chain, seats, told, tab, pass } = await browser();
  const before = await world.api.as((seats[0] as Seat).signer.address).get(world.id);
  const play = tab();
  await play.ready;
  expect(code(await play.get().press("lock", 1))).toBe("ok");
  pass(30);
  // Stellar lists none of the shipper's waybills and says that it did not read them all.
  const half: Chain["opened"] = async () => ({ kind: "ok", value: { ids: [], complete: false } });
  for (const api of [() => forgetful(before), undefined]) {
    const again = tab(false, {
      chain: { ...chain, opened: half },
      ...noNotes(world),
      ...(api ? { api } : {}),
    });
    await again.ready;
    const signed = told.signed;
    // An honest server has nothing left to lock, so nothing is asked of the ledger and nothing is sent.
    expect(code(await again.get().press("lock", 1))).toBe(api ? "failed" : "ok");
    expect([opens(chain), told.signed, chain.held()]).toEqual([3, signed, 235n * XLM]);
    if (api) expect(again.get().done).toBe(NOT_ALL_READ);
    expect(again.get().done).not.toMatch(/refused/i);
  }
  // Before the first lock too: a half-read ledger is not an empty one.
  const other = await browser();
  const fresh = other.tab(false, { chain: { ...other.chain, opened: half } });
  await fresh.ready;
  expect(code(await fresh.get().press("lock", 1))).toBe("failed");
  expect([other.told.signed, other.chain.sent, fresh.get().done]).toEqual([0, [], NOT_ALL_READ]);
});

test("a server that forgets the lock is refused by this browser's own note when the scan is empty", async () => {
  const { world, chain, seats, told, tab, pass } = await browser();
  const before = await world.api.as((seats[0] as Seat).signer.address).get(world.id);
  const play = tab();
  await play.ready;
  expect(code(await play.get().press("lock", 1))).toBe("ok");
  // The node no longer keeps the events of the lock. Its search is whole and finds nothing.
  pass(30);
  const empty: Chain["opened"] = async () => ({ kind: "ok", value: { ids: [], complete: true } });
  for (const raised of [false, true]) {
    const stale = raised
      ? { ...before, trips: before.trips.map((trip) => ({ ...trip, attempt: 1 })) }
      : before;
    const again = tab(false, { api: () => forgetful(stale), chain: { ...chain, opened: empty } });
    await again.ready;
    const signed = told.signed;
    expect(code(await again.get().press("lock", 1))).toBe("failed");
    expect([opens(chain), told.signed, chain.held()]).toEqual([3, signed, 235n * XLM]);
    expect(again.get().done).toBe(NOT_THE_LEDGER);
  }
});

test("a lock whose answer was lost is not signed again with other terms", async () => {
  const { world, chain, seats, told, tab, pass } = await browser();
  const before = await world.api.as((seats[0] as Seat).signer.address).get(world.id);
  // The first open is signed and sent, and Stellar says nothing. It did not land.
  const quiet: Chain["send"] = async (_, by) => {
    await by.payer.transaction("");
    return { kind: "silent", why: "timeout", hash: "ab".repeat(32) };
  };
  const play = tab(false, { chain: { ...chain, send: quiet } });
  await play.ready;
  expect(code(await play.get().press("lock", 1))).toBe("silent");
  expect(chain.held()).toBe(0n);
  // The server forgets the plan's times. New times would be new terms for a lock that may still land.
  pass(30);
  const again = tab(false, { api: () => forgetful(before) });
  await again.ready;
  const signed = told.signed;
  expect(code(await again.get().press("lock", 1))).toBe("failed");
  expect([chain.sent, told.signed, again.get().done]).toEqual([[], signed, NOT_THE_RECORD]);
  // Nor with other times that the server makes up for the same try.
  const moved = tab(false, { api: () => forgetful(dated(before, START + 31)) });
  await moved.ready;
  expect(code(await moved.get().press("lock", 1))).toBe("failed");
  expect([chain.sent, told.signed, moved.get().done]).toEqual([[], signed, NOT_THE_RECORD]);
  // The honest server still has the times. The very same terms go out again, and the other two after them.
  const honest = tab();
  await honest.ready;
  expect(code(await honest.get().press("lock", 1))).toBe("ok");
  expect([opens(chain), chain.held()]).toEqual([3, 235n * XLM]);
});

test("a server that forgets the lock and raises the try gets no signature", async () => {
  const { world, chain, seats, told, tab, pass } = await browser();
  const before = await world.api.as((seats[0] as Seat).signer.address).get(world.id);
  const play = tab();
  await play.ready;
  expect(code(await play.get().press("lock", 1))).toBe("ok");
  pass(30);
  // Every trip is offered again as its second try. The ledger's search is whole and honest.
  const raised = { ...before, trips: before.trips.map((trip) => ({ ...trip, attempt: 1 })) };
  for (const kept of [{}, noNotes(world)]) {
    const again = tab(false, { api: () => forgetful(raised), ...kept });
    await again.ready;
    expect(again.get().next).toEqual({ press: "lock", position: 1, seat: 1 });
    const signed = told.signed;
    expect(code(await again.get().press("lock", 1))).toBe("failed");
    expect([opens(chain), told.signed, chain.held()]).toEqual([3, signed, 235n * XLM]);
    expect(again.get().done).toBe(NOT_THE_LEDGER);
    expect(again.get().done).not.toMatch(/refused/i);
  }
  // A try that skips one is no better, on a ledger that has none.
  const other = await browser();
  const first = await other.world.api.as((other.seats[0] as Seat).signer.address).get(other.world.id);
  const skipped = { ...first, trips: first.trips.map((trip) => ({ ...trip, attempt: 1 })) };
  const fresh = other.tab(false, { api: () => forgetful(skipped) });
  await fresh.ready;
  expect(code(await fresh.get().press("lock", 1))).toBe("failed");
  expect([other.told.signed, other.chain.sent]).toEqual([0, []]);
});

test("an honest replacement after a refund locks the new try once", async () => {
  const { world, chain, seats, tab, pass } = await browser();
  const shipper = world.api.as((seats[0] as Seat).signer.address);
  const play = tab();
  await play.ready;
  expect(code(await play.get().press("lock", 1))).toBe("ok");
  const live = () => play.get().shipment.trips.find((trip) => trip.live && trip.position === 1) as Trip;
  const old = live();
  // The shipper withdraws trip 1 before anyone picks up. Its 80 XLM goes back.
  expect(code(await play.get().press("withdraw", 1))).toBe("ok");
  expect([chain.held(), play.get().next]).toEqual([155n * XLM, null]);
  // The shipper presses Replace, and the same trip is planned again as its second try.
  await shipper.saveTrip(world.id, 1, {
    attempt: 1,
    terms: { ...old.terms, pickupBy: 600, deliverBy: 1200 },
    newCarrier: false,
    giver: "stop",
  });
  await play.refresh();
  expect([live().attempt, live().status]).toEqual([1, "planned"]);
  expect(play.get().next).toEqual({ press: "lock", position: 1, seat: 1 });
  expect(code(await play.get().press("lock", 1))).toBe("ok");
  expect([opens(chain), chain.held(), live().status]).toEqual([4, 235n * XLM, "open"]);
  const sent = chain.sent.at(-1);
  expect(sent?.kind === "open" && sent.terms.nonce).toBe(
    tripNonce(world.key, play.get().shipment.shipmentId as string, 1, 1),
  );
  // A second press and a second tab find it locked and send nothing.
  expect(code(await play.get().press("lock", 1))).toBe("ok");
  const again = tab();
  await again.ready;
  expect(code(await again.get().press("lock", 1))).toBe("ok");
  expect([opens(chain), chain.held()]).toEqual([4, 235n * XLM]);
  pass(5);
  expect(code(await again.get().press("pickup", 1))).toBe("ok");
  expect(chain.held()).toBe(225n * XLM);
});

test("a server that leaves out the order still has the waybill's nonce checked", async () => {
  const { world, chain, seats, told, tab, pass } = await browser();
  const play = tab();
  await play.ready;
  expect(code(await play.get().press("lock", 1))).toBe("ok");
  // A twin of trip 1's waybill: the same companies, money and logger. Only its nonce is another.
  const mine = play.get().shipment.trips[0]?.waybillId as string;
  const read = await chain.read([mine]);
  const real = read.kind === "ok" ? read.value[0] : null;
  if (!real) throw Error("Trip 1 is not on the ledger.");
  const terms = { ...real.terms, nonce: "7e".repeat(32) };
  const twin = chain.waybillId(terms);
  const sent = await chain.send(
    { kind: "open", terms },
    { payer: (seats[0] as Seat).signer, signers: [] },
  );
  expect([sent.kind, chain.held()]).toEqual(["ok", 315n * XLM]);

  told.lie = (answer) => ({
    ...withTrip(answer, 1, (trip) => ({ ...trip, waybillId: twin })),
    orderFile: undefined,
  });
  await play.refresh();
  pass(5);
  const [calls, signed] = [chain.sent.length, told.signed];
  expect(code(await play.get().press("pickup", 1))).toBe("failed");
  expect([chain.sent.length, told.signed, play.get().done]).toEqual([calls, signed, NOT_THE_LEDGER]);
  // A browser that holds the key and cannot work the id out signs nothing either.
  const blank = tab(false, {
    kept: { ...world.kept, shipment: (id) => ({ ...world.kept.shipment(id)!, order: "" }) },
  });
  await blank.ready;
  expect(code(await blank.get().press("pickup", 1))).toBe("failed");
  expect([chain.sent.length, told.signed, blank.get().done]).toEqual([calls, signed, NOT_THE_LEDGER]);
  // An answer that only leaves the order out, and names the right waybill, stops nothing: this browser kept the order.
  told.lie = (answer) => ({ ...answer, orderFile: undefined });
  await play.refresh();
  expect(code(await play.get().press("pickup", 1))).toBe("ok");
  expect(chain.held()).toBe(305n * XLM);
});

test("a lock that failed for sure leaves the trip free for other terms", async () => {
  const { world, chain, tab, pass } = await browser();
  // The wallet is closed at the single trip's lock. Nothing was signed, so nothing can land.
  const shut: Chain["send"] = async () => ({ kind: "failed", why: "wallet" });
  const first = tab(true, { chain: { ...chain, send: shut } });
  await first.ready;
  expect(code(await first.get().press("lock", 1))).toBe("failed");
  expect(Object.values(world.kept.runs()).some((run) => run.signed)).toBe(false);
  // Half a minute later the lock is pressed again. Its deadlines count from now.
  pass(30);
  const again = tab(true);
  await again.ready;
  expect(code(await again.get().press("lock", 1))).toBe("ok");
  const sent = chain.sent.at(-1);
  expect(sent?.kind === "open" && sent.terms.pickup_by).toBe(BigInt(START + 30 + 600));
  expect([opens(chain), chain.held()]).toEqual([1, 80n * XLM]);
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
/** The wallet is closed. Nothing is signed, so nothing of this press can land. */
const shut: Chain["send"] = async () => ({ kind: "failed", why: "wallet" });

test("a single lock that fails for sure keeps the note of an earlier send that may still land", async () => {
  const { world, chain, seats, tab, pass } = await browser();
  const { tried, send } = unanswered();
  const first = tab(true, { chain: { ...chain, send } });
  await first.ready;
  expect(code(await first.get().press("lock", 1))).toBe("silent");
  const second = tab(true, { chain: { ...chain, send: shut } });
  await second.ready;
  expect(code(await second.get().press("lock", 1))).toBe("failed");
  expect(Object.values(world.kept.runs()).filter((run) => run.signed).length).toBe(1);
  // Half a minute later the lock is pressed again. The very same terms go out, with the first press's deadlines.
  pass(30);
  const third = tab(true);
  await third.ready;
  expect(code(await third.get().press("lock", 1))).toBe("ok");
  expect(chain.sent).toEqual(tried);
  // The first send lands after all. The contract has those terms already.
  const late = await chain.send(tried[0] as Act, { payer: (seats[0] as Seat).signer, signers: [] });
  expect([code(late), chain.held()]).toEqual([302, 80n * XLM]);
});

test("a lock that fails for sure keeps the note of an earlier send that may still land", async () => {
  const { world, chain, seats, told, tab, pass } = await browser();
  const before = await world.api.as((seats[0] as Seat).signer.address).get(world.id);
  const { tried, send } = unanswered();
  const first = tab(false, { chain: { ...chain, send } });
  await first.ready;
  expect(code(await first.get().press("lock", 1))).toBe("silent");
  const second = tab(false, { chain: { ...chain, send: shut } });
  await second.ready;
  expect(code(await second.get().press("lock", 1))).toBe("failed");
  expect([tried.length, chain.held()]).toEqual([1, 0n]);
  // The server forgets the plan's times. New times would be new terms for a trip whose first lock may still land.
  pass(30);
  const third = tab(false, { api: () => forgetful(before) });
  await third.ready;
  const signed = told.signed;
  expect(code(await third.get().press("lock", 1))).toBe("failed");
  expect([chain.sent, told.signed, third.get().done]).toEqual([[], signed, NOT_THE_RECORD]);
  // The first send lands. With the honest server the other two trips follow, and trip 1 is locked once.
  const late = await chain.send(tried[0] as Act, { payer: (seats[0] as Seat).signer, signers: [] });
  expect([late.kind, chain.held()]).toEqual(["ok", 80n * XLM]);
  const honest = tab();
  await honest.ready;
  expect(code(await honest.get().press("lock", 1))).toBe("ok");
  expect([opens(chain), chain.held()]).toEqual([3, 235n * XLM]);
});

/** The id of the same shipment with another order or another end stop, as a server that changed them would give it. */
const resealed = (world: { key: string }, answer: Shipment): Shipment => ({
  ...answer,
  shipmentId: shipmentId({
    key: world.key,
    sponsor: answer.shipper.address,
    origin: answer.stops[0]?.company?.address as string,
    destination: answer.stops.at(-1)?.company?.address as string,
    orderHash: orderHash(new TextEncoder().encode(answer.orderFile)),
  }),
});
const changes: [string, (answer: Shipment, seats: Seat[]) => Shipment][] = [
  ["the order", (answer) => ({ ...answer, orderFile: `${answer.orderFile} ` })],
  [
    "an end stop",
    (answer, seats) => {
      const other = { address: (seats[8] as Seat).signer.address, name: (seats[8] as Seat).name };
      const last = answer.stops.length - 1;
      return {
        ...withTrip(answer, last, (trip) => ({ ...trip, receiver: other })),
        stops: answer.stops.map((stop) => (stop.position === last ? { ...stop, company: other } : stop)),
      };
    },
  ],
];
for (const [name, change] of changes)
  for (const landed of [3, 1])
    test(`a server that changes ${name} everywhere after ${landed} of the locks gets no signature`, async () => {
      const { world, chain, seats, told, tab, pass } = await browser();
      const before = await world.api.as((seats[0] as Seat).signer.address).get(world.id);
      expect(resealed(world, before).shipmentId).toBe(before.shipmentId);
      let sends = 0;
      const send: Chain["send"] = async (act, by) =>
        ++sends > landed ? { kind: "silent", why: "down" } : chain.send(act, by);
      const play = tab(false, { chain: { ...chain, send } });
      await play.ready;
      expect(code(await play.get().press("lock", 1))).toBe(landed === 3 ? "ok" : "silent");
      const held = landed === 3 ? 235n * XLM : 80n * XLM;
      expect([opens(chain), chain.held()]).toEqual([landed, held]);
      // The shipment id this browser signed for is kept beside its key.
      expect(world.kept.shipment(world.id)?.sealed).toBe(before.shipmentId as string);

      // The server forgets the locks and changes the shipment, with an id that fits. Every nonce would be new.
      pass(30);
      const changed = resealed(world, change(before, seats));
      expect(changed.shipmentId).not.toBe(before.shipmentId);
      for (const kept of [{}, noNotes(world)]) {
        const again = tab(false, { api: () => forgetful(changed), ...kept });
        await again.ready;
        expect(again.get().next).toEqual({ press: "lock", position: 1, seat: 1 });
        const signed = told.signed;
        expect(code(await again.get().press("lock", 1))).toBe("failed");
        expect([opens(chain), told.signed, chain.held()]).toEqual([landed, signed, held]);
        expect(again.get().done).toBe(NOT_THE_SEALED);
        expect(again.get().done).not.toMatch(/refused/i);
      }
    });

test("a browser that will not keep the shipment id it seals locks nothing", async () => {
  const { world, chain, told, tab } = await browser();
  const play = tab(false, {
    kept: {
      ...world.kept,
      saveShipment() {
        throw Error("This browser keeps nothing.");
      },
    },
  });
  await play.ready;
  expect(code(await play.get().press("lock", 1))).toBe("failed");
  expect([told.signed, chain.sent, play.get().done]).toEqual([0, [], NOT_KEPT]);
});

/** A lock's terms as the shipper's board notes them: every bigint as text, under the waybill's id. */
const boardForm = (terms: unknown) =>
  JSON.parse(JSON.stringify(terms, (_, value) => (typeof value === "bigint" ? String(value) : value)));

test("a lock that the shipper's board noted is known to the trip screen", async () => {
  const { world, chain, seats, told, tab, pass } = await browser();
  const before = await world.api.as((seats[0] as Seat).signer.address).get(world.id);
  const { tried, send } = unanswered();
  const first = tab(false, { chain: { ...chain, send } });
  await first.ready;
  expect(code(await first.get().press("lock", 1))).toBe("silent");
  // Both screens keep a lock in one form, under one name, so each reads the other's.
  const [wid, run] = Object.entries(world.kept.runs()).find(([, kept]) => kept.signed) as [string, Run];
  const open = tried[0] as Extract<Act, { kind: "open" }>;
  expect(run.signed).toEqual(boardForm(open.terms));
  // The note as the board leaves it after a send without an answer: the terms, and nothing the trip screen adds.
  world.kept.saveRun(wid, { readings: [], salt: run.salt, refusals: [], signed: boardForm(open.terms) });
  // A press here that fails for sure did not make that note, and does not take it back.
  const second = tab(false, { chain: { ...chain, send: shut } });
  await second.ready;
  expect(code(await second.get().press("lock", 1))).toBe("failed");
  pass(30);
  const third = tab(false, { api: () => forgetful(before) });
  await third.ready;
  const signed = told.signed;
  expect(code(await third.get().press("lock", 1))).toBe("failed");
  expect([chain.sent, told.signed, third.get().done]).toEqual([[], signed, NOT_THE_RECORD]);
});

test("a lock the ledger once showed still counts when a node no longer returns it", async () => {
  const { world, chain, seats, told, tab, pass } = await browser();
  const before = await world.api.as((seats[0] as Seat).signer.address).get(world.id);
  const play = tab();
  await play.ready;
  expect(code(await play.get().press("lock", 1))).toBe("ok");
  // Each lock was seen on the ledger, and its note says so.
  const notes = () => Object.values(world.kept.runs()).filter((run) => run.signed);
  expect(notes().map((run) => run.landed)).toEqual([true, true, true]);

  // An hour later every pickup time has passed. The node lists no waybill of the shipper and returns none by its id.
  pass(3600);
  const gone: Partial<Chain> = {
    opened: async () => ({ kind: "ok", value: { ids: [], complete: true } }),
    read: async (ids) => ({ kind: "ok", value: ids.map(() => null) }),
  };
  const again = tab(false, { api: () => forgetful(before), chain: { ...chain, ...gone } });
  await again.ready;
  expect(again.get().next).toEqual({ press: "lock", position: 1, seat: 1 });
  const signed = told.signed;
  expect(code(await again.get().press("lock", 1))).toBe("failed");
  expect([opens(chain), told.signed, chain.held()]).toEqual([3, signed, 235n * XLM]);
  expect(again.get().done).toBe(NOT_THE_RECORD);
  expect(notes().length).toBe(3);
});

test("a new try whose giver is the carrier before it is dated and locked", async () => {
  const { world, chain, seats, told, tab, pass } = await browser();
  const shipper = world.api.as((seats[0] as Seat).signer.address);
  const play = tab();
  await play.ready;
  expect(code(await play.get().press("lock", 1))).toBe("ok");
  pass(5);
  expect(code(await play.get().press("pickup", 1))).toBe("ok");
  const live = () => play.get().shipment.trips.find((trip) => trip.live && trip.position === 1) as Trip;
  const old = live();
  // The box never arrives. After the delivery time the rest goes back, and the old carrier keeps its pickup fee.
  pass(1200);
  await play.refresh();
  expect(code(await play.get().press("refund", 1))).toBe("ok");
  expect(chain.held()).toBe(155n * XLM);
  // The shipper replaces the carrier. The old carrier holds the box, so it is the giver of the new try.
  const marlow = seats[8] as Seat;
  await shipper.saveTrip(world.id, 1, {
    attempt: 1,
    terms: { ...old.terms, pickupBy: 600, deliverBy: 1200 },
    newCarrier: true,
    giver: "carrier",
  });
  const [invite] = await shipper.invite(world.id, [{ slot: "carrier:1", label: marlow.name }]);
  await world.api.as(marlow.signer.address).accept((invite as { token: string }).token);
  await play.refresh();
  expect([live().attempt, live().status, live().giver?.address, live().carrier?.address]).toEqual([
    1,
    "planned",
    old.carrier?.address,
    marlow.signer.address,
  ]);

  // A giver that no server can be asked for is not locked from this screen, and the screen says why.
  const clinic = play.get().shipment.stops.at(-1)?.company ?? null;
  told.lie = (answer) => withTrip(answer, 1, (trip) => (trip.live ? { ...trip, giver: clinic } : trip));
  await play.refresh();
  const [signed, sent] = [told.signed, chain.sent.length];
  expect(code(await play.get().press("lock", 1))).toBe("failed");
  expect([told.signed, chain.sent.length, play.get().done]).toEqual([signed, sent, NO_SUCH_GIVER]);

  told.lie = null;
  await play.refresh();
  expect(code(await play.get().press("lock", 1))).toBe("ok");
  const open = chain.sent.at(-1);
  expect(open?.kind === "open" && [open.terms.giver, open.terms.carrier]).toEqual([
    old.carrier?.address as string,
    marlow.signer.address,
  ]);
  expect([opens(chain), chain.held(), live().status]).toEqual([4, 235n * XLM, "open"]);
  // The old carrier hands the box to the new one.
  pass(5);
  expect(code(await play.get().press("pickup", 1))).toBe("ok");
  expect(chain.held()).toBe(225n * XLM);
});
