// What a browser does when something between it and the order fails: no way to lock, no room to keep anything, no
// answer, a refusal, another tab, a server that lies. Nothing readable leaves, nothing is locked twice, and nothing is
// signed for a company, an address or an amount that is not the shipper's own plan.
import { afterEach, expect, test } from "bun:test";
import type { PrivateWire } from "@steed/sdk/private-wire";
import type { Draft } from "@steed/sdk/shipment-wire";
import { wholeId } from "../../../apps/web/lib/ship/agreed.ts";
import { silence } from "../../../apps/web/lib/ship/fake.ts";
import { emptyBook, memoryShelf } from "../../../apps/web/lib/ship/private/fake-wire.ts";
import { DRAFT } from "../../../apps/web/lib/ship/sample.ts";
import { StoreFault } from "../../../apps/web/lib/ship/store.ts";
import { ShipFault } from "../../../apps/web/lib/ship/types.ts";
import { between, browserOf, deskChain, deskOf, filled, press, written } from "./private-desk.ts";
import { EVERYBODY, fault, pretend, type Side } from "./private-world.ts";
import { address, type Who } from "./world.ts";

afterEach(() => silence(0));
const silent = () => new ShipFault(0, "NO_ANSWER", "Steed is not answering.", true);
const refusal = () => new ShipFault(429, "LIMIT_EXCEEDED", "Too many.");
const thrown = (work: Promise<unknown>) =>
  work.then(
    () => null,
    (error: unknown) => error,
  );
/** Counts what one company asks of the server, by method, with what it sent. */
function watched(side: Side, who: Who) {
  const sent: [string, string][] = [];
  const watching: Side = {
    ...side,
    wire(other) {
      const wire = side.wire(other);
      if (other !== who) return wire;
      return new Proxy(wire, {
        get(from, name: keyof PrivateWire) {
          const method: unknown = Reflect.get(from, name);
          if (typeof method !== "function") return method;
          return (...given: unknown[]) => {
            sent.push([name, JSON.stringify(given)]);
            return method(...given);
          };
        },
      });
    },
  };
  return { side: watching, sent };
}
/** One call of a method fails. after: the server has done it all the same. */
function failing(
  side: Side,
  who: Who,
  name: keyof PrivateWire,
  error: () => unknown,
  { after = false, times = 1, from = 0 } = {},
) {
  let calls = 0;
  return between(side, who, (wire) => ({
    [name]: async (...given: unknown[]) => {
      const n = calls++;
      const fails = n >= from && n < from + times;
      if (fails && !after) throw error();
      const answer = await (wire[name] as (...given: unknown[]) => Promise<unknown>)(...given);
      if (fails) throw error();
      return answer;
    },
  }));
}

test("without a way to lock, a new order and an answer stop before anything is sent", async () => {
  const ground = pretend();
  const { tokens, id } = await filled(ground);
  const { side, sent } = watched(ground, "shipper");
  const real = globalThis.crypto;
  const random = { getRandomValues: real.getRandomValues.bind(real), randomUUID: real.randomUUID };
  const shipper = browserOf(side, "shipper");
  const anybody = browserOf(ground, "hub");
  Object.defineProperty(globalThis, "crypto", { configurable: true, writable: true, value: random });
  try {
    const error = await thrown(shipper.api.create(DRAFT, "one"));
    expect(error).toBeInstanceOf(ShipFault);
    expect((error as ShipFault).message).toBe(
      "This browser cannot lock an order, so nothing was sent. Open Steed over https in a newer browser.",
    );
    for (const work of [
      anybody.api.accept(tokens.get("stop:1") as string),
      anybody.api.preview(tokens.get("stop:1") as string),
    ])
      expect(await fault(work)).toBe("409 NO_LOCK");
  } finally {
    Object.defineProperty(globalThis, "crypto", { configurable: true, writable: true, value: real });
  }
  // Locking that fails in the middle is the same: nothing left, nothing kept, and the readable way was not tried.
  const encrypt = SubtleCrypto.prototype.encrypt;
  SubtleCrypto.prototype.encrypt = () => Promise.reject(new Error("The device is out of keys"));
  try {
    expect(await fault(shipper.api.create(DRAFT, "one"))).toBe("409 NO_LOCK");
    // A box that comes back as something else is no mistake in what was typed.
    SubtleCrypto.prototype.encrypt = async () => new ArrayBuffer(1040);
    expect(await fault(shipper.api.create(DRAFT, "one"))).toBe("409 NO_LOCK");
  } finally {
    SubtleCrypto.prototype.encrypt = encrypt;
  }
  expect([sent, shipper.asked, shipper.shelf.book()]).toEqual([[], [], emptyBook()]);
  expect(id).toMatch(/^p/);
});

test("a browser that keeps nothing writes, accepts and locks nothing", async () => {
  const ground = pretend();
  let keeps = false;
  const { side, sent } = watched(ground, "shipper");
  const shipper = browserOf(side, "shipper", { shelf: memoryShelf({}, { keeps: () => keeps }) });
  expect(await thrown(shipper.api.create(DRAFT, "one"))).toBeInstanceOf(StoreFault);
  expect(await thrown(shipper.api.nameCompany("Alder Vale"))).toBeInstanceOf(StoreFault);
  // One that says nothing about it is caught by reading back.
  const quiet = memoryShelf();
  const forgets = { ...quiet, change: () => emptyBook() };
  expect(
    await thrown(browserOf(side, "shipper", { shelf: forgets }).api.create(DRAFT, "one")),
  ).toBeInstanceOf(StoreFault);
  const loses = { ...quiet, hold: () => {} };
  expect(
    await thrown(browserOf(side, "shipper", { shelf: loses }).api.create(DRAFT, "one")),
  ).toBeInstanceOf(StoreFault);
  expect([sent, shipper.asked]).toEqual([[], []]);

  keeps = true;
  const { id } = await shipper.api.create(DRAFT, "one");
  const [link] = await shipper.api.invite(id, [{ slot: "stop:1", label: "Hub" }]);
  const token = link?.token as string;
  const hub = watched(ground, "hub");
  for (const shelf of [memoryShelf({}, { keeps: () => false }), forgets])
    expect(await thrown(browserOf(hub.side, "hub", { shelf }).api.accept(token))).toBeInstanceOf(
      StoreFault,
    );
  expect(hub.sent).toEqual([]);
  // And the plan of an order that this browser can no longer write down goes nowhere either.
  keeps = false;
  sent.length = 0;
  expect(await thrown(shipper.api.savePlan(id, 0, { ...DRAFT, trips: DRAFT.trips }))).toBeInstanceOf(
    StoreFault,
  );
  expect(await thrown(shipper.api.invite(id, [{ slot: "stop:2", label: "x" }]))).toBeInstanceOf(
    StoreFault,
  );
  expect(sent.map(([name]) => name)).toEqual(["get", "get"]);
});

test("a browser that stops keeping things in the middle of a lock sends no waybill", async () => {
  const ground = pretend();
  let keeps = true;
  const { side, sent } = watched(ground, "shipper");
  const shelf = memoryShelf({}, { keeps: () => keeps });
  const order = await filled(ground, { shipper: browserOf(side, "shipper", { shelf }) });
  const ledger = deskChain(side);
  const desk = deskOf(order.shipper, ledger);
  const seen = await order.shipper.api.get(order.id);
  desk.sealed.keep(order.id, desk.sealed.of(order.id) ?? idOf(seen), 4);
  keeps = false;
  sent.length = 0;
  const lock = await thrown(press(desk, seen));
  expect(lock).toBeInstanceOf(StoreFault);
  expect(sent.map(([name]) => name).filter((name) => name !== "get")).toEqual([]);
  expect(ledger.sent).toEqual([]);
});

test("silence after a new order leaves one order, and a refusal leaves none", async () => {
  for (const after of [false, true]) {
    const ground = pretend();
    const side = failing(ground, "shipper", "create", silent, { after });
    const shipper = browserOf(side, "shipper");
    expect(await fault(shipper.api.create(DRAFT, "one"))).toBe("0 NO_ANSWER");
    const [ref] = Object.keys(shipper.shelf.book().written) as [string];
    expect(shipper.shelf.book().written[ref]?.sent).toBe(false);
    // The list sends it again by itself, and the same press gives the same order.
    expect((await shipper.api.list()).shipments.map((s) => [s.id, s.number])).toEqual([[ref, "204"]]);
    expect((await shipper.api.create(DRAFT, "one")).id).toBe(ref);
    expect(Object.keys(shipper.shelf.book().written)).toEqual([ref]);
  }
  const side = failing(pretend(), "shipper", "create", refusal);
  const shipper = browserOf(side, "shipper");
  expect(await fault(shipper.api.create(DRAFT, "one"))).toBe("429 TOO_MANY");
  expect(shipper.shelf.book()).toEqual(emptyBook());
  const { id } = await shipper.api.create(DRAFT, "one");
  expect((await shipper.api.get(id)).number).toBe("204");
  // Two presses at once are one order.
  const [a, b] = await Promise.all([shipper.api.create(DRAFT, "two"), shipper.api.create(DRAFT, "two")]);
  expect(a.id).toBe(b.id);
});

test("an invitation that nobody heard of is sent again, and a refused one changes nothing", async () => {
  for (const after of [false, true]) {
    const ground = pretend();
    const side = failing(ground, "shipper", "invite", silent, { after });
    const shipper = browserOf(side, "shipper");
    const { id } = await shipper.api.create(DRAFT, "one");
    expect(await fault(shipper.api.invite(id, [{ slot: "stop:1", label: "Hub" }]))).toBe("0 NO_ANSWER");
    const [kept] = (await shipper.api.get(id)).invites ?? [];
    expect(kept?.slot).toBe("stop:1");
    await browserOf(ground, "hub").api.accept(kept?.token as string);
    expect((await shipper.api.get(id)).stops[1]?.company?.address).toBe(address("hub"));
  }
  const ground = pretend();
  const side = failing(ground, "shipper", "invite", refusal, { from: 1 });
  const shipper = browserOf(side, "shipper");
  const { id } = await shipper.api.create(DRAFT, "one");
  const [link] = await shipper.api.invite(id, [{ slot: "stop:1", label: "Hub" }]);
  const wanted = [
    { slot: "stop:1", label: "Other" },
    { slot: "stop:2", label: "New" },
  ];
  expect(await fault(shipper.api.invite(id, wanted))).toBe("429 TOO_MANY");
  // The older link still stands and still opens.
  expect((await shipper.api.get(id)).invites).toMatchObject([
    { slot: "stop:1", label: "Hub", token: link?.token },
  ]);
  await browserOf(ground, "hub").api.accept(link?.token as string);
  expect((await shipper.api.get(id)).invites?.[0]?.acceptedBy?.address).toBe(address("hub"));
});

/** An order whose pages are so long that its invitations take more than one request. */
const long: Draft = {
  ...DRAFT,
  orderFile: JSON.stringify({
    ...JSON.parse(DRAFT.orderFile),
    goods: Array.from({ length: 20 }, (_, n) => ({
      name: `${n} ${"y".repeat(320)}`,
      quantity: 1,
      unit: "box",
    })),
  }),
};
test("invitations that do not fit one request go out in several, and one that was sent stays", async () => {
  const ground = pretend();
  const { side, sent } = watched(ground, "shipper");
  const shipper = browserOf(side, "shipper");
  const { id } = await shipper.api.create(long, "one");
  const wanted = EVERYBODY.map(([slot]) => ({ slot, label: slot }));
  await shipper.api.invite(id, wanted);
  const sizes = sent.filter(([name]) => name === "invite").map(([, body]) => body.length);
  expect(sizes.length).toBeGreaterThan(1);
  for (const size of sizes) expect(size).toBeLessThan(65_536);
  expect((await shipper.api.get(id)).invites).toHaveLength(7);

  const half = failing(ground, "shipper", "invite", refusal, { from: 1 });
  const other = browserOf(half, "shipper");
  const { id: next } = await other.api.create(long, "one");
  expect(await fault(other.api.invite(next, wanted))).toBe("429 TOO_MANY");
  const { invites = [] } = await other.api.get(next);
  expect(invites.length).toBeGreaterThan(0);
  expect(invites.length).toBeLessThan(7);
  for (const { token } of invites) await browserOf(ground, "hub").api.preview(token as string);
  // What was refused is offered again with the next press.
  const missing = wanted.filter(({ slot }) => !invites.some((i) => i.slot === slot));
  await other.api.invite(next, missing);
  expect((await other.api.get(next)).invites).toHaveLength(7);
});

test("pages that nobody waits for wait their turn after a refusal, and a lock does not wait", async () => {
  const ground = pretend();
  const { side, sent } = watched(failing(ground, "shipper", "pages", silent, { times: 2 }), "shipper");
  const shipper = browserOf(side, "shipper");
  const { id } = await shipper.api.create(DRAFT, "one");
  const [link] = await shipper.api.invite(id, [{ slot: "stop:1", label: "Hub" }]);
  await browserOf(ground, "hub").api.accept(link?.token as string);
  const pages = () => sent.filter(([name]) => name === "pages").length;
  await shipper.api.get(id);
  await shipper.api.get(id);
  expect(pages()).toBe(1);
  const real = Date.now;
  try {
    Date.now = () => real() + 31_000;
    await shipper.api.get(id);
    expect(pages()).toBe(2);
    Date.now = () => real() + 62_000;
    await shipper.api.get(id);
    await shipper.api.get(id);
    expect(pages()).toBe(3);
  } finally {
    Date.now = real;
  }
  expect((await browserOf(ground, "hub").api.list()).shipments).toHaveLength(1);
});

test("two tabs of the shipper write their pages one over the other, and neither loses a company", async () => {
  const ground = pretend();
  const [state, book] = [{ shipments: {} }, emptyBook()];
  const shelf = () => memoryShelf({}, { state, book });
  const one = browserOf(ground, "shipper", { shelf: shelf() });
  const { id } = await one.api.create(DRAFT, "one");
  const links = await one.api.invite(
    id,
    EVERYBODY.map(([slot]) => ({ slot, label: slot })),
  );
  for (const [n, [, who]] of EVERYBODY.entries())
    await browserOf(ground, who).api.accept(links[n]?.token as string);
  // The other tab has an older book in its hand, and its numbers are too low.
  const old = structuredClone(book);
  await one.api.get(id);
  const two = browserOf(ground, "shipper", { shelf: memoryShelf({}, { state, book: old }) });
  const seen = await two.api.get(id);
  expect(seen.invites?.every((i) => i.acceptedBy)).toBe(true);
  const revision = old.written[id]?.revision ?? 0;
  expect(revision).toBeGreaterThan(book.written[id]?.revision ?? 0);
  expect(Object.keys(old.written[id]?.wrote ?? {})).toHaveLength(7);
});

test("an answer that the server refused is no place here, and silence is found out with the next press", async () => {
  const ground = pretend();
  const { shipper, id } = await written(ground);
  const [link] = await shipper.api.invite(id, [{ slot: "stop:1", label: "Hub" }]);
  const token = link?.token as string;
  const shelf = memoryShelf();
  const no = browserOf(failing(ground, "hub", "accept", refusal), "hub", { shelf });
  expect(await fault(no.api.accept(token))).toBe("429 TOO_MANY");
  expect(shelf.book().taken[id] ?? []).toEqual([]);
  for (const after of [false, true]) {
    const other = pretend();
    const own = await written(other);
    const [place] = await own.shipper.api.invite(own.id, [{ slot: "stop:1", label: "Hub" }]);
    const next = memoryShelf();
    const hub = browserOf(failing(other, "hub", "accept", silent, { after }), "hub", { shelf: next });
    expect(await fault(hub.api.accept(place?.token as string))).toBe("0 NO_ANSWER");
    // The key stays: if the answer arrived, this is the only place that has it.
    expect(next.book().taken[own.id]).toHaveLength(1);
    expect(await hub.api.accept(place?.token as string)).toEqual({ id: own.id });
    expect((await hub.api.get(own.id)).privacy).toBe("open");
  }
  // A server that hands back somebody else's words is not believed.
  const [other] = await shipper.api.invite(id, [{ slot: "stop:2", label: "Depot" }]);
  const changed = between(ground, "depot", (wire) => ({
    accept: async (answer) => {
      const { ref, seat } = await wire.accept(answer);
      return { ref, seat: { ...seat, signs: address("hub") } };
    },
  }));
  expect(await fault(browserOf(changed, "depot").api.accept(other?.token as string))).toBe(
    "409 NOT_MINE",
  );
});

/** Each step of a lock that comes before the lock itself can fail, get lost, or lose its answer. */
const steps: [string, keyof PrivateWire, () => unknown, boolean][] = (
  ["pages", "waybill"] as const
).flatMap((name) => [
  [`${name}: refused`, name, refusal, false],
  [`${name}: lost`, name, silent, false],
  [`${name}: done, and nobody said so`, name, silent, true],
]);
for (const [title, name, error, after] of steps)
  test(`a lock stops before it sends anything, and the next press sends each lock once. ${title}`, async () => {
    for (const from of [0, 1, 2]) {
      const ground = pretend();
      const order = await filled(ground);
      const seen = await order.shipper.api.get(order.id);
      const side = failing(ground, "shipper", name, error, { from, after });
      const shipper = browserOf(side, "shipper", { shelf: order.shipper.shelf });
      const ledger = deskChain(side);
      const desk = deskOf(shipper, ledger);
      expect(await thrown(press(desk, seen))).toBeInstanceOf(ShipFault);
      expect(ledger.sent).toEqual([]);
      // What the server refused is not registered. After silence it may be, and the browser remembers its id.
      const { trips = [] } = shipper.shelf.book().written[order.id] ?? {};
      expect(trips.filter((t) => t.waybillId)).toHaveLength(error === refusal ? from : from + 1);
      const lock = await press(desk, await shipper.api.get(order.id));
      expect(lock).toMatchObject({ answer: { kind: "ok" }, locked: [1, 2, 3] });
      expect(ledger.sent).toHaveLength(3);
      // When a trip is locked, every company of it has its keys already.
      const carrier = await order.of("carrier1").api.get(order.id);
      expect(carrier.trips[0]?.status).toBe("open");
      expect(
        Object.keys(order.of("carrier1").shelf.book().taken[order.id]?.[0]?.page?.seeds ?? {}),
      ).toEqual(["1/0"]);
    }
  });
test("a transaction that is lost, or lands without an answer, is never locked a second time", async () => {
  for (const lands of [false, true]) {
    const side = pretend();
    const order = await filled(side);
    const ledger = deskChain(side);
    const { send } = ledger.chain;
    let calls = 0;
    ledger.chain.send = async (act, by) => {
      if (calls++ !== 1) return send(act, by);
      if (lands) await send(act, by);
      return { kind: "silent", why: "down" } as never;
    };
    const desk = deskOf(order.shipper, ledger);
    const seen = await order.shipper.api.get(order.id);
    const lock = await press(desk, seen);
    expect(lock.locked).toEqual(lands ? [1, 2, 3] : [1]);
    const again = await press(desk, await order.shipper.api.get(order.id));
    expect([again.answer.kind, again.locked]).toEqual(["ok", lands ? [] : [2, 3]]);
    const ids = ledger.sent.map((t) => t.nonce);
    expect([ids.length, new Set(ids).size]).toEqual([3, 3]);
  }
});

const idOf = (seen: Awaited<ReturnType<ReturnType<typeof browserOf>["api"]["get"]>>) =>
  wholeId(seen, seen.key as string, address("shipper")) as string;
