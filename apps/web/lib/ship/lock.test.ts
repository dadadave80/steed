import { expect, test } from "bun:test";
import type { Shipment, Trip } from "@steed/sdk/shipment-wire";
import type { Waybill } from "@steed/sdk/waybill-types";
import { fakeWorld, silence } from "./fake";
import { type Lock, lockTrips } from "./lock";
import { giveBack, lockedWords, type Office } from "./office";
import { DRAFT, SEATS, START, STOPS, TRIPS } from "./sample";
import type { Seat, ShipApi } from "./types";

type Route = "get" | "seal" | "saveTrip" | "link";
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
  return {
    w,
    api,
    office,
    lying,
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

test("a lock whose answer was lost is read, not sent again", async () => {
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
