// An order whose stops sign with addresses made for it, from the lock to the last proof. What a company uses elsewhere
// stands in none of its calls, and nobody signs for an address that does not check.
import { beforeEach, expect, test } from "bun:test";
import type { Company, Shipment, Trip } from "@steed/sdk/shipment-wire";
import type { Chain } from "@steed/sdk/waybill-types";
import { NOT_THE_PLAN, notesOf, sealedOf } from "../agreed";
import { asking } from "../asking";
import { type Desk, lockTrips } from "../lock";
import { stepOf } from "../next";
import { giveBack, lockedWords, takeBack } from "../office";
import { type LivePlay, makePlay } from "../play";
import { deviceCompany } from "./pretend-device";
import { hiddenOrder } from "./pretend-order";
import type { Looks } from "./ready";
import { readyToLock, readyToPickUp } from "./ready";
import { beforeLock, beforePickup, LOGGER, pressFault } from "./words";

const kept = new Map<string, string>();
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: {
    getItem: (key: string) => kept.get(key) ?? null,
    setItem: (key: string, value: string) => void kept.set(key, value),
    removeItem: (key: string) => void kept.delete(key),
  },
});
beforeEach(() => {
  kept.clear();
  asking.over();
});

type Order = Awaited<ReturnType<typeof hiddenOrder>>;
const COMPANIES = ["shipper", "carrier1", "carrier2", "carrier3", "factory", "hub", "depot", "clinic"];
/** The shipper's desk, with its real look before a lock on this ledger. asks counts who was asked and what came back. */
function deskOf(order: Order, looks: Looks = order.looks) {
  const me = order.seat("shipper");
  const { world } = order;
  const signed: string[] = [];
  const signer = {
    ...me.signer,
    transaction: async (envelope: string) => {
      signed.push("transaction");
      return me.signer.transaction(envelope);
    },
  };
  const runs: ReturnType<Parameters<typeof notesOf>[0]["runs"]> = {};
  const asked: number[][] = [];
  const desk: Desk = {
    me: { ...me, signer },
    api: world.api.as(signer.address),
    chain: world.chain,
    held: (id) => world.kept.shipment(id),
    signed: notesOf({ runs: () => runs, saveRun: (id, run) => void Object.assign(runs, { [id]: run }) }),
    sealed: sealedOf(world.kept),
    ready: (trips, shipment) => {
      asked.push(trips.map(({ position }) => position));
      return readyToLock(trips, shipment, { signer, chain: world.chain }, looks);
    },
  };
  return { desk, asked, signed };
}
const quick = async () => {};
const usuals = (order: Order) => [...order.signs.keys()];

test("a lock looks at the made addresses before its approval and again before its first send", async () => {
  const order = await hiddenOrder();
  const { desk, asked } = deskOf(order);
  const shown = await desk.api.get(order.ref);
  const seen: number[] = [];
  const lock = await lockTrips(
    desk,
    order.ref,
    shown,
    async () => {
      seen.push(asked.length);
      return true;
    },
    quick,
  );
  expect(lock).toEqual({ answer: { kind: "ok", value: null }, locked: [1, 2, 3], already: [] });
  // All that wait before each approval, and the one trip that is sent after it.
  expect(asked).toEqual([[1, 2, 3], [1], [2, 3], [2], [3], [3]]);
  expect(seen).toEqual([1, 3, 5]);
  // The ledger names the made addresses, and the usual ones nowhere.
  const waybills = [...order.world.chain.dump().rows.values()];
  const named = waybills.flatMap(({ terms }) => [terms.giver, terms.receiver]);
  expect(new Set(named)).toEqual(new Set(order.companies.keys()));
  expect(named.some((address) => usuals(order).includes(address))).toBe(false);
});

test("a lock without an approval of its own looks twice too", async () => {
  const order = await hiddenOrder();
  const { desk, asked } = deskOf(order);
  const lock = await lockTrips(desk, order.ref, await desk.api.get(order.ref));
  expect(lock?.locked).toEqual([1, 2, 3]);
  expect(asked).toEqual([
    [1, 2, 3],
    [1, 2, 3],
  ]);
});

const reject = () => Promise.reject(Error("Nobody answered."));
type Trouble = "bad" | "again" | "silent" | "money";
/**
 * What each look can end with, and the company that its words name. hub is at stop 1. A look that breaks off says
 * nothing about one company, so the first one is named.
 */
const troubles: [Trouble, "hub" | "factory", (order: Order) => Partial<Looks>][] = [
  ...(["bad", "again", "silent"] as const).map((kind): (typeof troubles)[number] => [
    kind,
    "hub",
    () => ({
      vouch: async (_, places) => {
        const at = places.find(({ slot }) => slot === "stop:1");
        return at ? { kind, company: at.company } : { kind: "ok" };
      },
    }),
  ]),
  [
    "money",
    "hub",
    ({ signs, seat }) => ({
      short: async (addresses) => {
        const hub = signs.get(seat("hub").signer.address);
        return addresses.filter((address) => address === hub);
      },
    }),
  ],
  ["silent", "factory", () => ({ short: reject })],
  ["silent", "factory", () => ({ vouch: reject })],
];

test("a lock whose stop is not ready signs nothing, sends nothing and says why, at either look", async () => {
  for (const [kind, named, looksOf] of troubles)
    for (const look of [1, 2])
      for (const ask of [undefined, async () => true]) {
        const order = await hiddenOrder();
        const { desk, asked, signed } = deskOf(order);
        const shown = await desk.api.get(order.ref);
        const looks = { ...order.looks, ...looksOf(order) };
        let n = 0;
        const answer = await lockTrips(
          {
            ...desk,
            ready: (trips, shipment) =>
              ++n < look ? desk.ready!(trips, shipment) : readyToLock(trips, shipment, undefined, looks),
          },
          order.ref,
          shown,
          ask,
          quick,
        );
        const words = beforeLock[kind](order.seat(named).name);
        expect(answer).toEqual({ answer: { kind: "unready", words }, locked: [], already: [] });
        expect([asked.length, signed, order.used]).toEqual([look - 1, [], []]);
        expect(lockedWords(answer!, shown.trips, "Alder Vale Medical")).toBe(words.join(" "));
      }
});

test("a desk that brings no look of its own still signs for no address that does not check", async () => {
  const order = await hiddenOrder();
  const { desk, signed } = deskOf(order);
  const get = async (id: string) => {
    const shipment = await desk.api.get(id);
    for (const { company } of shipment.stops) delete company?.statement;
    for (const { giver, receiver } of shipment.trips) {
      delete giver?.statement;
      delete receiver?.statement;
    }
    return shipment;
  };
  const { ready: _, ...plain } = { ...desk, api: { ...desk.api, get } };
  const lock = await lockTrips(plain, order.ref, await get(order.ref));
  const words = beforeLock.bad(order.seat("factory").name);
  expect(lock?.answer).toEqual({ kind: "unready", words });
  expect([signed, order.used]).toEqual([[], []]);
});

test("after a lock of the same press, a stop that is not ready does not say that nothing was signed", async () => {
  const order = await hiddenOrder();
  const { desk } = deskOf(order);
  const shown = await desk.api.get(order.ref);
  const words = beforeLock.money(order.seat("depot").name);
  const lock = await lockTrips(
    {
      ...desk,
      ready: async (trips) =>
        trips.some(({ position }) => position === 1) ? { kind: "ok" } : { kind: "unready", words },
    },
    order.ref,
    shown,
    async () => true,
    quick,
  );
  expect(lock).toEqual({ answer: { kind: "unready", words }, locked: [1], already: [] });
  expect(lockedWords(lock!, shown.trips, "Alder Vale Medical")).toBe(
    `80 XLM is locked in 1 waybill. ${words[0]} Try again in a minute. Nothing more was signed.`,
  );
});

test("a wait for test money that outlasts the pickup time ends the lock before anything is signed", async () => {
  const order = await hiddenOrder();
  const { desk, signed } = deskOf(order);
  let n = 0;
  const lock = await lockTrips(
    {
      ...desk,
      ready: async () => {
        if (++n === 2) order.wait(601);
        return { kind: "ok" };
      },
    },
    order.ref,
    await desk.api.get(order.ref),
  );
  expect(lock?.answer).toEqual({ kind: "late" });
  expect([signed, order.used]).toEqual([[], []]);
});

test("the times of a lock count from after the first look", async () => {
  const order = await hiddenOrder();
  const { desk } = deskOf(order);
  let n = 0;
  await lockTrips(
    {
      ...desk,
      ready: async () => {
        if (++n === 1) order.wait(20);
        return { kind: "ok" };
      },
    },
    order.ref,
    await desk.api.get(order.ref),
  );
  const first = [...order.world.chain.dump().rows.values()][0];
  expect(Number(first?.terms.pickup_by)).toBe(order.now() + 600);
});

test("a lock where every company signs with its usual address asks nobody", async () => {
  const order = await hiddenOrder();
  const never = () => Promise.reject(Error("Nobody is asked."));
  const usual = { address: order.seat("hub").signer.address, name: "Pier 9" };
  const trip = { position: 1, giver: usual, receiver: usual } as Trip;
  const at = { id: order.ref, stops: [] };
  expect(await readyToLock([trip], at, undefined, { vouch: never, short: never })).toEqual({
    kind: "ok",
  });
  expect(await readyToPickUp(trip, at, { vouch: never, short: never })).toEqual({ kind: "ok" });
});

test("an address that only the plan's stop says is made for the order is looked at too", async () => {
  const order = await hiddenOrder();
  const [made] = order.companies.values();
  const seen: unknown[] = [];
  const looks: Looks = {
    vouch: async (_, places) => {
      seen.push(places);
      return { kind: "ok" };
    },
    short: async (addresses) => {
      seen.push(addresses);
      return [];
    },
  };
  const bare = { address: made!.address, name: made!.name };
  const trip = { position: 1, giver: bare, receiver: null } as Trip;
  const stops = [{ position: 0, name: "", place: "", company: made! }];
  await readyToLock([trip], { id: order.ref, stops }, undefined, looks);
  expect(seen).toEqual([[{ slot: "stop:0", company: made }], [made!.address]]);
});

test("a made address at a carrier's place is refused, whatever was signed for it", async () => {
  // Only a stop signs with another address than its own. A carrier is paid, so its address has to be its company's.
  const order = await hiddenOrder();
  const { desk, signed } = deskOf(order);
  const shown = await desk.api.get(order.ref);
  const [made] = order.companies.values();
  const carrier = { ...made!, name: "Brine Line Marine" };
  const trip: Trip = { ...shown.trips[0]!, carrier, giver: null, receiver: null };
  const at = { id: order.ref, stops: [] };
  expect(await readyToLock([trip], at, undefined, order.looks)).toEqual({
    kind: "unready",
    words: beforeLock.bad("Brine Line Marine"),
  });
  expect(await readyToPickUp(trip, at, order.looks)).toEqual({
    kind: "unready",
    words: beforePickup.bad("Brine Line Marine"),
  });

  const lie = <T extends Shipment>(shipment: T): T => {
    const first = shipment.trips[0]?.carrier;
    if (first) Object.assign(first, { usual: order.seat("carrier2").signer.address });
    return shipment;
  };
  const get = async (id: string) => lie(await desk.api.get(id));
  const lying = { ...desk, api: { ...desk.api, get } };
  // It turns up after the press, or it was on the screen already.
  const late = await lockTrips(lying, order.ref, shown);
  expect(late?.answer).toEqual({ kind: "unmatched", with: "plan" });
  const lock = await lockTrips(lying, order.ref, await get(order.ref));
  expect(lock?.answer).toEqual({ kind: "unready", words: beforeLock.bad("Brine Line Marine") });
  expect([signed, order.used]).toEqual([[], []]);
});

/** What a server can change about the company at stop 1 without changing the address that signs. */
const otherNames: [string, (order: Order, company: Company) => Company][] = [
  ["another name", (_, c) => ({ ...c, name: "Harbour Cold Store" })],
  ["another company", (order, c) => ({ ...c, usual: order.seat("depot").signer.address })],
  ["no company behind it", (_, { usual: _u, statement: _s, ...c }) => c],
  ["no statement", (_, { statement: _s, ...c }) => c],
  [
    "the company of stop 2",
    (order, c) => ({ ...[...order.companies.values()][2]!, address: c.address }),
  ],
];
/** The shipment as a server shows it that says something else about the company at stop 1. */
function renamed<T extends Shipment>(order: Order, shipment: T, by: (typeof otherNames)[number][1]): T {
  const hub = order.signs.get(order.seat("hub").signer.address);
  return JSON.parse(JSON.stringify(shipment), (key, part) =>
    ["company", "giver", "receiver"].includes(key) && part?.address === hub ? by(order, part) : part,
  );
}

test("a lock signs nothing when the answer names another company than the plan on the screen", async () => {
  // The answer changes at the press, after the approval, or the screen was the one that was wrong.
  for (const [, by] of otherNames)
    for (const from of [1, 2, 0]) {
      const order = await hiddenOrder();
      const { desk, signed } = deskOf(order);
      const shown = await desk.api.get(order.ref);
      let reads = 0;
      const get = async (id: string) => {
        const answer = await desk.api.get(id);
        return from && ++reads >= from ? renamed(order, answer, by) : answer;
      };
      const lock = await lockTrips(
        { ...desk, api: { ...desk.api, get } },
        order.ref,
        from ? shown : renamed(order, shown, by),
        async () => true,
        quick,
      );
      expect(lock?.answer).toEqual({ kind: "unmatched", with: "plan" });
      expect([signed, order.used]).toEqual([[], []]);
    }
});

test("a trip and its stop that say two things about one address are both held to what was signed", async () => {
  const order = await hiddenOrder();
  const [made] = order.companies.values();
  const { usual: _u, statement: _s, ...bare } = made!;
  const shown = await deskOf(order).desk.api.get(order.ref);
  const trip: Trip = { ...shown.trips[0]!, carrier: null, receiver: null };
  const places = (giver: Company, company: Company) =>
    readyToLock(
      [{ ...trip, giver }],
      { id: order.ref, stops: [{ position: 0, name: "", place: "", company }] },
      undefined,
      order.looks,
    );
  expect(await places(made!, made!)).toEqual({ kind: "ok" });
  expect(await places(bare, made!)).toEqual({ kind: "ok" });
  expect(await places({ ...bare, name: null }, made!)).toEqual({ kind: "ok" });
  for (const wrong of [
    { ...made!, name: "Harbour Cold Store" },
    { ...bare, name: "Harbour Cold Store" },
    { ...made!, usual: order.seat("depot").signer.address },
  ])
    for (const answer of [places(wrong, made!), places(made!, wrong)])
      expect((await answer).kind).toBe("unready");
});

/** The play of this order on a browser that holds these companies. */
async function play(order: Order, keys: readonly string[] = COMPANIES, looks = order.looks) {
  const engine = makePlay(Object.assign(order.playing(keys), { looks }), order.ref);
  await engine.ready;
  return {
    engine,
    now: () => engine.get(),
    press: (...given: Parameters<ReturnType<typeof engine.get>["press"]>) =>
      engine.get().press(...given),
  };
}
const good = { kind: "ok", value: null } as const;
const statuses = ({ trips }: Shipment) => trips.map(({ status }) => status);

test("a whole order is played with made addresses, and no company's usual one stands in a call of its stop", async () => {
  const order = await hiddenOrder();
  const { press, now } = await play(order);
  expect(await press("lock", 1)).toEqual(good);
  for (const position of [1, 2, 3]) {
    expect(await press("pickup", position)).toEqual(good);
    order.wait(60);
    expect(await press("deliver", position)).toEqual(good);
    expect(await press("prove", position)).toEqual(good);
  }
  expect(statuses(now().shipment)).toEqual(["cold", "cold", "cold"]);
  const made = [...order.companies.keys()];
  const carriers = ["carrier1", "carrier2", "carrier3"].map((key) => order.seat(key).signer.address);
  expect(order.used.filter(({ kind }) => kind === "pickup").map(({ by }) => by)).toEqual(
    [0, 1, 2].map((n) => [carriers[n]!, made[n]!]),
  );
  expect(order.used.filter(({ kind }) => kind === "deliver").map(({ by }) => by)).toEqual(
    [1, 2, 3].map((n) => [made[n]!]),
  );
  expect(order.used.flatMap(({ by }) => by).some((address) => usuals(order).includes(address))).toBe(
    false,
  );
});

test("the page acts as the stop's made address, and knows the stop as its own", async () => {
  const order = await hiddenOrder();
  await (await play(order)).press("lock", 1);
  const { now } = await play(order, ["hub"]);
  const { me, shipment } = now();
  expect(me.signer.address).toBe(order.signs.get(order.seat("hub").signer.address) as string);
  expect(me.usual?.signer.address).toBe(order.seat("hub").signer.address);
  expect(shipment.me).toBe(me.signer.address);
});

test("before a pickup the carrier signs for no address that does not check, in all three ways", async () => {
  for (const [kind, named, looksOf] of troubles) {
    const order = await hiddenOrder();
    await (await play(order)).press("lock", 1);
    order.used.length = 0;
    const looks = { ...order.looks, ...looksOf(order) };
    const words = beforePickup[kind](order.seat(named).name).join(" ");
    const said = (at: Awaited<ReturnType<typeof play>>) => [at.now().done, at.now().wrong];

    const both = await play(order, ["carrier1", "factory"], looks);
    expect((await both.press("pickup", 1)).kind).toBe("failed");
    expect(said(both)).toEqual([words, true]);

    const alone = await play(order, ["carrier1"], looks);
    expect((await alone.now().half.sign(1)).kind).toBe("failed");
    expect(said(alone)).toEqual([words, true]);
    expect(order.used).toEqual([]);

    // The giver looks at nobody: it is the carrier who takes the box.
    const giver = await play(order, ["factory"], looks);
    const half = await giver.now().half.sign(1);
    if (half.kind !== "ok") throw Error("The giver could not sign.");
    order.used.length = 0;
    expect((await alone.now().half.finish(1, half.value.hash)).kind).toBe("failed");
    expect(said(alone)).toEqual([words, true]);
    expect(order.used).toEqual([]);
    // Nothing was signed, so its logger is not on.
    const id = alone.now().shipment.trips[0]?.waybillId as string;
    expect(order.world.kept.run(id)?.on ?? false).toBe(false);
  }
});

test("a carrier takes no box when the answer names another company than its screen, in all three ways", async () => {
  for (const [, by] of otherNames) {
    const order = await hiddenOrder();
    await (await play(order)).press("lock", 1);
    let lies = false;
    const page = async (...keys: string[]) => {
      const world = order.playing(keys);
      const { api } = world;
      const engine = makePlay(
        {
          ...world,
          api: (seat) => ({
            ...api(seat),
            get: async (id) => {
              const answer = await api(seat).get(id);
              return lies ? renamed(order, answer, by) : answer;
            },
          }),
        },
        order.ref,
      );
      await engine.ready;
      return engine;
    };
    const giver = await play(order, ["factory"]);
    const half = await giver.now().half.sign(1);
    if (half.kind !== "ok") throw Error("The giver could not sign.");
    order.used.length = 0;
    for (const [keys, press] of [
      [["carrier1", "factory"], (at) => at.press("pickup", 1)],
      [["carrier1"], (at) => at.half.sign(1)],
      [["carrier1"], (at) => at.half.finish(1, half.value.hash)],
    ] as [string[], (at: LivePlay) => Promise<{ kind: string }>][]) {
      lies = false;
      const engine = await page(...keys);
      const screen = engine.get();
      lies = true;
      // The page reads the server again now and then. Here its answer lands under the press.
      const [, answer] = await Promise.all([screen.refresh(), press(screen)]);
      expect(answer.kind).toBe("failed");
      expect([engine.get().done, engine.get().wrong]).toEqual([NOT_THE_PLAN, true]);
      expect(order.used).toEqual([]);
    }
  }
});

test("two devices sign one pickup, and the giver's half is by its made address", async () => {
  const order = await hiddenOrder();
  await (await play(order)).press("lock", 1);
  order.used.length = 0;
  const giver = await play(order, ["factory"]);
  const half = await giver.now().half.sign(1);
  if (half.kind !== "ok") throw Error("The giver could not sign.");
  const carrier = await play(order, ["carrier1"]);
  expect(await carrier.now().half.finish(1, half.value.hash)).toEqual(good);
  const [factory] = order.companies.keys();
  expect(order.used).toEqual([
    { kind: "half", by: [factory!] },
    { kind: "pickup", by: [order.seat("carrier1").signer.address, factory!] },
  ]);
});

test("a stop with a passkey is asked once for a press, and a closed prompt sends nothing and says so", async () => {
  const device = { ...(await deviceCompany()), at: "hub" };
  const order = await hiddenOrder(device);
  await (await play(order)).press("lock", 1);
  await (await play(order)).press("pickup", 1);
  order.wait(60);
  const { own } = device;
  const about: unknown[] = [];
  const stop = asking.watch(() => about.push(asking.now()));
  own.asked.length = order.used.length = 0;

  const hub = await play(order, ["hub"]);
  device.device.cancel = true;
  expect((await hub.press("deliver", 1)).kind).toBe("failed");
  expect([hub.now().done, hub.now().wrong]).toEqual([pressFault.closed.join(" "), true]);
  expect(order.used).toEqual([]);
  device.device.cancel = false;

  const id = hub.now().shipment.trips[0]?.waybillId as string;
  own.asked.length = about.length = 0;
  expect(await hub.press("deliver", 1)).toEqual(good);
  expect(own.asked.length).toBe(1);
  expect(about[0]).toEqual({ step: "device", act: { kind: "deliver", id } });
  const made = order.signs.get(device.address) as string;
  expect(order.used).toEqual([{ kind: "deliver", by: [made] }]);

  // The next box leaves this stop: its half of the pickup takes one prompt as well.
  own.asked.length = order.used.length = 0;
  expect((await hub.now().half.sign(2)).kind).toBe("ok");
  expect(own.asked.length).toBe(1);
  expect(order.used).toEqual([{ kind: "half", by: [made] }]);
  stop();
});

test("a closed prompt at a pickup takes back the note that the logger is on", async () => {
  const device = { ...(await deviceCompany()), at: "factory" };
  const order = await hiddenOrder(device);
  await (await play(order)).press("lock", 1);
  order.used.length = 0;
  const door = await play(order, ["carrier1", "factory"]);
  device.device.cancel = true;
  expect((await door.press("pickup", 1)).kind).toBe("failed");
  expect(door.now().done).toBe(pressFault.closed.join(" "));
  const id = door.now().shipment.trips[0]?.waybillId as string;
  expect([order.used, order.world.kept.run(id)?.on ?? false]).toEqual([[], false]);
});

test("the page does not play a trip by itself when a stop's address opens with a passkey", async () => {
  const device = { ...(await deviceCompany()), at: "hub" };
  const order = await hiddenOrder(device);
  kept.set(
    "steed.ship.1",
    JSON.stringify({ companies: [], shipments: {}, runs: {}, wallet: { address: device.address } }),
  );
  const { press, now } = await play(order);
  await press("lock", 1);
  order.used.length = 0;
  device.own.asked.length = 0;
  await now().playItself(1);
  expect([order.used, device.own.asked, now().pagePlayed]).toEqual([[], [], []]);
});

test("a stop takes late money back with its made address, from the trip and from the order's page", async () => {
  const order = await hiddenOrder();
  await (await play(order)).press("lock", 1);
  order.wait(700);
  order.used.length = 0;
  const factory = await play(order, ["factory"]);
  expect(await factory.press("refund", 1)).toEqual(good);
  const [made] = order.companies.keys();
  expect(order.used).toEqual([{ kind: "refund", by: [made!] }]);

  // The order's page reads the browser's own book.
  order.wait(1000);
  order.used.length = 0;
  const depot = order.seat("depot");
  kept.set("steed.ship.private.1", JSON.stringify(order.shelf.book()));
  kept.set(
    "steed.ship.1",
    JSON.stringify({ companies: [{ seat: depot.n, secret: order.shelf.secret(depot.signer.address) }] }),
  );
  const shipment = await order.world.api.as(depot.signer.address).get(order.ref);
  const trip = shipment.trips.find(({ position }) => position === 2) as Trip;
  const { answer } = await takeBack(
    {
      chain: order.world.chain,
      me: depot,
      held: () => undefined,
      signed: notesOf({ runs: () => ({}), saveRun: () => {} }),
    },
    order.ref,
    shipment,
    trip,
  );
  expect(answer.kind).toBe("ok");
  expect(order.used).toEqual([
    { kind: "refund", by: [order.signs.get(depot.signer.address) as string] },
  ]);
});

test("money that a stop's address cannot open for stays, and the order's page says why", async () => {
  const device = { ...(await deviceCompany()), at: "factory" };
  const order = await hiddenOrder(device);
  await (await play(order)).press("lock", 1);
  order.wait(700);
  order.used.length = 0;
  // This browser has the place in its book, and no passkey at all.
  kept.set("steed.ship.private.1", JSON.stringify(order.shelf.book()));
  const factory = order.seat("factory");
  const shipment = await order.world.api.as(factory.signer.address).get(order.ref);
  const signed = notesOf({ runs: () => ({}), saveRun: () => {} });
  const office = { chain: order.world.chain, me: { ...factory }, held: () => undefined, signed };
  expect(await giveBack(office, order.ref, shipment, shipment.trips[0]!)).toEqual({
    words: pressFault.unable.join(" "),
    back: false,
    over: false,
  });
  expect(order.used).toEqual([]);
});

test("a private order hands out no logger link, and its carrier reads the words for one", async () => {
  const order = await hiddenOrder();
  const { press, now } = await play(order);
  await press("lock", 1);
  expect(now().logger.hand(1)).toBeNull();
  // Nor where the carrier is on another device, which is where an older order has one.
  expect((await play(order, ["shipper"])).now().logger.hand(1)).toBeNull();
  // Another browser of the carrier's, with no key for the logger.
  const world = Object.assign(order.playing(["carrier1", "hub"]), {
    kept: { ...order.world.kept, shipment: () => undefined, seed: () => undefined },
  });
  const engine = makePlay(world, order.ref);
  await engine.ready;
  await engine.get().press("pickup", 1);
  expect(engine.get().logger.keys[1]).toBe("none");
  const wrong = Object.assign(order.playing(["carrier1", "factory"]), {
    kept: { ...order.world.kept, shipment: () => undefined, seed: () => "ee".repeat(32) },
  });
  const other = makePlay(wrong, order.ref);
  await other.ready;
  expect((await other.get().press("pickup", 1)).kind).toBe("failed");
  expect(other.get().done).toBe(
    `${LOGGER.wrong("Alder Vale Medical")} Nothing was signed and nothing was sent.`,
  );
});

test("a list says that the next step is this company's own, by the address it signs this order with", async () => {
  const order = await hiddenOrder();
  await (await play(order)).press("lock", 1);
  await (await play(order)).press("pickup", 1);
  const hub = order.seat("hub");
  kept.set("steed.ship.private.1", JSON.stringify(order.shelf.book()));
  const seats = [order.seat("shipper"), hub];
  const shipment = await order.world.api.as(hub.signer.address).get(order.ref);
  const now = order.now();
  expect(shipment.trips[0]?.status).toBe("moving");
  const own = stepOf([shipment], now, hub.signer.address, seats);
  expect([own?.mine, own?.press]).toEqual([
    true,
    { label: "Sign for the box", href: `/shipments/${order.ref}/trips/1/sign` },
  ]);
  // The shipper of the demo steps into the stop's seat. A browser without that company gets no button.
  const whole = await order.world.api.as(order.seat("shipper").signer.address).get(order.ref);
  const other = stepOf([whole], now, order.seat("shipper").signer.address, seats);
  expect([other?.mine, other?.press]).toEqual([
    false,
    { label: `Go on as ${hub.name}`, href: `/shipments/${order.ref}/trips/1/sign?seat=${hub.n}` },
  ]);
  expect(stepOf([whole], now, order.seat("shipper").signer.address, [])?.press).toBeNull();
});

test("once a trip is locked, another address at the first or the last stop stops every later lock", async () => {
  // The two ends are in the shipment's id, and this browser keeps the id of its first lock. It asks no server about it.
  for (const [position, stopped] of [
    [0, true],
    [3, true],
    [2, false],
  ] as const) {
    const order = await hiddenOrder();
    const { desk, signed } = deskOf(order);
    let yes = 0;
    const shown = await desk.api.get(order.ref);
    const one = await lockTrips(desk, order.ref, shown, async () => ++yes === 1, quick);
    expect(one).toEqual({ answer: { kind: "closed" }, locked: [1], already: [] });
    // Its company accepts anew, and the server lets the other address through.
    const row = order.world.api.dump().rows.find(({ id }) => id === order.ref);
    const stop = row!.stops[position]!;
    const { usual } = order.companies.get(stop.company as string)!;
    stop.company = usual as string;
    signed.length = order.used.length = 0;
    const again = await lockTrips(desk, order.ref, await desk.api.get(order.ref), undefined, quick);
    if (stopped) {
      expect(again?.answer).toEqual({ kind: "unmatched", with: "sealed" });
      expect([signed, order.used]).toEqual([[], []]);
    } else expect(again?.locked).toEqual([2, 3]);
  }
});

test("another device of the shipper takes money back from an order it cannot open, and locks nothing", async () => {
  const order = await hiddenOrder();
  await (await play(order)).press("lock", 1);
  order.wait(700);
  const { desk } = deskOf(order);
  const { orderFile, key, invites, log, ...whole } = await desk.api.get(order.ref);
  expect([orderFile, key, invites, log].every(Boolean)).toBe(true);
  const bare = ({ address }: { address: string }) => ({ address, name: null });
  const closed: Shipment = {
    ...whole,
    privacy: "closed",
    shipmentId: null,
    number: "",
    goods: [],
    stops: [],
    shipper: bare(whole.shipper),
    trips: whole.trips.map((t) => ({
      ...t,
      carrier: t.carrier && bare(t.carrier),
      giver: t.giver && bare(t.giver),
      receiver: t.receiver && bare(t.receiver),
    })),
  };
  // Nothing of the order is in this browser, and the node no longer finds the shipper's locks.
  const opened: Chain["opened"] = async () => ({ kind: "ok", value: { ids: [], complete: true } });
  const chain = { ...order.world.chain, opened };
  const empty = notesOf({ runs: () => ({}), saveRun: () => {} });
  const device = { chain, me: order.seat("shipper"), held: () => undefined, signed: empty };
  order.used.length = 0;
  const { answer, money } = await takeBack(device, order.ref, closed, closed.trips[0]!);
  expect([answer.kind, money]).toEqual(["ok", 800_000_000n]);
  expect(order.used).toEqual([{ kind: "refund", by: [order.seat("shipper").signer.address] }]);
  // A trip that is not late yet stays, and another waybill than the page's is not signed for.
  order.used.length = 0;
  const other = { ...closed.trips[1]!, waybillId: closed.trips[2]!.waybillId };
  expect((await takeBack(device, order.ref, closed, other)).answer).toEqual({ kind: "unmatched" });
  expect(order.used).toEqual([]);

  // Closed, or with the text that a server or the full link gives it: this browser did not write the order.
  for (const [shown, why] of [
    [closed, "plan"],
    [{ ...whole, orderFile, key }, "order"],
  ] as const) {
    const lock = await lockTrips({ ...desk, ...device }, order.ref, shown);
    expect(lock?.answer).toEqual({ kind: "unmatched", with: why });
  }
  expect(order.used).toEqual([]);
});
