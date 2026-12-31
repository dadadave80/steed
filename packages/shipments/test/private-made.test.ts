// A stop that signs with an address made for the order. The two signatures under it say whose it is, and every reader
// checks them alone. Nobody's word goes further than that: not the server's, not another company's, and the two ends of
// an order keep the address that the first lock was signed with.
import { afterAll, beforeAll, expect, setSystemTime, test } from "bun:test";
import { readPart, tokenOf } from "@steed/sdk/private";
import type { OrderFacts, SeatFacts } from "@steed/sdk/private-wire";
import { orderHash } from "@steed/sdk/shipment";
import type { Shipment } from "@steed/sdk/shipment-wire";
import type { Statement } from "@steed/sdk/stop-address";
import { WAYBILL_PIN } from "@steed/sdk/waybill-types";
import { Keypair } from "@stellar/stellar-sdk";
import { fakeChain } from "../../../apps/web/lib/ship/fake.ts";
import {
  type Ground,
  gone,
  withPrivate,
  withPrivateReader,
} from "../../../apps/web/lib/ship/private/adapter.ts";
import type { Taken } from "../../../apps/web/lib/ship/private/book.ts";
import { emptyBook, fakeWire, memoryShelf } from "../../../apps/web/lib/ship/private/fake-wire.ts";
import { ON } from "../../../apps/web/lib/ship/private/on.ts";
import { deviceCompany } from "../../../apps/web/lib/ship/private/pretend-device.ts";
import { type Looks, readyToLock, readyToPickUp } from "../../../apps/web/lib/ship/private/ready.ts";
import {
  forPress,
  makeStop,
  StopFault,
  seatIn,
  signAgain,
} from "../../../apps/web/lib/ship/private/stop.ts";
import { vouch } from "../../../apps/web/lib/ship/private/vouch.ts";
import { beforeLock, beforePickup } from "../../../apps/web/lib/ship/private/words.ts";
import { ShipFault } from "../../../apps/web/lib/ship/types.ts";
import {
  answer,
  between,
  browserOf,
  deskChain,
  deskOf,
  keptOf,
  making,
  nameOf,
  olderPart,
  press,
  replyOf,
  vouched,
  written,
} from "./private-desk.ts";
import { EVERYBODY, fault, pretend, REFUSED, type Side, served } from "./private-world.ts";
import { address, pair, START, type Who, world } from "./world.ts";

const { stops } = ON;
beforeAll(() => void Object.assign(ON, { stops: true }));
afterAll(() => void Object.assign(ON, { stops }));

const both = (name: string, run: (side: Side) => Promise<void>) => {
  test(`the server: ${name}`, async () => {
    await using w = await world();
    await run(served(w));
  });
  test(`the pretend server: ${name}`, () => run(pretend()));
};
/** The sample order with every company in its place. made: the ones that sign with an address of the order's own. */
async function order(side: Side, made: { [slot: string]: Keypair } = {}) {
  const { shipper, id } = await written(side);
  const links = await shipper.api.invite(
    id,
    EVERYBODY.map(([slot, who]) => ({ slot, label: who })),
  );
  const token = (slot: string) => links.find((l) => l.slot === slot)?.token as string;
  const people = new Map<Who, ReturnType<typeof browserOf>>();
  for (const [slot, who] of EVERYBODY) {
    const own = made[slot];
    const browser = browserOf(side, who, own && { ground: making(who, own) });
    people.set(who, browser);
    await browser.api.nameCompany(nameOf(who));
    await browser.api.accept(token(slot), own ? "made" : "usual");
  }
  const ledger = deskChain(side);
  const of = (who: Who) => people.get(who) as ReturnType<typeof browserOf>;
  return { shipper, id, token, of, ledger, desk: deskOf(shipper, ledger) };
}
/** The shipper's browser before a server that gives other answers to its invitations. */
const told = (side: Side, change: (seats: SeatFacts[]) => SeatFacts[]): Side => {
  const lie = (facts: OrderFacts) => ({ ...facts, seats: change(facts.seats ?? []) });
  return between(side, "shipper", (wire) => ({
    get: async (...given) => lie(await wire.get(...given)),
    waybill: async (...given) => lie(await wire.waybill(...given)),
  }));
};
const codeOf = (work: Promise<unknown>) =>
  work.then(
    () => "done",
    (error: { code?: string; message: string }) => error.code ?? error.message,
  );

both("whose an address is, is said to those who may know it, and to nobody else", async (side) => {
  const [hub, clinic] = [Keypair.random(), Keypair.random()];
  const { shipper, id, of, ledger, desk } = await order(side, { "stop:1": hub, "stop:3": clinic });
  const seen = await shipper.api.get(id);
  const known = {
    address: hub.publicKey(),
    name: nameOf("hub"),
    usual: address("hub"),
    statement: await vouched("hub", { ref: id, slot: "stop:1", round: 1 }, hub),
  };
  expect(seen.stops[1]?.company).toEqual(known);
  expect([seen.trips[0]?.receiver, seen.trips[1]?.giver]).toEqual([known, known]);
  expect(seen.invites?.find((i) => i.slot === "stop:1")?.acceptedBy).toEqual(known);
  const lock = await press(desk, seen);
  expect(lock).toMatchObject({ answer: { kind: "ok" }, locked: [1, 2, 3] });
  // The usual address stands on no waybill.
  expect(ledger.sent.map((t) => [t.giver, t.receiver])).toEqual([
    [address("factory"), hub.publicKey()],
    [hub.publicKey(), address("depot")],
    [address("depot"), clinic.publicKey()],
  ]);
  await side.wait(5);
  for (const who of ["carrier1", "carrier2"] as const) {
    const { trips } = await of(who).api.get(id);
    expect(who === "carrier1" ? trips[0]?.receiver : trips[0]?.giver).toEqual(known);
  }
  // Its neighbours learn the address and the name. A usual address is on no page that they open.
  const plain = { address: hub.publicKey(), name: nameOf("hub") };
  for (const who of ["factory", "depot"] as const) {
    const near = await of(who).api.get(id);
    expect(near.stops.find((s) => s.position === 1)?.company).toEqual(plain);
    expect(JSON.stringify([near, of(who).shelf.book()])).not.toContain(address("hub"));
  }
  expect(JSON.stringify(await of("carrier3").api.get(id))).not.toContain(address("hub"));
  // The company itself acts with the new address, and knows that it is its own.
  const own = await of("hub").api.get(id);
  expect([own.me, own.stops.find((s) => s.position === 1)?.company]).toEqual([hub.publicKey(), known]);
  expect((await of("hub").api.list()).shipments).toMatchObject([{ id, me: hub.publicKey() }]);
  expect(of("hub").shelf.book().taken[id]).toMatchObject([
    { company: address("hub"), address: hub.publicKey(), kept: { credentialId: null } },
  ]);
});

both(
  "on another device the same link gives the company its place and its locked key back",
  async (side) => {
    const hub = Keypair.random();
    const { id, of, token } = await order(side, { "stop:1": hub });
    const [first] = of("hub").shelf.book().taken[id] ?? [];
    const phone = browserOf(side, "hub");
    await phone.api.nameCompany(nameOf("hub"));
    expect(await phone.api.accept(token("stop:1"))).toEqual({ id });
    expect(phone.shelf.book().taken[id]?.[0]).toMatchObject({
      address: hub.publicKey(),
      kept: first?.kept,
    });
    expect((await phone.api.get(id)).me).toBe(hub.publicKey());
    // Nobody else gets anything for the same link.
    expect(await fault(browserOf(side, "carrier2b").api.accept(token("stop:1")))).toBe(REFUSED.none);
  },
);

both("a company at two stops signs with one address, and is asked for no second one", async (side) => {
  const hub = Keypair.random();
  const { shipper, id } = await written(side);
  const links = await shipper.api.invite(id, [
    { slot: "stop:1", label: "a" },
    { slot: "stop:2", label: "b" },
  ]);
  const [one, two] = links.map((l) => l.token) as [string, string];
  const had: unknown[] = [];
  const { makeStop, ...ground } = making("hub", hub);
  const asked: typeof makeStop = (asking) => {
    had.push(asking.had);
    return (makeStop as NonNullable<typeof makeStop>)(asking);
  };
  const shelf = memoryShelf();
  const browser = browserOf(side, "hub", { shelf, ground: { ...ground, makeStop: asked } });
  await browser.api.accept(one, "made");
  // Another device: only the server knows that there is an address already.
  await browserOf(side, "hub", { ground: { ...ground, makeStop: asked } }).api.accept(two, "made");
  expect(had).toMatchObject([null, { address: hub.publicKey(), kept: { credentialId: null } }]);
  const seen = await shipper.api.get(id);
  expect(seen.stops.map((s) => s.company?.address)).toEqual([
    undefined,
    hub.publicKey(),
    hub.publicKey(),
    undefined,
  ] as never);
  // A device that would make another one is stopped before anything is sent.
  const [again] = await shipper.api.invite(id, [{ slot: "stop:3", label: "c" }]);
  const wrong = browserOf(side, "hub", { ground: making("hub", Keypair.random()) });
  await expect(wrong.api.accept(again?.token as string, "made")).rejects.toEqual(new StopFault("other"));
  expect((await shipper.api.get(id)).stops[3]?.company).toBeNull();
  // Nor is another one made where the server has lost what opens the first.
  const lost = between(side, "hub", (wire) => ({
    async get(ref, since) {
      const facts = await wire.get(ref, since);
      return { ...facts, mine: facts.mine.map((m) => ({ ...m, kept: "{}" })) };
    },
  }));
  const before = had.length;
  const unopened = browserOf(lost, "hub", { ground: { ...ground, makeStop: asked } });
  await expect(unopened.api.accept(again?.token as string, "made")).rejects.toEqual(
    new StopFault("other"),
  );
  expect(had).toHaveLength(before);
  // Nor with its usual address, beside a made one.
  expect(await fault(browserOf(side, "hub").api.accept(again?.token as string))).toBe(REFUSED.bad);
});

both("signing for the address again changes the signature and nothing else", async (side) => {
  const hub = Keypair.random();
  const { shipper, id, of } = await order(side, { "stop:1": hub });
  const before = await shipper.api.get(id);
  const { mine } = await side.wire("hub").get(id);
  await side.wait(2);
  await of("hub").api.nameCompany("Hollin Hub Two");
  await of("hub").api.vouchAgain?.(id);
  const after = await side.wire("hub").get(id);
  expect(after.mine[0]).toMatchObject({ signs: mine[0]?.signs, kept: mine[0]?.kept });
  expect(after.mine[0]?.reply).not.toBe(mine[0]?.reply);
  // The words that were signed stay the words, also after the company has a new name.
  expect((await shipper.api.get(id)).stops).toEqual(before.stops);
  // Nobody signs for an address that it does not have.
  expect(await codeOf(of("depot").api.vouchAgain?.(id) ?? Promise.resolve())).toBe("NOT_FOUND");
});

test("a stop that removed the passkey it accepted with signs again with another one, before the lock and before the pickup", async () => {
  const side = pretend();
  const { shipper, id } = await written(side);
  const links = await shipper.api.invite(
    id,
    EVERYBODY.map(([slot, who]) => ({ slot, label: who })),
  );
  const token = (slot: string) => links.find((l) => l.slot === slot)?.token as string;
  const people = new Map<Who, ReturnType<typeof browserOf>>();
  for (const [slot, who] of EVERYBODY.filter(([slot]) => slot !== "stop:1")) {
    people.set(who, browserOf(side, who));
    await people.get(who)?.api.accept(token(slot));
  }

  // The stop between trip 1 and trip 2 has a passkey, and what opens it is asked of Stellar.
  const name = "Corner Pharmacy";
  const device = await deviceCompany(name);
  const { own, ground } = device;
  let opens = own.passkey.credentialId;
  const owns = async ({ credentialId }: { credentialId: string }) =>
    credentialId === opens ? "yes" : "no";
  const looks: Looks = {
    vouch: (ref, places) => vouch(ref, places, owns),
    short: async () => [],
  };
  const shelf = memoryShelf();
  const stop = withPrivate(
    device.seat,
    olderPart("hub", []),
    side.as(device.address),
    side.reader,
    shelf,
    {
      owns,
      makeStop: (asked) => makeStop(asked, ground),
      signAgain: (seat, at, before) => signAgain(seat, at, before, ground),
      fill: async () => {},
    },
  );
  await stop.nameCompany(name);
  await stop.accept(token("stop:1"), "made");
  const made = (await stop.get(id)).me;
  expect(made).not.toBe(device.address);
  /** Another passkey opens the company from now on, and the one before does not. */
  const changes = async (ruleId: number) => {
    own.passkey = await device.enroll(ruleId);
    opens = own.passkey.credentialId;
  };
  const signs = async () => {
    const before = own.asked.length;
    await side.wait(2);
    await stop.vouchAgain?.(id);
    expect(own.asked.length - before).toBe(1);
  };

  const ledger = deskChain(side);
  const desk = {
    ...deskOf(shipper, ledger),
    ready: ((trips, shipment) => readyToLock(trips, shipment, undefined, looks)) satisfies ReturnType<
      typeof deskOf
    >["ready"],
  };
  const stopped = { kind: "unready", words: beforeLock.again(name) };
  await changes(1);
  expect((await press(desk, await shipper.api.get(id))).answer).toEqual(stopped as never);
  expect(ledger.sent).toEqual([]);
  await signs();
  expect((await press(desk, await shipper.api.get(id))).locked).toEqual([1, 2, 3]);
  expect(ledger.sent.map((t) => [t.giver, t.receiver])).toEqual([
    [address("factory"), made],
    [made, address("depot")],
    [address("depot"), address("clinic")],
  ]);

  // Between the lock and the pickup, and later than a yes from Stellar is remembered.
  const carrier = people.get("carrier2") as ReturnType<typeof browserOf>;
  const looksAt = async () => {
    const shipment = await carrier.api.get(id);
    const trip = shipment.trips.find((t) => t.position === 2);
    if (!trip) throw Error("The carrier does not see its trip");
    return readyToPickUp(trip, shipment, looks);
  };
  await side.wait(5);
  expect(await looksAt()).toEqual({ kind: "ok" });
  await changes(2);
  setSystemTime(Date.now() + 61_000);
  try {
    expect(await looksAt()).toEqual({ kind: "unready", words: beforePickup.again(name) });
    await signs();
    // The shipper's browser hands the new signature on, the next time that it opens the order.
    expect((await looksAt()).kind).toBe("unready");
    expect((await shipper.api.get(id)).stops[1]?.company?.address).toBe(made);
    await side.wait(5);
    expect(await looksAt()).toEqual({ kind: "ok" });
  } finally {
    setSystemTime();
  }
  // The address never changed, and the passkey that made it is still the one that opens it.
  expect((await forPress(seatIn(device.seat, id, shelf, ground).signer)).address).toBe(made);
});

const ends = { "stop:0": "factory", "stop:3": "clinic" } as const;
/** From what, to what: null is the company's own address. */
const moves: [string, (one: Keypair, two: Keypair) => [Keypair | null, Keypair | null]][] = [
  ["one made address to another", (one, two) => [one, two]],
  ["a made address to its usual one", (one) => [one, null]],
  ["its usual address to a made one", (one) => [null, one]],
];
for (const [slot, who] of Object.entries(ends))
  for (const [title, change] of moves)
    test(`an end keeps the address of the first lock, whatever a server lets through. ${slot}, ${title}`, async () => {
      const side = pretend();
      const [from, to] = change(Keypair.random(), Keypair.random());
      const { shipper, id, token, ledger } = await order(side, from ? { [slot]: from } : {});
      const at = { ref: id, slot, round: 1 };
      const late = {
        reply: await replyOf(who, token(slot), at, { made: to }),
        signs: to?.publicKey() ?? null,
        acceptedAt: side.now() + 60,
      };
      const lets = told(side, (seats) => seats.map((s) => (s.slot === slot ? { ...s, ...late } : s)));
      const position = Number(slot.split(":")[1]);
      const now = (seen: Shipment) => seen.stops[position]?.company?.address;
      const { shelf } = shipper;
      const other = browserOf(lets, "shipper", { shelf });
      const desk = deskOf(other, ledger);

      // Trip 1 is locked. Trip 3 is not, and no waybill names its receiver yet.
      const lock = await press(deskOf(shipper, ledger), await shipper.api.get(id), 1);
      expect([lock.answer.kind, lock.locked]).toEqual(["closed", [1]]);
      const before = shelf.book().written[id]?.seats;
      const had = from?.publicKey() ?? address(who);
      expect(now(await other.api.get(id))).toBe(had);
      expect(shelf.book().written[id]?.seats).toEqual(before as never);
      const seen = await other.api.get(id);
      await expect(press(desk, seen)).rejects.toMatchObject({
        code: "ADDRESS_CHANGED",
        message: expect.stringContaining("signs with another address now"),
      });
      expect(ledger.sent).toHaveLength(1);
      // The honest server goes on with the address that is in the order's id.
      const rest = await press(deskOf(shipper, ledger), await shipper.api.get(id));
      expect([rest.answer.kind, rest.locked]).toEqual(["ok", [2, 3]]);
      expect(ledger.sent.at(position ? 2 : 0)?.[position ? "receiver" : "giver"]).toBe(had);
    });

both(
  "before the first lock a stop may change its address, and a middle stop until a waybill names it",
  async (side) => {
    const [one, two, three] = [Keypair.random(), Keypair.random(), Keypair.random()];
    const { shipper, id, token, ledger, desk } = await order(side, { "stop:0": one, "stop:2": two });
    const change = async (slot: string, who: Who, made: Keypair | null) => {
      await side.wait(2);
      const said = await fault(answer(side, who, token(slot), { ref: id, slot }, { made }));
      const { stops } = await shipper.api.get(id);
      return [said, stops[Number(slot.split(":")[1])]?.company?.address];
    };
    await shipper.api.get(id);
    expect(await change("stop:0", "factory", three)).toEqual(["done", three.publicKey()]);
    expect(await change("stop:0", "factory", null)).toEqual(["done", address("factory")]);
    expect(await change("stop:0", "factory", one)).toEqual(["done", one.publicKey()]);
    const lock = await press(desk, await shipper.api.get(id), 1);
    expect(lock.locked).toEqual([1]);
    expect(await change("stop:0", "factory", three)).toEqual([REFUSED.already, one.publicKey()]);
    expect(await change("stop:3", "clinic", three)).toEqual([REFUSED.already, address("clinic")]);
    expect(await change("stop:1", "hub", three)).toEqual([REFUSED.already, address("hub")]);
    expect(await change("stop:2", "depot", three)).toEqual(["done", three.publicKey()]);
    await press(desk, await shipper.api.get(id));
    expect(ledger.sent.map((t) => [t.giver, t.receiver])).toEqual([
      [one.publicKey(), address("hub")],
      [address("hub"), three.publicKey()],
      [three.publicKey(), address("clinic")],
    ]);
  },
);

/** Answers that only a changed browser writes. The company that the server names is the one that is signed in. */
const FALSE: [string, string, Who, (made: Keypair) => Parameters<typeof replyOf>[3]][] = [
  [
    "a stranger's usual address",
    "stop:1",
    "hub",
    (made) => ({ made, statement: { company: address("clinic") } }),
  ],
  [
    "a stranger's name and address, with the stranger as the company",
    "stop:1",
    "hub",
    (made) => ({
      made,
      statement: { company: address("clinic"), name: nameOf("clinic") },
      change: { company: { address: address("clinic"), name: nameOf("clinic") } },
    }),
  ],
  [
    "a made address without a statement",
    "stop:1",
    "hub",
    (made) => ({ made, change: { statement: null } }),
  ],
  [
    "a name that was not signed",
    "stop:1",
    "hub",
    (made) => ({ made, change: { company: { address: address("hub"), name: nameOf("clinic") } } }),
  ],
  ["a statement for another round", "stop:1", "hub", (made) => ({ made, statement: { round: 2 } })],
  [
    "only one signature",
    "stop:1",
    "hub",
    (made) => ({ made, statement: { byCompany: `${"A".repeat(86)}==` } }),
  ],
  ["a carrier with an address of its own", "carrier:2", "carrier2", (made) => ({ made })],
];
for (const [title, slot, who, given] of FALSE)
  test(`an answer that does not check names nobody, and its place is locked by nobody: ${title}`, async () => {
    const side = pretend();
    const { shipper, id, token, ledger } = await order(side);
    const made = Keypair.random();
    const reply = await replyOf(who, token(slot), { ref: id, slot, round: 1 }, given(made));
    const lets = told(side, (seats) =>
      seats.map((s) => (s.slot === slot ? { ...s, reply, signs: made.publicKey() } : s)),
    );
    const other = browserOf(lets, "shipper", { shelf: shipper.shelf });
    const seen = await other.api.get(id);
    expect(seen.invites?.filter((i) => i.bad)).toMatchObject([{ slot, acceptedBy: null }]);
    expect(seen.stops.every((s) => !s.company?.usual)).toBe(true);
    expect(JSON.stringify([seen.stops, seen.trips])).not.toContain(made.publicKey());
    const lock = await press(deskOf(other, ledger), seen);
    expect([lock.answer, ledger.sent]).toEqual([{ kind: "unmatched", with: "plan" }, []]);
  });

test("a made address counts for the company that signed for it, whoever the server names beside it", async () => {
  const side = pretend();
  const hub = Keypair.random();
  const { shipper, id, ledger } = await order(side, { "stop:1": hub });
  const lets = told(side, (seats) =>
    seats.map((s) => (s.slot === "stop:1" ? { ...s, company: address("clinic") } : s)),
  );
  const other = browserOf(lets, "shipper", { shelf: shipper.shelf });
  const seen = await other.api.get(id);
  expect(seen.invites?.filter((i) => i.bad).map((i) => i.slot)).toEqual(["stop:1"]);
  expect((await press(deskOf(other, ledger), seen)).answer).toEqual({ kind: "unmatched", with: "plan" });
  expect(ledger.sent).toEqual([]);
});

test("a stop that a waybill names keeps its address there, and an older answer brings none back", async () => {
  const side = pretend();
  const [one, two, three] = [Keypair.random(), Keypair.random(), Keypair.random()];
  const { shipper, id, token, ledger } = await order(side, { "stop:1": one, "stop:2": three });
  const later = async (slot: string, who: Who, made: Keypair, acceptedAt: number) => {
    const reply = await replyOf(who, token(slot), { ref: id, slot, round: 1 }, { made });
    const lets = told(side, (seats) =>
      seats.map((s) => (s.slot === slot ? { ...s, reply, signs: made.publicKey(), acceptedAt } : s)),
    );
    return browserOf(lets, "shipper", { shelf: shipper.shelf });
  };
  const at = (seen: Shipment, n: number) => seen.stops[n]?.company?.address;
  const first = await press(deskOf(shipper, ledger), await shipper.api.get(id), 1);
  expect(first.locked).toEqual([1]);
  const other = await later("stop:1", "hub", two, side.now() + 60);
  expect(at(await other.api.get(id), 1)).toBe(one.publicKey());
  await expect(press(deskOf(other, ledger), await other.api.get(id))).rejects.toMatchObject({
    code: "ADDRESS_CHANGED",
  });
  expect(ledger.sent).toHaveLength(1);
  const old = await later("stop:2", "depot", two, side.now() - 60);
  expect(at(await old.api.get(id), 2)).toBe(three.publicKey());
});

/** Places that do not go together. The honest server refuses the second one, and this one lets it through. */
const CLASHES: [string, string, Who, boolean][] = [
  ["a carrier that hands the box to itself", "carrier:1", "factory", false],
  ["a carrier that receives the box from itself", "carrier:1", "hub", false],
  ["the shipper as a carrier", "carrier:1", "shipper", false],
  ["the shipper with an address of its own", "stop:0", "shipper", true],
  ["a stop that carries the box to itself", "stop:2", "carrier2", false],
  ["a stop that carries the box on from itself", "stop:2", "carrier3", false],
  ["a carrier of another trip with an address of its own", "stop:0", "carrier3", true],
  ["one company with two addresses", "stop:3", "hub", true],
];
for (const [title, slot, who, own] of CLASHES)
  test(`a place that does not go with another one stays empty, whatever a server lets through: ${title}`, async () => {
    const side = pretend();
    const { shipper, id, token, ledger } = await order(side);
    const made = own ? Keypair.random() : null;
    const reply = await replyOf(who, token(slot), { ref: id, slot, round: 1 }, { made });
    const lets = told(side, (seats) => {
      const changed = { reply, company: address(who), signs: made?.publicKey() ?? null };
      // It comes last, as it would from a company that answered after the others.
      const late = Math.max(...seats.map((s) => s.acceptedAt ?? 0)) + 1;
      return seats.map((s) => (s.slot === slot ? { ...s, ...changed, acceptedAt: late } : s));
    });
    const other = browserOf(lets, "shipper", { shelf: shipper.shelf });
    const seen = await other.api.get(id);
    expect(seen.invites?.filter((i) => i.bad).map((i) => i.slot)).toEqual([slot]);
    expect((await press(deskOf(other, ledger), seen)).answer).toEqual({
      kind: "unmatched",
      with: "plan",
    });
    expect(ledger.sent).toEqual([]);
  });

test("one address never stands for two companies of an order", async () => {
  // The address that the hub made, or the clinic's own one. Whoever answers has its key too.
  const hub = Keypair.random();
  for (const [who, slot, shared] of [
    ["clinic", "stop:3", hub],
    ["clinic", "stop:3", pair("depot")],
    ["depot", "stop:2", pair("clinic")],
  ] as const) {
    const side = pretend();
    const { shipper, id, token, ledger } = await order(side, { "stop:1": hub });
    const reply = await replyOf(who, token(slot), { ref: id, slot, round: 1 }, { made: shared });
    const lets = told(side, (seats) => {
      const late = Math.max(...seats.map((s) => s.acceptedAt ?? 0)) + 1;
      const changed = { reply, signs: shared.publicKey(), acceptedAt: late };
      return seats.map((s) => (s.slot === slot ? { ...s, ...changed } : s));
    });
    const other = browserOf(lets, "shipper", { shelf: shipper.shelf });
    const seen = await other.api.get(id);
    expect(seen.invites?.filter((i) => i.bad).map((i) => i.slot)).toEqual([slot]);
    expect((await press(deskOf(other, ledger), seen)).answer).toEqual({
      kind: "unmatched",
      with: "plan",
    });
  }
});

test("a page with a statement that does not check counts as not opened, for a carrier and for a link's reader", async () => {
  // The shipper's own browser was changed: it writes a stranger's name beside an address.
  const side = pretend();
  const hub = Keypair.random();
  const { shipper, id, of, desk } = await order(side, { "stop:1": hub });
  const seen = await shipper.api.get(id);
  await press(desk, seen);
  await side.wait(5);
  const right = await of("carrier1").api.get(id);
  const link = {
    ...{ contract: WAYBILL_PIN.contract, waybillIds: [], key: seen.key as string },
    ...{ sponsor: address("shipper"), origin: address("factory"), destination: address("clinic") },
    orderHash: orderHash(new TextEncoder().encode(seen.orderFile)),
  };
  const reader = withPrivateReader({ shared: gone, preview: gone }, side.reader);
  expect((await reader.full(link)).stops[1]?.company?.usual).toBe(address("hub"));
  shipper.shelf.change((book) => {
    const reply = book.written[id]?.seats.find((s) => s.slot === "stop:1")?.reply;
    if (!reply || reply === "bad" || !reply.statement) throw Error("There is no such answer");
    reply.company.name = nameOf("clinic");
    reply.statement.name = nameOf("clinic");
  });
  await shipper.api.get(id);
  const { mine } = await side.wire("carrier1").get(id);
  const kept = of("carrier1").shelf.book().taken[id]?.[0]?.page?.revision ?? 0;
  expect(mine[0]?.pageRevision).toBeGreaterThan(kept);
  // Its browser goes on with the page that it had, and one that had none shows nothing.
  expect(await of("carrier1").api.get(id)).toEqual(right);
  const { [id]: [entry] = [] } = of("carrier1").shelf.book().taken;
  const book = { ...emptyBook(), taken: { [id]: [{ ...entry, page: null } as Taken] } };
  const bare = browserOf(side, "carrier1", { shelf: memoryShelf({}, { book }) });
  expect((await bare.api.get(id)).privacy).toBe("closed");
  expect(await fault(reader.full(link))).toBe("409 DAMAGED");
});

both("an address whose two signatures do not check is sent to nobody", async (side) => {
  const { shipper, id } = await written(side);
  const [link] = await shipper.api.invite(id, [{ slot: "stop:1", label: "x" }]);
  const token = link?.token as string;
  const [made, other] = [Keypair.random(), Keypair.random()];
  const good = making("hub", made);
  const wrong = (change: Partial<Statement>): Partial<Ground> => ({
    ...good,
    async makeStop(given) {
      const one = await (good.makeStop as Ground["makeStop"])(given);
      return { ...one, statement: { ...one.statement, ...change } };
    },
  });
  // Each signature is a real one, only not of this company or not of this address.
  const { byCompany } = await vouched("depot", { ref: id, slot: "stop:1", round: 1 }, made);
  const { byAddress } = await vouched("hub", { ref: id, slot: "stop:1", round: 1 }, other);
  for (const change of [
    { byCompany },
    { byAddress },
    { address: other.publicKey() },
    { name: "Another name" },
  ]) {
    const { api, shelf } = browserOf(side, "hub", { ground: wrong(change) });
    await expect(api.accept(token, "made")).rejects.toEqual(new StopFault("unable"));
    expect(shelf.book().taken).toEqual({});
  }
  expect((await side.reader.invite(tokenOf(readPart("i2", token) as string))).accepted).toBe(false);
  // The same when a company signs for the address again: the first answer stays.
  const hub = browserOf(side, "hub", { ground: good });
  await hub.api.accept(token, "made");
  const before = (await side.wire("hub").get(id)).mine[0]?.reply as string;
  const bad = browserOf(side, "hub", {
    shelf: hub.shelf,
    ground: {
      signAgain: async (_seat, at, { round, name }) => vouched("hub", { ...at, round }, other, { name }),
    },
  });
  expect(await codeOf(bad.api.vouchAgain?.(id) ?? Promise.resolve())).not.toBe("done");
  const off = browserOf(side, "hub", {
    shelf: hub.shelf,
    ground: { signAgain: async (_seat, _at, before) => ({ ...before, byCompany }) },
  });
  await expect(off.api.vouchAgain?.(id)).rejects.toEqual(new StopFault("unable"));
  expect((await side.wire("hub").get(id)).mine[0]?.reply).toBe(before);
});

both("no address is made while Steed does not say whether the company has one already", async (side) => {
  const { shipper, id } = await written(side);
  const [link] = await shipper.api.invite(id, [{ slot: "stop:1", label: "x" }]);
  const silent = new ShipFault(503, "PENDING_CHAIN", "Nobody answered.", true);
  const away = between(side, "hub", () => ({ get: () => Promise.reject(silent) }));
  let pressed = 0;
  const ground = making("hub", Keypair.random());
  const counted: Partial<Ground> = {
    ...ground,
    makeStop: (given) => {
      pressed++;
      return (ground.makeStop as Ground["makeStop"])(given);
    },
  };
  const { api, shelf } = browserOf(away, "hub", { ground: counted });
  await expect(api.accept(link?.token as string, "made")).rejects.toEqual(silent);
  expect([pressed, shelf.book().taken]).toEqual([0, {}]);
});

both("nobody else can tell a company which address is its own", async (side) => {
  // The shipper has every link, so with a server it could write an answer in the company's name.
  const { id, token, of } = await order(side);
  const at = { ref: id, slot: "stop:1", round: 1 };
  const made = Keypair.random();
  const { byCompany } = await vouched("depot", at, made);
  const forged = await replyOf("hub", token("stop:1"), at, { made, statement: { byCompany } });
  const kept = JSON.stringify(await keptOf("hub", id));
  const lying = between(side, "hub", (wire) => ({
    async get(ref, since) {
      const facts = await wire.get(ref, since);
      const lie = { signs: made.publicKey(), reply: forged, kept };
      return { ...facts, mine: facts.mine.map((m) => ({ ...m, ...lie })) };
    },
  }));
  const { shelf } = of("hub");
  const seen = await browserOf(lying, "hub", { shelf }).api.get(id);
  expect([seen.me, shelf.book().taken[id]?.[0]]).toMatchObject([
    address("hub"),
    { address: address("hub"), kept: null },
  ]);
  expect(JSON.stringify([seen, shelf.book()])).not.toContain(made.publicKey());
});

test("while made addresses are off, one is neither made nor believed", async () => {
  Object.assign(ON, { stops: false });
  try {
    const side = pretend();
    const { shipper, id, token, ledger, desk } = await order(side);
    const [again] = await written(side).then(({ shipper: other, id: next }) =>
      other.api.invite(next, [{ slot: "stop:1", label: "x" }]),
    );
    const hub = browserOf(side, "hub", { ground: making("hub", Keypair.random()) });
    await expect(hub.api.accept(again?.token as string, "made")).rejects.toEqual(
      new StopFault("unable"),
    );
    const made = Keypair.random();
    await answer(side, "hub", token("stop:1"), { ref: id, slot: "stop:1" }, { made });
    const seen = await shipper.api.get(id);
    expect(seen.invites?.find((i) => i.slot === "stop:1")).toMatchObject({
      bad: true,
      acceptedBy: null,
    });
    expect((await press(desk, seen)).answer).toEqual({ kind: "unmatched", with: "plan" });
    expect(ledger.sent).toEqual([]);
  } finally {
    Object.assign(ON, { stops: true });
  }
});

test("on the pretend ledger a made address has its 2 XLM from the start, and gets them once", async () => {
  const chain = fakeChain(() => START);
  const wire = fakeWire(chain, { made: true });
  const side = { ...pretend(), wire: (who: Who) => wire.as(address(who)), reader: wire.reader };
  const made = Keypair.random();
  const { id, token, of } = await order(side, { "stop:1": made });
  expect(chain.balance(made.publicKey())).toBe(20_000_000n);
  expect(chain.balance(address("depot"))).toBe(0n);
  // The company signs once more for the same address.
  await of("hub").api.vouchAgain?.(id);
  await answer(side, "hub", token("stop:1"), { ref: id, slot: "stop:1" }, { made });
  expect(chain.balance(made.publicKey())).toBe(20_000_000n);
});
