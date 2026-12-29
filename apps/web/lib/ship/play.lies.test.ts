import { expect, test } from "bun:test";
import type { Shipment, Trip } from "@steed/sdk/shipment-wire";
import type { Answer, Signer } from "@steed/sdk/waybill-types";
import { dated, NOT_THE_LEDGER, NOT_THE_PLAN } from "./agreed";
import { fakeWorld, playWorld } from "./fake";
import { makePlay, type PlayWorld } from "./play";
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

test("a server that forgets a lock cannot have the same trips locked twice", async () => {
  const { world, chain, seats, told, tab, pass } = await browser();
  const shipper = world.api.as((seats[0] as Seat).signer.address);
  const before = await shipper.get(world.id);
  const play = tab();
  await play.ready;
  expect(code(await play.get().press("lock", 1))).toBe("ok");
  expect([chain.sent.length, chain.held()]).toEqual([3, 235n * XLM]);

  // The server now answers as it did before the lock, and agrees to every plan and id it is told.
  let stale = before;
  const forgetful = {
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
  pass(30);
  const again = tab(false, { api: () => forgetful });
  await again.ready;
  expect(again.get().next).toEqual({ press: "lock", position: 1, seat: 1 });
  const signed = told.signed;
  const answer = code(await again.get().press("lock", 1));
  expect([chain.sent.length, told.signed, chain.held()]).toEqual([3, signed, 235n * XLM]);
  expect(answer).toBe("failed");
  expect(again.get().done).toBe(NOT_THE_LEDGER);
});
