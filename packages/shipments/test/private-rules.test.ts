// What the shipper's browser refuses by itself, before the server is asked, and what it puts right when an answer comes
// late, wrong or not at all. Over the real server and over the pretend one.
import { expect, test } from "bun:test";
import { readPart, tokenOf } from "@steed/sdk/private";
import type { MySeat, PrivateWire } from "@steed/sdk/private-wire";
import type { Draft, Shipment, Trip } from "@steed/sdk/shipment-wire";
import { seedFor, wholeId } from "../../../apps/web/lib/ship/agreed.ts";
import { silence } from "../../../apps/web/lib/ship/fake.ts";
import { planAgain } from "../../../apps/web/lib/ship/office.ts";
import { withPrivate } from "../../../apps/web/lib/ship/private/adapter.ts";
import type { Shelf } from "../../../apps/web/lib/ship/private/book.ts";
import { memoryShelf, type ShelfState } from "../../../apps/web/lib/ship/private/fake-wire.ts";
import { DRAFT } from "../../../apps/web/lib/ship/sample.ts";
import { StoreFault } from "../../../apps/web/lib/ship/store.ts";
import { type ShipApi, ShipFault } from "../../../apps/web/lib/ship/types.ts";
import {
  between,
  browserOf,
  count,
  deskChain,
  deskOf,
  filled,
  locked,
  nameOf,
  press,
  seatOf,
  written,
} from "./private-desk.ts";
import { DAY, EVERYBODY, fault, pretend, REFUSED, type Side, served } from "./private-world.ts";
import { address, type Who, world } from "./world.ts";

const liveTrip = (s: Shipment, position: number) =>
  s.trips.find((t) => t.live && t.position === position) as Trip;
const cases: [string, (side: Side) => Promise<void>][] = [];
const both = (name: string, run: (side: Side) => Promise<void>) => cases.push([name, run]);
/** Everything that one company's browser asks of the server for private orders, in the order it goes out. */
function watched(side: Side, who: Who = "shipper") {
  const asked: [name: string, given: unknown[]][] = [];
  const seen = between(
    side,
    who,
    (wire) =>
      new Proxy(wire, {
        get: (from, name: keyof PrivateWire) =>
          typeof from[name] === "function"
            ? (...given: unknown[]) => {
                asked.push([name, given]);
                return (from[name] as (...all: unknown[]) => unknown)(...given);
              }
            : from[name],
        ownKeys: (from) => Reflect.ownKeys(from),
        getOwnPropertyDescriptor: (from, name) => ({
          ...Reflect.getOwnPropertyDescriptor(from, name),
          configurable: true,
        }),
      }),
  );
  return { side: seen, asked, writes: () => asked.map(([name]) => name).filter((n) => n !== "get") };
}
/** A server that says no to one thing, or nothing at all. */
const refusing = (side: Side, name: keyof PrivateWire, error: Error) =>
  between(side, "shipper", () => ({ [name]: () => Promise.reject(error) }));
const lost = new ShipFault(503, "PENDING_CHAIN", "Nobody answered.", true);

both("a company whose answer does not check goes before its place is offered again", async (side) => {
  const { shipper, id, of } = await filled(side);
  await shipper.api.get(id);
  shipper.shelf.change((book) => {
    const place = book.written[id]?.seats.find((s) => s.slot === "stop:1");
    if (place) place.reply = "bad";
  });
  const seen = await shipper.api.get(id);
  expect(seen.stops[1]?.company).toBeNull();
  expect(seen.invites?.find((i) => i.slot === "stop:1")).toMatchObject({
    acceptedBy: null,
    bad: true,
  });
  const [link] = await shipper.api.invite(id, [{ slot: "stop:1", label: "the hub, once more" }]);
  expect(await fault(of("hub").api.get(id))).toBe(REFUSED.none);
  await of("hub").api.accept(link?.token as string);
  const after = await shipper.api.get(id);
  expect(after.stops[1]?.company).toEqual({ address: address("hub"), name: nameOf("hub") });
  expect(after.invites?.find((i) => i.slot === "stop:1")?.bad).toBeUndefined();
});

both("a place is offered 60 times, and what is asked for wrongly is not sent", async (side) => {
  const eye = watched(side);
  const { shipper, id } = await written(eye.side);
  await shipper.api.invite(id, [{ slot: "stop:1", label: "x" }]);
  const before = eye.writes();
  for (const wanted of [
    [],
    [
      { slot: "stop:1", label: "a" },
      { slot: "stop:1", label: "b" },
    ],
    [{ slot: "stop:4", label: "x" }],
    [{ slot: "carrier:0", label: "x" }],
    [{ slot: "carrier:4", label: "x" }],
  ])
    expect(await fault(shipper.api.invite(id, wanted))).toBe(REFUSED.bad);
  expect(await fault(shipper.api.removeInvite(id, "stop:4"))).toBe(REFUSED.bad);
  expect(eye.writes()).toEqual(before);
  shipper.shelf.change((book) => {
    const place = book.written[id]?.seats[0];
    if (place) place.round = 59;
  });
  const [last] = await shipper.api.invite(id, [{ slot: "stop:1", label: "the 60th" }]);
  const offered = await side.reader.invite(tokenOf(readPart("i2", last?.token ?? "") ?? ""));
  expect(offered).toMatchObject({ slot: "stop:1", round: 60 });
  const then = eye.writes();
  await expect(shipper.api.invite(id, [{ slot: "stop:1", label: "x" }])).rejects.toMatchObject({
    code: "TOO_MANY",
    message: expect.stringContaining("This place was offered too many times."),
  });
  expect(eye.writes()).toEqual(then);
  expect(shipper.shelf.book().written[id]?.seats).toHaveLength(2);
});

/** These trips of a locked order are over, before their pickup. */
async function over(side: Side, ...positions: number[]) {
  const order = await locked(side);
  await side.wait(5);
  const seen = await order.shipper.api.get(order.id);
  for (const n of positions)
    side.chain.set(liveTrip(seen, n).waybillId as string, { state: "refunded", closed: side.now() });
  await side.wait(5);
  const terms = { ...liveTrip(seen, 1).terms, pickupBy: 900, deliverBy: 1800 };
  return { ...order, to: { terms, newCarrier: false } as const };
}
both("an order has 12 tries, and the 13th is not sent", async (side) => {
  const eye = watched(side);
  const { shipper, id, to } = await over(eye.side, 2);
  shipper.shelf.change((book) => {
    const plan = book.written[id];
    const over = plan?.trips.find((t) => t.position === 3);
    for (let n = 1; over && plan && plan.trips.length < 12; n++)
      plan.trips.push({ ...over, live: false, attempt: n, waybillId: String(n).padStart(64, "0") });
  });
  const before = eye.writes().length;
  await expect(shipper.api.saveTrip(id, 2, { ...to, attempt: 1, giver: "stop" })).rejects.toMatchObject({
    code: "TOO_MANY",
    message: expect.stringContaining("This order was planned again too many times."),
  });
  expect(eye.writes()).toHaveLength(before);
  for (const position of [0, 4])
    expect(await fault(shipper.api.saveTrip(id, position, { ...to, attempt: 1, giver: "stop" }))).toBe(
      REFUSED.bad,
    );
});

both("which places can be offered follows the trips", async (side) => {
  const { shipper, id, to } = await over(side, 2, 3);
  const slots = ["carrier:1", "carrier:2", "carrier:3", "stop:0", "stop:1", "stop:2", "stop:3"];
  /** Which of the places take an invitation. The book is put back each time. */
  const open = async () => {
    const free: string[] = [];
    for (const slot of slots) {
      const shelf = memoryShelf();
      shelf.hold(id, shipper.shelf.held(id) as never);
      shelf.change((book) => Object.assign(book, structuredClone(shipper.shelf.book())));
      const only = between(side, "shipper", () => ({
        invite: async () => [],
        uninvite: async () => undefined as never,
      }));
      const said = await fault(
        browserOf(only, "shipper", { shelf }).api.invite(id, [{ slot, label: "x" }]),
      );
      if (said === "done") free.push(slot);
      else expect(said).toBe(REFUSED.already);
    }
    return free;
  };
  // Only a carrier can be asked to a trip that is over. The stops still hold their places.
  expect(await open()).toEqual(["carrier:2", "carrier:3"]);
  await shipper.api.saveTrip(id, 2, { ...to, attempt: 1, giver: "stop" });
  expect(await open()).toEqual(["carrier:3"]);
  await shipper.api.saveTrip(id, 3, { ...to, attempt: 1, giver: "stop" });
  expect(await open()).toEqual([]);
  // Nobody can leave trip 1, which is locked. Between the two others everybody can still be another company.
  for (const slot of ["carrier:1", "stop:0", "stop:1"])
    expect(await fault(shipper.api.removeInvite(id, slot))).toBe(REFUSED.already);
  for (const slot of ["stop:2", "carrier:2", "carrier:3"]) await shipper.api.removeInvite(id, slot);
  expect(await open()).toEqual(["carrier:2", "carrier:3", "stop:2"]);
});

/** Every place is taken and the order's id is fixed, as a lock leaves it before it sends anything. */
async function fixed(side: Side) {
  const order = await filled(side);
  const { shipper, id } = order;
  const seen = await shipper.api.get(id);
  const desk = deskOf(shipper, deskChain(side));
  desk.sealed.keep(id, wholeId(seen, seen.key as string, address("shipper")) as string, 1);
  return order;
}
both("a waybill that never reached the ledger is let go of before its trip changes", async (side) => {
  const eye = watched(side);
  const { shipper, id, of } = await fixed(eye.side);
  const [one, two] = ["1d".repeat(32), "2d".repeat(32)];
  // Only the live try, and only a waybill's id.
  for (const [attempt, waybill] of [
    [1, one],
    [0, "x"],
    [0, one.toUpperCase().replace("1", "A")],
  ] as const)
    expect(await fault(shipper.api.link(id, 1, attempt, waybill))).toBe(REFUSED.bad);
  expect(eye.asked.filter(([name]) => name === "waybill")).toEqual([]);
  expect((await side.wire("shipper").get(id)).trips).toEqual([]);

  await shipper.api.link(id, 1, 0, one);
  expect((await side.wire("shipper").get(id)).trips.map((t) => t.waybillId)).toEqual([one]);
  // The server lets go of it once the lock can no longer arrive.
  await side.wait(DAY);
  const { terms } = liveTrip(await shipper.api.get(id), 1);
  const to = { attempt: 0, terms: { ...terms, bonus: "7" }, newCarrier: true, giver: "stop" } as const;
  eye.asked.length = 0;
  const next = await shipper.api.saveTrip(id, 1, to);
  // The old prices were locked nowhere, so they go nowhere: the server is told which try it is, and which waybill this
  // browser put there.
  expect(eye.asked.find(([name]) => name === "forgetWaybill")?.[1]).toEqual([
    id,
    { position: 1, attempt: 0, was: one },
  ]);
  expect((await side.wire("shipper").get(id)).trips).toEqual([]);
  expect(liveTrip(next, 1)).toMatchObject({ waybillId: null, carrier: null, terms: { bonus: "7" } });
  // The carrier goes with the old plan: it never carried anything, so it reads nothing more.
  expect(next.invites?.some((i) => i.slot === "carrier:1")).toBe(false);
  expect(await fault(of("carrier1").api.get(id))).toBe(REFUSED.none);
  // It was planned once, and never again.
  expect(next.log?.filter((l) => l.kind === "trip.replaced")).toEqual([]);

  const [link] = await shipper.api.invite(id, [{ slot: "carrier:1", label: "x" }]);
  expect(await fault(shipper.api.link(id, 1, 0, two))).toBe(REFUSED.bad);
  await browserOf(side, "carrier2b").api.accept(link?.token as string);
  await shipper.api.link(id, 1, 0, two);
  expect((await side.wire("shipper").get(id)).trips.map((t) => t.waybillId)).toEqual([two]);
});

both("a locked trip takes no other waybill", async (side) => {
  const eye = watched(side);
  const { shipper, id } = await locked(eye.side);
  await side.wait(5);
  await shipper.api.get(id);
  const before = eye.writes().length;
  const book = structuredClone(shipper.shelf.book());
  expect(await fault(shipper.api.link(id, 1, 0, "3".repeat(64)))).toBe(REFUSED.already);
  expect(eye.writes()).toHaveLength(before);
  expect(shipper.shelf.book()).toEqual(book);
});

both("a page for a company that was removed is never sent again", async (side) => {
  const eye = watched(side);
  const { shipper, id } = await filled(eye.side);
  await shipper.api.removeInvite(id, "stop:1");
  eye.asked.length = 0;
  const [first, ...rest] = DRAFT.trips as [Draft["trips"][0], ...Draft["trips"]];
  await shipper.api.savePlan(id, 0, { ...DRAFT, trips: [{ ...first, bonus: "9" }, ...rest] });
  await shipper.api.get(id);
  const sent = eye.asked.flatMap(([name, given]) =>
    name === "pages" ? ((given[1] as { seats?: { slot: string }[] }).seats ?? []) : [],
  );
  const slots = sent.map((s) => s.slot);
  expect(slots).toContain("carrier:1");
  expect(slots).not.toContain("stop:1");
});

both("an answer that comes in behind a newer one is still taken", async (side) => {
  const { shipper, id } = await written(side);
  const links = await shipper.api.invite(id, [
    { slot: "stop:1", label: "x" },
    { slot: "stop:2", label: "x" },
  ]);
  const accept = async (who: Who, n: number) => {
    const one = browserOf(side, who);
    await one.api.nameCompany(nameOf(who));
    await one.api.accept(links[n]?.token as string);
  };
  await accept("hub", 0);
  await side.wait(1);
  await accept("depot", 1);
  // The first reading does not have the hub's answer yet, as if it were still being written.
  let hidden = true;
  const late = between(side, "shipper", (wire) => ({
    async get(ref, since) {
      const facts = await wire.get(ref, since);
      const seats = facts.seats?.map((s) =>
        hidden && s.slot === "stop:1"
          ? { ...s, company: null, signs: null, reply: null, acceptedAt: null }
          : s,
      );
      return seats ? { ...facts, seats } : facts;
    },
  }));
  const browser = browserOf(late, "shipper", { shelf: shipper.shelf });
  const names = async () => (await browser.api.get(id)).stops.map((s) => s.company?.name ?? null);
  expect(await names()).toEqual([null, null, nameOf("depot"), null]);
  hidden = false;
  expect(await names()).toEqual([null, nameOf("hub"), nameOf("depot"), null]);
});

both("an order whose keys are not its own is not read as this browser's", async (side) => {
  const eye = watched(side);
  const { shipper, id } = await filled(eye.side);
  const other = (await shipper.api.create(DRAFT, "two")).id;
  const [mine, theirs] = [id, other].map((ref) => shipper.shelf.held(ref)) as [never, never];
  type Kept = { key: string; box: string; order: string };
  const [own, strange] = [mine as Kept, theirs as Kept];
  for (const wrong of [
    { ...own, box: strange.box },
    { ...own, key: strange.key },
    { ...own, box: "" },
    { ...strange },
    { ...own, order: "{}" },
  ]) {
    shipper.shelf.hold(id, wrong);
    eye.asked.length = 0;
    expect((await shipper.api.get(id)).privacy).toBe("closed");
    expect(await fault(shipper.api.savePlan(id, 0, DRAFT))).toBe(REFUSED.none);
    expect(await fault(shipper.api.invite(id, [{ slot: "stop:1", label: "x" }]))).toBe(REFUSED.none);
    expect(eye.writes()).toEqual([]);
  }
  shipper.shelf.hold(id, own);
  expect((await shipper.api.get(id)).privacy).toBe("open");
});

both("an order that is too long says so, and is kept nowhere", async (side) => {
  const eye = watched(side);
  const shipper = browserOf(eye.side, "shipper");
  const { goods, ...order } = JSON.parse(DRAFT.orderFile);
  const long = { ...order, goods, note: "\u20ac".repeat(20_000) };
  const said = await shipper.api
    .create({ ...DRAFT, orderFile: JSON.stringify(long) }, "one")
    .catch((e) => e);
  expect(said).toBeInstanceOf(ShipFault);
  expect([said.code, said.message]).toEqual([
    "TOO_LONG",
    "This order is too long. Shorten the note or the goods.",
  ]);
  expect([eye.asked, shipper.shelf.book().written]).toEqual([[], {}]);
});

both("an order stays with its keys until the server has let go of it", async (side) => {
  const { shipper, id } = await fixed(side);
  const kept = () => [!!shipper.shelf.held(id), !!shipper.shelf.book().written[id]];
  const with_ = (error: Error) =>
    browserOf(refusing(side, "remove", error), "shipper", { shelf: shipper.shelf }).api;
  expect(await fault(with_(lost).remove(id))).toBe("503 PENDING_CHAIN");
  expect(kept()).toEqual([true, true]);
  // A waybill may be on Stellar, whatever the server says it has forgotten.
  await shipper.api.link(id, 1, 0, "1".repeat(64));
  const none = new ShipFault(404, "NOT_FOUND", "", false);
  expect(await fault(with_(none).remove(id))).toBe(REFUSED.none);
  expect(kept()).toEqual([true, true]);
  const { id: draft } = await shipper.api.create(DRAFT, "two");
  await with_(none).remove(draft);
  expect([shipper.shelf.held(draft), shipper.shelf.book().written[draft]]).toEqual([
    undefined,
    undefined,
  ]);
});

both("a report whose answer nobody can read is not called filed", async (side) => {
  const { id, of, shipper } = await locked(side);
  await side.wait(5);
  const waybill = liveTrip(await shipper.api.get(id), 1).waybillId as string;
  side.chain.set(waybill, { state: "moving", picked: side.now() });
  side.chain.set(waybill, { state: "delivered", delivered: side.now() });
  await side.wait(5);
  const said = await count(side, "hub", waybill);
  const odd = between(side, "hub", () => ({ report: async () => ({ me: address("hub") }) as never }));
  const { api } = browserOf(odd, "hub", { shelf: of("hub").shelf });
  expect(await fault(api.report(id, said))).toBe("502 BAD_ANSWER");
});

both(
  "a carrier's logger signs with the key of its newest try, on every device that opens the order",
  async (side) => {
    const { shipper, id, of, tokens, desk, to } = await over(side, 2);
    const seen = await shipper.api.get(id);
    await planAgain(desk, id, seen, liveTrip(seen, 2), { ...to.terms, carrier: "same" });
    const seedOf = async (attempt: number) => {
      const seen = await shipper.api.get(id);
      const trip = seen.trips.find((t) => t.position === 2 && t.attempt === attempt) as Trip;
      const { box } = shipper.shelf.held(id) as { box: string };
      return seedFor(box, trip, address("carrier2"), null);
    };
    /** The keys of loggers that a new browser of the carrier has, after it opened its link or after one more reading. */
    const kept = async (how: "link" | "reading") => {
      const state: ShelfState = { shipments: {} };
      const { api, shelf } = browserOf(side, "carrier2", { shelf: memoryShelf({}, { state }) });
      if (how === "link") await api.accept(tokens.get("carrier:2") as string);
      else {
        shelf.change((book) => {
          book.taken = of("carrier2").shelf.book().taken;
        });
        await api.get(id);
      }
      return state.loggers ?? {};
    };
    const first = await seedOf(0);
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    for (const how of ["link", "reading"] as const)
      expect(await kept(how)).toEqual({ [`${id}/2`]: String(first) });
    expect(await press(desk, await shipper.api.get(id))).toMatchObject({ locked: [2] });
    await side.wait(5);
    const second = await seedOf(1);
    expect(second).not.toBe(first);
    for (const how of ["link", "reading"] as const)
      expect(await kept(how)).toEqual({ [`${id}/2`]: String(second) });
  },
);

both(
  "a place that the server describes as somebody else's stays what this company answered",
  async (side) => {
    const { id, of, tokens } = await filled(side);
    const before = await of("hub").api.get(id);
    const stranger = address("depot");
    const lie = (place: MySeat): MySeat => ({ ...place, signs: stranger });
    const lying = between(side, "hub", (wire) => ({
      async get(ref, since) {
        const facts = await wire.get(ref, since);
        return { ...facts, mine: facts.mine.map(lie) };
      },
      async open(token) {
        const answer = await wire.open(token);
        return { ...answer, seat: lie(answer.seat) };
      },
    }));
    const again = browserOf(lying, "hub", { shelf: of("hub").shelf });
    expect((await again.api.get(id)).me).toBe(before.me);
    expect(of("hub").shelf.book().taken[id]).toMatchObject([{ address: address("hub"), kept: null }]);
    // Another device has only the server's word for it, and takes up nothing with an answer that does not fit.
    const other = browserOf(lying, "hub");
    expect(await fault(other.api.accept(tokens.get("stop:1") as string))).toBe("409 DAMAGED");
    expect(other.shelf.book().taken[id]).toBeUndefined();
  },
);

both(
  "one browser keeps every place of its companies apart, through a refusal and a lock",
  async (side) => {
    const { shipper, id } = await written(side);
    const links = await shipper.api.invite(
      id,
      EVERYBODY.map(([slot, who]) => ({ slot, label: who })),
    );
    // One carrier for trips 1 and 3, and in the same browser the carrier of trip 2 and every stop.
    const shelf = memoryShelf();
    const who = (slot: string, own: Who): Who => (slot === "carrier:3" ? "carrier1" : own);
    const token = (slot: string) => links.find((l) => l.slot === slot)?.token as string;
    const kept = () =>
      (shelf.book().taken[id] ?? []).map((t) => `${t.slot} ${t.company === address("carrier1")}`).sort();
    for (const [slot, own] of EVERYBODY) {
      await browserOf(side, who(slot, own), { shelf }).api.accept(token(slot));
      if (slot !== "stop:3") continue;
      // A company cannot carry a box to itself. What it had before stays as it was.
      const before = structuredClone(shelf.book().taken);
      const depot = browserOf(side, "depot", { shelf }).api;
      expect(await fault(depot.accept(token("carrier:2")))).toBe(REFUSED.bad);
      expect(shelf.book().taken).toEqual(before);
    }
    const all = EVERYBODY.map(([slot, own]) => `${slot} ${who(slot, own) === "carrier1"}`).sort();
    expect(kept()).toEqual(all);
    const carrier = browserOf(side, "carrier1", { shelf }).api;
    const trips = async () => (await carrier.get(id)).trips.map((t) => [t.position, t.status]);
    expect(await trips()).toEqual([
      [1, "planned"],
      [3, "planned"],
    ]);
    expect(await press(deskOf(shipper, deskChain(side)), await shipper.api.get(id))).toMatchObject({
      locked: [1, 2, 3],
    });
    await side.wait(5);
    expect(await trips()).toEqual([
      [1, "open"],
      [3, "open"],
    ]);
    for (const [slot, own] of EVERYBODY) await browserOf(side, who(slot, own), { shelf }).api.get(id);
    expect(kept()).toEqual(all);
    // Each place has its own page, with its own keys.
    const seeds = (shelf.book().taken[id] ?? []).map((t) => [t.slot, Object.keys(t.page?.seeds ?? {})]);
    expect(Object.fromEntries(seeds)).toMatchObject({
      "carrier:1": ["1/0"],
      "carrier:2": ["2/0"],
      "carrier:3": ["3/0"],
      "stop:1": [],
    });
  },
);

both(
  "a second count that says something else is another report, and the first one stays",
  async (side) => {
    const { shipper, id, of } = await locked(side);
    await side.wait(5);
    const waybill = liveTrip(await shipper.api.get(id), 1).waybillId as string;
    side.chain.set(waybill, { state: "delivered", picked: 1, delivered: side.now() });
    await side.wait(5);
    const [one, two] = [
      await count(side, "hub", waybill),
      await count(side, "hub", waybill, { counted: 7 }),
    ];
    const first = await of("hub").api.report(id, one);
    await side.wait(1);
    const second = await of("hub").api.report(id, two);
    expect(second.id).not.toBe(first.id);
    expect([await of("hub").api.report(id, two), await of("hub").api.report(id, one)]).toEqual([
      second,
      first,
    ]);
    expect((await shipper.api.get(id)).reports.map((r) => r.text)).toEqual([one.text, two.text]);
  },
);

both("a link that is not whole is asked about nowhere", async (side) => {
  const seen: string[] = [];
  const reader = new Proxy(side.reader, {
    get: (from, name: keyof typeof side.reader) => {
      seen.push(name);
      return from[name];
    },
  });
  const eye = watched({ ...side, reader }, "hub");
  const { api, asked } = browserOf(eye.side, "hub");
  for (const token of ["i2.", "i2.x", `i2.${"A".repeat(42)}`, `i2.${"A".repeat(44)}`]) {
    expect(await fault(api.preview(token))).toBe("409 DAMAGED");
    expect(await fault(api.accept(token))).toBe("409 DAMAGED");
  }
  expect([seen, eye.asked, asked]).toEqual([[], [], []]);
});

both("a shipper can be a stop of its own order, and never one of its carriers", async (side) => {
  const { shipper, id } = await written(side);
  const links = await shipper.api.invite(
    id,
    EVERYBODY.map(([slot, who]) => ({ slot, label: who })),
  );
  const token = (slot: string) => links.find((l) => l.slot === slot)?.token as string;
  for (const [slot, who] of EVERYBODY)
    if (!["stop:3", "carrier:1", "carrier:3"].includes(slot))
      await browserOf(side, who).api.accept(token(slot));
  expect(await fault(shipper.api.accept(token("carrier:1")))).toBe(REFUSED.bad);
  await shipper.api.accept(token("stop:3"));
  await shipper.api.get(id);
  // A carrier learns before it accepts whether the company that pays it also signs for the box.
  for (const [n, who, signs] of [
    [1, "carrier1", false],
    [3, "carrier3", true],
  ] as const) {
    const { api } = browserOf(side, who);
    expect((await api.preview(token(`carrier:${n}`))).shipperSigns).toBe(signs);
    await api.accept(token(`carrier:${n}`));
  }
  const seen = await shipper.api.get(id);
  const own = { address: address("shipper"), name: nameOf("shipper") };
  expect(seen.stops[3]?.company).toEqual(own);
  expect(seen.invites?.find((i) => i.slot === "stop:3")?.acceptedBy).toEqual(own);
  // It stays the shipper's order here: the plan, its text and its links are all there.
  expect([seen.orderFile, seen.invites?.length]).toEqual([shipper.shelf.held(id)?.order, 7]);
  const ledger = deskChain(side);
  const lock = await press(deskOf(shipper, ledger), seen);
  expect(lock).toMatchObject({ answer: { kind: "ok" }, locked: [1, 2, 3] });
  expect(ledger.sent.map((t) => t.receiver).at(-1)).toBe(address("shipper"));
  expect((await shipper.api.list()).shipments).toMatchObject([{ id, me: address("shipper") }]);
});

both(
  "the history names each invitation that was taken back, when it was, and no replaced one",
  async (side) => {
    const { shipper, id } = await written(side);
    const ask = (...slots: string[]) =>
      shipper.api.invite(
        id,
        slots.map((slot) => ({ slot, label: "x" })),
      );
    const lines = async () =>
      ((await shipper.api.get(id)).log ?? []).map((l) => [l.sequence, l.kind, l.position]);
    await ask("stop:1", "stop:2");
    await side.wait(10);
    // A new link takes the place of one that nobody answered.
    await ask("stop:1");
    await side.wait(10);
    await shipper.api.removeInvite(id, "stop:2");
    const log = await lines();
    expect(log.filter(([, kind]) => kind === "invite.removed")).toEqual([[4, "invite.removed", 2]]);
    expect(log.map(([n]) => n)).toEqual([1, 2, 3, 4]);
    await side.wait(10);
    await shipper.api.removeInvite(id, "stop:1");
    expect((await lines()).filter(([, kind]) => kind === "invite.removed")).toEqual([
      [4, "invite.removed", 2],
      [5, "invite.removed", 1],
    ]);
  },
);

both("the list alone shows a carrier its locked trip, and opens each new page once", async (side) => {
  const { shipper, id, of } = await filled(side);
  const desk = deskOf(shipper, deskChain(side));
  const eye = watched(side, "carrier2");
  const carrier = browserOf(eye.side, "carrier2", { shelf: of("carrier2").shelf });
  const row = async () => {
    eye.asked.length = 0;
    const { shipments } = await carrier.api.list();
    const trips = shipments[0]?.trips.map((t) => [t.position, t.status, !!t.waybillId]);
    return [trips, eye.asked.filter(([name]) => name === "get").length];
  };
  await shipper.api.get(id);
  await row();
  expect(await row()).toEqual([[[2, "planned", false]], 0]);
  await press(desk, await shipper.api.get(id));
  await side.wait(5);
  // Nobody has opened the order in this browser since. Its work is there all the same.
  expect(await row()).toEqual([[[2, "open", true]], 1]);
  expect(await row()).toEqual([[[2, "open", true]], 0]);
  expect(Object.keys(of("carrier2").shelf.book().taken[id]?.[0]?.page?.seeds ?? {})).toEqual(["2/0"]);
});

for (const [name, run] of cases) {
  test(`the server: ${name}`, async () => {
    await using w = await world();
    await run(served(w));
  });
  test(`the pretend server: ${name}`, async () => {
    try {
      await run(pretend());
    } finally {
      silence(0);
    }
  });
}

/** A shelf whose book is not written from the given write on, as a browser that is full. */
function fullAfter(writes: number): Shelf & { room: number } {
  const shelf = memoryShelf();
  const own = {
    ...shelf,
    room: writes,
    change(edit: Parameters<Shelf["change"]>[0]) {
      if (own.room-- <= 0) throw new StoreFault();
      return shelf.change(edit);
    },
  };
  return own;
}
test("a browser that is full keeps no half of an order, and nothing is sent", async () => {
  const eye = watched(pretend());
  const shelf = fullAfter(0);
  let ref = "";
  const hold = shelf.hold;
  shelf.hold = (id, held) => {
    ref = id;
    hold(id, held);
  };
  await expect(
    browserOf(eye.side, "shipper", { shelf }).api.create(DRAFT, "one"),
  ).rejects.toBeInstanceOf(StoreFault);
  expect(ref).toMatch(/^p[0-9a-f]{32}$/);
  expect([shelf.held(ref), shelf.book().written, eye.asked]).toEqual([undefined, {}, []]);
});
test("a plan that could not be kept leaves the text of the one before", async () => {
  const side = pretend();
  const shelf = fullAfter(1000);
  const { shipper, id } = await written(side, DRAFT, browserOf(side, "shipper", { shelf }));
  const text = shelf.held(id)?.order;
  shelf.room = 0;
  const other = { ...DRAFT, orderFile: DRAFT.orderFile.replace("400", "401") };
  await expect(shipper.api.savePlan(id, 0, other)).rejects.toBeInstanceOf(StoreFault);
  expect(shelf.held(id)?.order).toBe(text as string);
  shelf.room = 1000;
  expect((await shipper.api.get(id)).orderFile).toBe(text as string);
});
test("a name of more than one line, or of none, is not kept", async () => {
  const { api, shelf } = browserOf(pretend(), "hub");
  await api.nameCompany("Hollin Hub");
  for (const name of ["", "  ", "a\nb", "x".repeat(61)])
    await expect(api.nameCompany(name)).rejects.toMatchObject({
      message: "Use one line of at most 60 characters.",
    });
  expect(shelf.book().names).toEqual({ [address("hub")]: "Hollin Hub" });
});
test("the older orders come after the last private one, page by page", async () => {
  const side = pretend();
  const asked: unknown[] = [];
  const at = side.now();
  let stale = false;
  const older = {
    async list(before?: string) {
      asked.push(before);
      return {
        shipments: [{ id: before ? "older 2" : "older 1" }],
        next: before ? null : "p~1/x",
        ledger: { ledger: 9, at: at + 60, stale, reason: stale ? "RPC_DOWN" : null },
      };
    },
  } as unknown as ShipApi;
  const api = withPrivate(seatOf("shipper"), older, side.wire("shipper"), side.reader, memoryShelf());
  const { id } = await api.create(DRAFT, "one");
  const first = await api.list();
  expect(first.shipments.map((s) => s.id)).toEqual([id, "older 1"]);
  // The page has one clock, and it is the newest one. It is not called fresh while half of the list is old.
  expect(first.ledger).toMatchObject({ at: at + 60, stale: false });
  stale = true;
  expect((await api.list()).ledger).toMatchObject({ stale: true, reason: "RPC_DOWN" });
  asked.pop();
  const second = await api.list(first.next as string);
  expect([second.shipments.map((s) => s.id), second.next]).toEqual([["older 2"], null]);
  expect(asked).toEqual([undefined, "p~1/x"]);
});
test("an older order's invitation goes the older way, with the name that its pages read there", async () => {
  const side = pretend();
  const told: unknown[] = [];
  const older = {
    preview: async (token: string) => told.push(["preview", token]),
    nameCompany: async (name: string) => told.push(["name", name]),
    accept: async (token: string) => {
      told.push(["accept", token]);
      return { id: "older" };
    },
  } as unknown as ShipApi;
  const shelf = memoryShelf();
  const api = withPrivate(seatOf("hub"), older, side.wire("hub"), side.reader, shelf);
  const token = "A".repeat(43);
  await api.preview(token);
  expect(await api.accept(token)).toEqual({ id: "older" });
  await api.nameCompany("Hollin Hub");
  expect(await api.accept(token)).toEqual({ id: "older" });
  expect(told).toEqual([
    ["preview", token],
    ["accept", token],
    ["name", "Hollin Hub"],
    ["accept", token],
  ]);
  expect(shelf.book().taken).toEqual({});
});
test("what is no refusal of the server is given on as it is", async () => {
  const { shipper, id } = await written(pretend());
  const broken = Error("The network went away");
  const { api } = browserOf(refusing(pretend(), "get", broken), "shipper", { shelf: shipper.shelf });
  await expect(api.get(id)).rejects.toBe(broken);
});
