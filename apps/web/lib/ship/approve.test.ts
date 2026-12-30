// One approval, one trip. A company that is asked for every signature sees each trip's own terms before the prompt, and
// what it saw is what its key signs.
import { expect, test } from "bun:test";
import type { Shipment, Trip } from "@steed/sdk/shipment-wire";
import { type Book, isOffset, notesOf, type Sealed } from "./agreed";
import { fakeWorld } from "./fake";
import { type Approval, type Desk, lockTrips } from "./lock";
import { lockedWords } from "./office";
import { DRAFT, SEATS, START, STOPS, TRIPS } from "./sample";
import type { Seat, ShipApi } from "./types";

/** A new order with every company in its place, nothing sealed, and a shipper whose device counts its prompts. */
async function ground() {
  let now = START;
  const w = await fakeWorld(() => now);
  const shipper = w.seats[0] as Seat;
  const prompts: string[] = [];
  /** Which prompts the person closes, counted from 1. */
  const closes = new Set<number>();
  const signer = {
    ...shipper.signer,
    transaction: async (envelope: string) => {
      prompts.push("asked");
      if (closes.has(prompts.length)) throw Error("closed");
      return shipper.signer.transaction(envelope);
    },
  };
  const api = w.api.as(signer.address);
  const orderFile = DRAFT.orderFile.replace("204", "205");
  const { id } = await api.create({ ...DRAFT, orderFile }, "two");
  const seat = (key: string) => w.seats[SEATS.findIndex((s) => s.key === key)] as Seat;
  for (const [slot, who] of [
    ...STOPS.map((s) => [`stop:${s.position}`, seat(s.company)] as const),
    ...TRIPS.map((t) => [`carrier:${t.position}`, seat(t.carrier)] as const),
  ]) {
    const [invite] = await api.invite(id, [{ slot, label: who.name }]);
    await w.api.as(who.signer.address).accept(invite?.token as string);
  }
  const runs: ReturnType<Book["runs"]> = {};
  const ids = new Map<string, [string, number]>();
  const sealed: Sealed = {
    of: (at) => ids.get(at)?.[0],
    stops: (at) => ids.get(at)?.[1],
    keep: (at, to, stops) => void ids.set(at, [to, stops]),
  };
  const desk: Desk = {
    me: { ...shipper, signer },
    api,
    chain: w.chain,
    held: (at) => (at === id ? { key: w.key, box: w.box, order: orderFile } : undefined),
    signed: notesOf({
      runs: () => runs,
      saveRun(at, run) {
        runs[at] = run;
      },
    }),
    sealed,
  };
  const asked: Approval[] = [];
  /** Says yes until the approval with this number, counted from 1. */
  const until = (last: number) => async (approval: Approval) => {
    asked.push(structuredClone(approval));
    return asked.length < last;
  };
  return {
    w,
    api,
    id,
    desk,
    sealed,
    prompts,
    closes,
    asked,
    yes: until(Number.POSITIVE_INFINITY),
    until,
    wait: (secs: number) => (now += secs),
    opens: () => w.chain.sent.flatMap((act) => (act.kind === "open" ? [act.terms] : [])),
  };
}
const statuses = (shipment: Shipment) => shipment.trips.map((trip) => trip.status);
const quick = async () => {};

test("three trips take three approvals and three prompts, and each approval shows what is then signed", async () => {
  const { api, id, desk, prompts, asked, yes, opens, wait } = await ground();
  const seen: number[] = [];
  const ask = async (approval: Approval) => {
    // Nothing of this trip is on the ledger or in a prompt while its terms are being read.
    seen.push(opens().length, prompts.length);
    const answer = await yes(approval);
    wait(40);
    return answer;
  };
  const lock = await lockTrips(desk, id, await api.get(id), ask, quick);
  expect(lock).toEqual({ answer: { kind: "ok", value: null }, locked: [1, 2, 3], already: [] });
  expect(seen).toEqual([0, 0, 1, 1, 2, 2]);
  expect(prompts.length).toBe(3);
  expect(asked.map(({ trip, locked }) => [trip.position, locked])).toEqual([
    [1, []],
    [2, [1]],
    [3, [1, 2]],
  ]);
  expect(asked.map(({ terms }) => terms)).toEqual(opens());
  // Each trip's times run from the moment its own terms were shown, so no later trip gets less time than it was given.
  const offsets = DRAFT.trips.map((trip) => trip.pickupBy);
  expect(asked.map(({ trip }, n) => trip.terms.pickupBy - (offsets[n] as number))).toEqual([
    START,
    START + 40,
    START + 80,
  ]);
  expect(statuses(await api.get(id))).toEqual(["open", "open", "open"]);
});

test("closing the second approval leaves trip 1 locked and trips 2 and 3 as they were, and says so", async () => {
  const { api, id, desk, prompts, until, opens, asked, yes } = await ground();
  const shown = await api.get(id);
  const lock = await lockTrips(desk, id, shown, until(2), quick);
  expect(lock).toEqual({ answer: { kind: "closed" }, locked: [1], already: [] });
  expect([opens().length, prompts.length]).toEqual([1, 1]);
  const after = await api.get(id);
  expect(statuses(after)).toEqual(["open", "planned", "planned"]);
  // Their times still count from their own lock, so nothing runs out while the person thinks.
  expect(after.trips.slice(1).every(({ terms }) => isOffset(terms.pickupBy))).toBe(true);
  expect(lockedWords(lock as never, shown.trips, "Alder Vale Medical")).toBe(
    "80 XLM is locked in 1 waybill. You closed the approval. Trips 2 and 3 were not locked.",
  );
  // The next press goes on with trip 2.
  asked.length = 0;
  expect((await lockTrips(desk, id, after, yes, quick))?.locked).toEqual([2, 3]);
  expect(asked.map(({ trip }) => trip.position)).toEqual([2, 3]);
  expect(prompts.length).toBe(3);
});

test("closing the first approval seals nothing, saves nothing and signs nothing", async () => {
  const { api, id, desk, prompts, until, opens, sealed } = await ground();
  const before = await api.get(id);
  const lock = await lockTrips(desk, id, before, until(1), quick);
  expect(lock).toEqual({ answer: { kind: "closed" }, locked: [], already: [] });
  const after = await api.get(id);
  expect([after.revision, after.shipmentId]).toEqual([before.revision, null]);
  expect([opens(), prompts, sealed.of(id)]).toEqual([[], [], undefined]);
  expect(lockedWords(lock as never, before.trips, "Alder Vale Medical")).toBe(
    "You closed the approval. Nothing was signed.",
  );
});

test("a prompt closed on the device locks nothing more, and the same terms are shown again", async () => {
  const { api, id, desk, closes, yes, opens, asked } = await ground();
  closes.add(2);
  const shown = await api.get(id);
  const lock = await lockTrips(desk, id, shown, yes, quick);
  expect(lock).toMatchObject({ answer: { kind: "failed", why: "wallet" }, locked: [1] });
  expect(lockedWords(lock as never, shown.trips, "Alder Vale Medical")).toBe(
    "80 XLM is locked in 1 waybill. The signing prompt was closed. Trips 2 and 3 were not locked.",
  );
  const [, second] = asked;
  const again = await lockTrips(desk, id, await api.get(id), yes, quick);
  expect(again?.locked).toEqual([2, 3]);
  expect(asked[2]?.terms).toEqual(second?.terms as never);
  // Trip 1 once, trip 2 twice because its first call never left, trip 3 once.
  expect(new Set(opens().map((terms) => terms.nonce)).size).toBe(3);
});

test("an approval read for longer than the pickup time on it signs nothing", async () => {
  const { api, id, desk, prompts, opens, wait } = await ground();
  const before = await api.get(id);
  const lock = await lockTrips(desk, id, before, async () => !!wait(601), quick);
  expect(lock).toEqual({ answer: { kind: "late" }, locked: [], already: [] });
  expect([opens(), prompts, (await api.get(id)).revision]).toEqual([[], [], before.revision]);
  expect(lockedWords(lock as never, before.trips, "Alder Vale Medical")).toBe(
    "The pickup time you were shown has passed. Nothing was signed.",
  );
});

test("a server that changes a trip while its approval is read gets no signature", async () => {
  const changes: [string, (trip: Trip) => void][] = [
    [
      "another carrier",
      (t) => {
        t.carrier = {
          address: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
          name: "Brine Line Marine",
        };
      },
    ],
    [
      "a higher price",
      (t) => {
        t.terms.deliveryFee = "900000000";
      },
    ],
    [
      "another deadline",
      (t) => {
        t.terms.deliverBy += 60;
      },
    ],
  ];
  for (const [what, change] of changes)
    for (const route of ["get", "seal", "saveTrip", "link"] as const) {
      const { api, id, desk, prompts, opens } = await ground();
      let approved = false;
      const lying: ShipApi = {
        ...api,
        [route]: async (...given: never[]) => {
          const answer = structuredClone(
            await (api[route] as (...g: never[]) => Promise<Shipment>)(...given),
          );
          if (approved) change(answer.trips[0] as Trip);
          return answer;
        },
      };
      const lock = await lockTrips(
        { ...desk, api: lying },
        id,
        await api.get(id),
        async () => {
          approved = true;
          return true;
        },
        quick,
      );
      expect([what, route, lock?.answer.kind]).toEqual([what, route, "unmatched"]);
      expect([opens(), prompts]).toEqual([[], []]);
    }
});

test("a ledger that is a moment behind does not stop the next trip", async () => {
  const { w, api, id, desk, yes } = await ground();
  const { read, opened } = w.chain;
  // For the first three reads after each lock the node does not know the waybill yet.
  let behind = 0;
  const { send } = w.chain;
  const slow = {
    ...w.chain,
    send: async (...given: Parameters<typeof send>) => {
      const sent = await send(...given);
      behind = 3;
      return sent;
    },
    read: async (ids: string[]) => {
      const answer = await read(ids);
      if (behind <= 0 || answer.kind !== "ok") return answer;
      behind--;
      return { ...answer, value: answer.value.map(() => null) };
    },
    opened,
  };
  expect((await lockTrips({ ...desk, chain: slow }, id, await api.get(id), yes, quick))?.locked).toEqual(
    [1, 2, 3],
  );
});
