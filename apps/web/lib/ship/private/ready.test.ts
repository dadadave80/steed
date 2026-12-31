// Nobody signs for an address made for an order that does not check, whatever this build offers itself: another version
// of the shipper's page may write one into any order. The stops here sign with real made addresses and real statements.
import { beforeEach, expect, test } from "bun:test";
import { orderHash, shipmentId } from "@steed/sdk/shipment";
import type { Company, Shipment, Trip } from "@steed/sdk/shipment-wire";
import { stopAddressText } from "@steed/sdk/stop-address";
import type { Chain } from "@steed/sdk/waybill-types";
import { NOT_THE_PLAN, notesOf, sealedOf } from "../agreed";
import { fakeSigner, fakeWorld, playWorld, type World } from "../fake";
import { type Desk, lockTrips } from "../lock";
import { lockedWords } from "../office";
import { type LivePlay, makePlay } from "../play";
import { DRAFT, SEATS, START, STOPS } from "../sample";
import type { Seat } from "../types";
import { short } from "./fund";
import { type Looks, madeAt, readyToLock, readyToPickUp } from "./ready";
import { vouch } from "./vouch";
import { beforeLock, beforePickup } from "./words";

const kept = new Map<string, string>();
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: {
    getItem: (key: string) => kept.get(key) ?? null,
    setItem: (key: string, value: string) => void kept.set(key, value),
    removeItem: (key: string) => void kept.delete(key),
  },
});
beforeEach(() => kept.clear());

const FIVE = 50_000_000n;
/** The sample's order as a private one, whose four stops sign with addresses made for it. older: with their own. */
async function madeOrder({ older = false } = {}) {
  let now = START;
  const usual = new Map(
    SEATS.map(({ key, n }) => [key, fakeSigner((0x60 + n).toString(16).repeat(32))]),
  );
  const made = new Map(
    STOPS.map(({ company }, n) => [company, fakeSigner((0x70 + n).toString(16).repeat(32))]),
  );
  const own = await fakeWorld(
    () => now,
    {},
    SEATS.map(({ n, name, short, what, key }) => ({ n, name, short, what, signer: usual.get(key)! })),
  );
  const id = older ? own.id : `p${"5e".repeat(16)}`;
  const { rows, names } = own.api.dump();
  const row = rows.find((one) => one.id === own.id);
  if (!row) throw Error("The sample has no order.");
  row.id = id;
  /** What the pages know of each made address. */
  const companies = new Map<string, Company>();
  const seat = (key: string): Seat => {
    const at = own.seats[SEATS.findIndex((s) => s.key === key)] as Seat;
    const signer = older ? undefined : made.get(key as never);
    return signer ? { ...at, signer } : at;
  };
  if (!older)
    for (const { position, company } of STOPS) {
      const [stop, owner, signer] = [row.stops[position]!, usual.get(company)!, made.get(company)!];
      const { name } = seat(company);
      const said = { round: 1, company: owner.address, name, address: signer.address };
      const text = stopAddressText({ ref: id, slot: `stop:${position}` }, said);
      const statement = {
        ...said,
        byCompany: await owner.message(text),
        byAddress: await signer.message(text),
      };
      stop.company = signer.address;
      names.set(signer.address, name);
      own.chain.fund(signer.address, FIVE);
      companies.set(signer.address, { address: signer.address, name, usual: owner.address, statement });
    }
  row.shipmentId = shipmentId({
    key: own.key,
    sponsor: seat("shipper").signer.address,
    origin: row.stops[0]?.company ?? "",
    destination: row.stops.at(-1)?.company ?? "",
    orderHash: orderHash(new TextEncoder().encode(DRAFT.orderFile)),
  });
  own.kept.saveShipment(id, { key: own.key, box: own.box, order: DRAFT.orderFile });
  const dressed = <T>(value: T): T =>
    JSON.parse(JSON.stringify(value), (_, part) => companies.get(part?.address) ?? part);
  /** Whose keys each call to the ledger was given, in order. */
  const used: { kind: string; by: string[] }[] = [];
  const { send, half } = own.chain;
  const chain = {
    ...own.chain,
    send: ((act, by) => {
      used.push({ kind: act.kind, by: [by.payer, ...by.signers].map((s) => s.address) });
      return send(act, by);
    }) as Chain["send"],
    half: ((act, signer) => {
      used.push({ kind: "half", by: [signer.address] });
      return half(act, signer);
    }) as Chain["half"],
  };
  const world: World = { ...own, chain, id };
  const looks: Looks = {
    vouch: (at, places) => vouch(at, places, async () => "yes"),
    short: (addresses, payer) =>
      short(addresses, payer, {
        balanceOf: async (address) => own.chain.balance(address) || null,
        askFaucet: () => Promise.reject(Error("There is no faucet here.")),
        wait: async () => {},
      }),
  };
  /** What the server answers. A test may lie in it. */
  const server = { says: (shipment: Shipment): Shipment => shipment };
  /** The server as a company asks it. Each answer shows whose address each made one is. */
  const api = (address: string) =>
    new Proxy(own.api.as(address), {
      get(real, name) {
        const call = Reflect.get(real, name);
        return async (...given: unknown[]) => {
          const answer = await call(...given);
          return answer?.trips ? server.says(dressed(answer)) : answer;
        };
      },
    });
  return {
    ...{ id, world, seat, companies, looks, used, server, names },
    get: (key: string) => api(seat(key).signer.address).get(id),
    /** A page of a browser that holds these companies. */
    async page(keys: readonly string[], by: Looks | undefined = looks) {
      const play = playWorld({ ...world, seats: keys.map(seat) });
      const engine = makePlay({ ...play, api: (at) => api(at.signer.address), looks: by }, id);
      await engine.ready;
      return engine;
    },
    /** The shipper's desk. signed: what its key was asked for. */
    desk(by = looks) {
      const signed: string[] = [];
      const me = seat("shipper");
      const signer = {
        ...me.signer,
        transaction: async (envelope: string) => {
          signed.push("transaction");
          return me.signer.transaction(envelope);
        },
      };
      const runs: ReturnType<Parameters<typeof notesOf>[0]["runs"]> = {};
      const desk: Desk = {
        me: { ...me, signer },
        api: api(signer.address),
        chain,
        held: (at) => world.kept.shipment(at),
        signed: notesOf({
          runs: () => runs,
          saveRun: (at, run) => void Object.assign(runs, { [at]: run }),
        }),
        sealed: sealedOf(world.kept),
        ready: (trips, shipment) => readyToLock(trips, shipment, undefined, by),
      };
      return { desk, signed };
    },
    wait: (secs: number) => (now += secs),
  };
}
type Order = Awaited<ReturnType<typeof madeOrder>>;
const EVERYBODY = SEATS.map(({ key }) => key);
const locked = async (order: Order) => {
  const engine = await order.page(EVERYBODY);
  expect((await engine.get().press("lock", 1)).kind).toBe("ok");
  order.used.length = 0;
};
const quick = async () => {};

type Trouble = "bad" | "again" | "silent" | "money";
const nobody = () => Promise.reject(Error("Nobody answered."));
/** What a look can end with, and whom its words name. hub is at stop 1. One that breaks off names the first company. */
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
    ({ seat }) => ({
      short: async (addresses) => addresses.filter((at) => at === seat("hub").signer.address),
    }),
  ],
  ["silent", "factory", () => ({ short: nobody })],
  ["silent", "factory", () => ({ vouch: nobody })],
];

test("the pretend order stands: with addresses that check, it is locked, picked up and signed for", async () => {
  const order = await madeOrder();
  const engine = await order.page(EVERYBODY);
  for (const press of ["lock", "pickup", "deliver"] as const) {
    expect((await engine.get().press(press, 1)).kind).toBe("ok");
    order.wait(60);
  }
  const [factory, hub] = order.companies.keys();
  const boats = order.seat("carrier1").signer.address;
  expect(order.used.slice(-2)).toEqual([
    { kind: "pickup", by: [boats, factory!] },
    { kind: "deliver", by: [hub!] },
  ]);
});

test("a lock signs nothing and sends nothing while a stop's address does not check, and says why", async () => {
  for (const [kind, named, looksOf] of troubles)
    for (const ask of [undefined, async () => true]) {
      const order = await madeOrder();
      const { desk, signed } = order.desk({ ...order.looks, ...looksOf(order) });
      const shown = await order.get("shipper");
      const answer = await lockTrips(desk, order.id, shown, ask, quick);
      const words = beforeLock[kind](order.seat(named).name);
      expect(answer).toEqual({ answer: { kind: "unready", words }, locked: [], already: [] });
      expect(lockedWords(answer!, shown.trips, "Alder Vale")).toBe(words.join(" "));
      expect([signed, order.used]).toEqual([[], []]);
    }
});

test("an address that stops checking while the approval is read ends the lock before anything is signed", async () => {
  const order = await madeOrder();
  const { desk, signed } = order.desk();
  let asks = 0;
  const words = beforeLock.again("Pier 9");
  const lock = await lockTrips(
    { ...desk, ready: async () => (++asks === 1 ? { kind: "ok" } : { kind: "unready", words }) },
    order.id,
    await order.get("shipper"),
    async () => true,
    quick,
  );
  expect(lock?.answer).toEqual({ kind: "unready", words });
  expect([asks, signed, order.used]).toEqual([2, [], []]);
});

test("the trip page's own lock looks too", async () => {
  for (const [kind, named, looksOf] of troubles) {
    const order = await madeOrder();
    const engine = await order.page(EVERYBODY, { ...order.looks, ...looksOf(order) });
    expect((await engine.get().press("lock", 1)).kind).toBe("failed");
    expect([engine.get().done, engine.get().wrong]).toEqual([
      beforeLock[kind](order.seat(named).name).join(" "),
      true,
    ]);
    expect(order.used).toEqual([]);
  }
});

test("a desk that brings no look of its own still signs for no address that does not check", async () => {
  const order = await madeOrder();
  order.server.says = (shipment) => {
    for (const { company } of shipment.stops) delete company?.statement;
    for (const { giver, receiver } of shipment.trips)
      for (const c of [giver, receiver]) delete c?.statement;
    return shipment;
  };
  const { desk, signed } = order.desk();
  const { ready: _, ...plain } = desk;
  const lock = await lockTrips(plain, order.id, await order.get("shipper"));
  expect(lock?.answer).toEqual({ kind: "unready", words: beforeLock.bad(order.seat("factory").name) });
  expect([signed, order.used]).toEqual([[], []]);
});

/** The three ways to sign a pickup as the carrier. */
const ways = (half: string): [string[], (at: LivePlay) => Promise<{ kind: string }>][] => [
  [["carrier1", "factory"], (at) => at.press("pickup", 1)],
  [["carrier1"], (at) => at.half.sign(1)],
  [["carrier1"], (at) => at.half.finish(1, half)],
];
async function halfOf(order: Order) {
  const half = await (await order.page(["factory"])).get().half.sign(1);
  if (half.kind !== "ok") throw Error("The giver could not sign.");
  order.used.length = 0;
  return half.value.hash;
}

test("before a pickup the carrier signs for no address that does not check, in all three ways", async () => {
  for (const [kind, named, looksOf] of troubles) {
    const order = await madeOrder();
    await locked(order);
    for (const [keys, press] of ways(await halfOf(order))) {
      const engine = await order.page(keys, { ...order.looks, ...looksOf(order) });
      expect((await press(engine.get())).kind).toBe("failed");
      const words = beforePickup[kind](order.seat(named).name).join(" ");
      expect([engine.get().done, engine.get().wrong]).toEqual([words, true]);
      expect(order.used).toEqual([]);
      // Nothing was signed, so its logger is not on.
      const waybill = engine.get().shipment.trips[0]?.waybillId as string;
      expect(order.world.kept.run(waybill)?.on ?? false).toBe(false);
    }
  }
});

/** What a server can change about the company at stop 1 without changing the address that signs. */
const changes: [string, (order: Order, company: Company) => Company][] = [
  ["another name", (_, c) => ({ ...c, name: "Harbour Cold Store" })],
  ["another company", (order, c) => ({ ...c, usual: order.seat("carrier3").signer.address })],
  ["no company behind it", (_, { usual: _u, statement: _s, ...c }) => c],
  ["no statement", (_, { statement: _s, ...c }) => c],
  ["another signature", (_, c) => ({ ...c, statement: { ...c.statement!, byAddress: "AAAA" } })],
  [
    "the company of stop 2",
    (order, c) => ({ ...[...order.companies.values()][2]!, address: c.address }),
  ],
];
const changed = (order: Order, by: (typeof changes)[number][1]) => (shipment: Shipment) => {
  const hub = order.seat("hub").signer.address;
  return JSON.parse(JSON.stringify(shipment), (key, part) =>
    ["company", "giver", "receiver"].includes(key) && part?.address === hub ? by(order, part) : part,
  ) as Shipment;
};

test("a lock signs nothing when the answer names another company than the plan on the screen", async () => {
  // Either way round: a changed answer comes after an honest screen, or an honest answer after a changed screen.
  for (const [, by] of changes)
    for (const screenLies of [false, true]) {
      const order = await madeOrder();
      const { desk, signed } = order.desk();
      const lie = changed(order, by);
      const honest = await order.get("shipper");
      if (!screenLies) order.server.says = lie;
      const lock = await lockTrips(
        desk,
        order.id,
        screenLies ? lie(honest) : honest,
        async () => true,
        quick,
      );
      expect(lock?.answer).toEqual({ kind: "unmatched", with: "plan" });
      expect([signed, order.used]).toEqual([[], []]);
    }
});

test("two stops whose companies were swapped in the answer end the lock", async () => {
  const order = await madeOrder();
  const { desk, signed } = order.desk();
  const shown = await order.get("shipper");
  const [, hub, depot] = [...order.companies.values()];
  order.server.says = (shipment) =>
    JSON.parse(JSON.stringify(shipment), (key, part) => {
      if (!["company", "giver", "receiver"].includes(key)) return part;
      if (part?.address === hub!.address) return { ...depot!, address: hub!.address };
      return part?.address === depot!.address ? { ...hub!, address: depot!.address } : part;
    });
  const lock = await lockTrips(desk, order.id, shown);
  expect(lock?.answer).toEqual({ kind: "unmatched", with: "plan" });
  expect([signed, order.used]).toEqual([[], []]);
});

test("a carrier takes no box when the answer names another company than its screen, in all three ways", async () => {
  for (const [, by] of changes) {
    const order = await madeOrder();
    await locked(order);
    for (const [keys, press] of ways(await halfOf(order))) {
      order.server.says = (shipment) => shipment;
      const engine = await order.page(keys);
      const screen = engine.get();
      order.server.says = changed(order, by);
      // The page reads the server again now and then. Here its answer lands under the press.
      const [, answer] = await Promise.all([screen.refresh(), press(screen)]);
      expect(answer.kind).toBe("failed");
      expect([engine.get().done, engine.get().wrong]).toEqual([NOT_THE_PLAN, true]);
      expect(order.used).toEqual([]);
    }
  }
});

test("an older order whose company changed its name in between is still locked and picked up", async () => {
  const order = await madeOrder({ older: true });
  const hub = order.seat("hub").signer.address;
  const page = await order.page(EVERYBODY);
  for (const [press, name] of [
    ["lock", "Pier Nine"],
    ["pickup", "Pier 9 again"],
  ] as const) {
    const screen = page.get();
    order.names.set(hub, name);
    const [, answer] = await Promise.all([screen.refresh(), screen.press(press, 1)]);
    expect([answer.kind, page.get().wrong]).toEqual(["ok", false]);
  }
  expect(page.get().shipment.stops[1]?.company?.name).toBe("Pier 9 again");
});

test("a made address at a carrier's place is refused, whatever was signed for it", async () => {
  // Only a stop signs with another address than its own. A carrier is paid, so its address has to be its company's.
  const order = await madeOrder();
  const carrier = { ...[...order.companies.values()][1]!, name: "Night Boats" };
  const [first] = (await order.get("shipper")).trips;
  const trip: Trip = { ...first!, carrier, giver: null, receiver: null };
  const at = { id: order.id, stops: [] };
  expect(await readyToLock([trip], at, undefined, order.looks)).toEqual({
    kind: "unready",
    words: beforeLock.bad("Night Boats"),
  });
  expect(await readyToPickUp(trip, at, order.looks)).toEqual({
    kind: "unready",
    words: beforePickup.bad("Night Boats"),
  });
});

test("what the trip and its stop say about one address are both held to what was signed", async () => {
  const order = await madeOrder();
  const [made] = order.companies.values();
  const { usual: _u, statement: _s, ...bare } = made!;
  const [first] = (await order.get("shipper")).trips;
  const places = async (giver: Company, company: Company) => {
    const stops = [{ position: 0, name: "", place: "", company }];
    const trip: Trip = { ...first!, giver, carrier: null, receiver: null };
    return (await readyToLock([trip], { id: order.id, stops }, undefined, order.looks)).kind;
  };
  expect([await places(made!, made!), await places(bare, made!)]).toEqual(["ok", "ok"]);
  for (const wrong of [
    { ...made!, name: "Harbour Cold Store" },
    { ...bare, name: "Harbour Cold Store" },
    { ...made!, usual: order.seat("carrier3").signer.address },
  ])
    expect([await places(wrong, made!), await places(made!, wrong)]).toEqual(["unready", "unready"]);
});

test("an order where every company signs with its own address asks nobody", async () => {
  const order = await madeOrder({ older: true });
  const shown = await order.get("shipper");
  const never: Looks = { vouch: nobody, short: nobody };
  expect(madeAt(shown, shown.trips)).toEqual([]);
  expect(await readyToLock(shown.trips, shown, undefined, never)).toEqual({ kind: "ok" });
  expect(await readyToPickUp(shown.trips[0]!, shown, never)).toEqual({ kind: "ok" });
});
