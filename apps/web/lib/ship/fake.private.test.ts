// The pretend world with a private order as its sample, as the pretend build shows it.
import { afterEach, expect, test } from "bun:test";
import { isRef } from "@steed/sdk/private";
import {
  FAKE_KEY,
  fakePlay,
  fakeWorld,
  playWorld,
  type storedWorld as Stored,
  storedWorld,
  type World,
} from "./fake";
import { makePlay } from "./play";
import { BOOK_KEY, browserShelf } from "./private/book";
import { memoryShelf } from "./private/fake-wire";
import { DRAFT, SEATS, START } from "./sample";
import { ShipFault, STORE_KEY } from "./types";

const XLM = 10_000_000n;
const before = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
/** A browser's own storage. full: it keeps nothing. */
function browser(full = false) {
  const kept = new Map<string, string>();
  const storage = {
    getItem: (key: string) => kept.get(key) ?? null,
    setItem(key: string, value: string) {
      if (full) throw Error("QuotaExceededError");
      kept.set(key, value);
    },
    removeItem: (key: string) => void kept.delete(key),
  };
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: storage });
  return kept;
}
afterEach(() => {
  if (before) Object.defineProperty(globalThis, "localStorage", before);
  else Reflect.deleteProperty(globalThis, "localStorage");
});
/** One tab. Its storage goes with it. */
function tab() {
  const kept = new Map<string, string>();
  return {
    kept,
    getItem: (key: string) => kept.get(key) ?? null,
    setItem: (key: string, value: string) => void kept.set(key, value),
  };
}
const open = (from: Parameters<typeof Stored>[0], now: () => number, shelf = browserShelf) =>
  storedWorld(from, now, { sample: "private", shelf });
const seatOf = (w: World, key: string) => {
  const seat = w.seats[SEATS.findIndex((s) => s.key === key)];
  if (!seat) throw Error("No such company");
  return seat;
};
const as = (w: World, key: string) => w.api.as(seatOf(w, key).signer.address, seatOf(w, key));
const code = (work: Promise<unknown>) =>
  work.then(
    () => "it was taken",
    (error) => (error instanceof ShipFault ? `${error.status} ${error.code}` : String(error)),
  );

test("the private sample is Order 204, with every company in and nothing locked", async () => {
  const world = await fakeWorld(() => START, {}, undefined, { sample: "private" });
  const older = await fakeWorld(() => START);
  expect([isRef(world.id), older.id]).toEqual([true, "fake-1"]);
  const [mine, theirs] = [
    await as(world, "shipper").get(world.id),
    await as(older, "shipper").get(older.id),
  ];
  expect(mine).toMatchObject({
    privacy: "open",
    number: "204",
    goods: theirs.goods,
    shipmentId: expect.any(String),
  });
  expect(mine.orderFile).toBe(world.order);
  const said = ({ trips, stops }: typeof mine) => [
    trips.map((t) => [t.position, t.status, t.mode, t.carrier, t.giver, t.receiver, t.terms]),
    stops.map((s) => [s.position, s.name, s.place, s.company]),
  ];
  expect(said(mine)).toEqual(said(theirs));
  expect(world.kept.shipment(world.id)).toMatchObject({ key: world.key, box: world.box, stops: 4 });
  // Each company reads its own part. One that is not in the order reads nothing.
  expect((await as(world, "carrier2").get(world.id)).trips.map((t) => t.position)).toEqual([2]);
  expect((await as(world, "hub").get(world.id)).trips.map((t) => t.position)).toEqual([1, 2]);
  expect(await code(as(world, "carrier2b").get(world.id))).toBe("404 NOT_FOUND");
  // The pretend server holds none of its words, no name of its companies and no secret.
  const held = JSON.stringify(world.dump().api);
  const words = [
    ...["number", "Vaccine", "Harbor Street", "West pier", "Keep between", world.key, world.box],
    ...SEATS.map((s) => s.name),
    ...DRAFT.trips.map((t) => `"${t.bonus}"`),
  ];
  expect(words.filter((word) => held.includes(word))).toEqual([]);
});

test("the private sample is played from the lock to the proof, and again after a reload", async () => {
  let now = START;
  browser();
  const own = tab();
  const first = await open(own, () => now);
  const play = fakePlay(first, "an id that the world does not know");
  await play.ready;
  expect(play.get().shipment.id).toBe(first.id);
  expect((await play.get().press("lock", 1)).kind).toBe("ok");
  expect(first.chain.held()).toBe(235n * XLM);
  now += 5;
  await play.get().press("pickup", 1);
  expect(first.chain.held()).toBe(225n * XLM);

  const next = await open(own, () => now);
  expect([next.id, next.key, next.box, next.order]).toEqual([
    first.id,
    first.key,
    first.box,
    first.order,
  ]);
  const again = fakePlay(next, next.id);
  await again.ready;
  expect(again.get().shipment.trips.map((t) => t.status)).toEqual(["moving", "open", "open"]);
  now += 15;
  expect((await again.get().press("deliver", 1)).kind).toBe("ok");
  expect((await again.get().press("prove", 1)).kind).toBe("ok");
  expect(again.get().shipment.trips[0]?.status).toBe("cold");
  // Another private order in the same world is played as itself.
  const { id } = await as(next, "shipper").create(DRAFT, "another");
  const other = fakePlay(next, id);
  await other.ready;
  expect(other.get().shipment.id).toBe(id);
});

test("a browser that lost its orders has the tab's sample again after a reload, as far as it was", async () => {
  let now = START;
  const kept = browser();
  const own = tab();
  const first = await open(own, () => now);
  const play = fakePlay(first, first.id);
  await play.ready;
  await play.get().press("lock", 1);
  await as(first, "carrier2b").nameCompany("Marlow Haulage");
  const text = kept.get(BOOK_KEY);
  now += 60;
  for (const gone of [[BOOK_KEY], [STORE_KEY], [BOOK_KEY, STORE_KEY]]) {
    for (const key of gone) kept.delete(key);
    const next = await open(own, () => now);
    const seen = await as(next, "shipper").get(first.id);
    expect(seen.trips.map((t) => t.status)).toEqual(["open", "open", "open"]);
    expect(seen.trips.map((t) => t.carrier?.name)).toEqual(SEATS.slice(1, 4).map((s) => s.name));
    expect((await as(next, "hub").get(first.id)).stops[1]?.name).toBe("Pier 9 Cold Store");
    expect(browserShelf.held(first.id)).toMatchObject({ key: first.key, box: first.box, stops: 4 });
    expect(JSON.parse(kept.get(BOOK_KEY) ?? "{}").written).toEqual(JSON.parse(text ?? "{}").written);
  }
  // What another order of this browser says stays as it was.
  const { id } = await as(await open(own, () => now), "shipper").create(DRAFT, "mine");
  const plan = browserShelf.book().written[id];
  kept.delete(STORE_KEY);
  await open(own, () => now);
  expect(browserShelf.book().written[id]).toEqual(plan as NonNullable<typeof plan>);
});

test("a new tab has a sample of its own, and leaves the other tab's as it is", async () => {
  browser();
  const [a, b] = [tab(), tab()];
  const one = await open(a, () => START);
  const play = fakePlay(one, one.id);
  await play.ready;
  await play.get().press("lock", 1);
  const two = await open(b, () => START);
  expect(two.id).not.toBe(one.id);
  expect((await as(two, "shipper").get(two.id)).trips.map((t) => t.status)).toEqual(
    Array(3).fill("planned"),
  );
  expect((await as(one, "shipper").get(one.id)).trips.map((t) => t.status)).toEqual(
    Array(3).fill("open"),
  );
  expect((await as(two, "shipper").list()).shipments.map((s) => s.id)).toEqual([two.id]);
});

test("a browser that keeps nothing can still look at the sample", async () => {
  browser(true);
  const own = tab();
  const world = await storedWorld(own, () => START, { sample: "private" });
  expect((await as(world, "shipper").get(world.id)).number).toBe("204");
  const after = await storedWorld(own, () => START, { sample: "private" });
  expect(after.id).toBe(world.id);
  expect((await as(after, "depot").get(world.id)).trips.map((t) => t.position)).toEqual([2, 3]);
  expect(own.kept.has(FAKE_KEY)).toBe(true);
});

test("an older sample stays an older order, beside new ones that are private", async () => {
  const shelf = memoryShelf();
  const world = await fakeWorld(() => START, {}, undefined, { shelf });
  const api = as(world, "shipper");
  const older = await api.get(world.id);
  expect([world.id, older.privacy, older.number]).toEqual(["fake-1", undefined, "204"]);
  const { id } = await api.create(DRAFT, "new");
  expect(isRef(id)).toBe(true);
  expect((await api.list()).shipments.map((s) => [s.id, s.number, s.privacy])).toEqual([
    [id, "204", "open"],
    ["fake-1", "204", undefined],
  ]);
  // Its name is on the server for the older order's sake, and it stays there.
  expect(await api.company()).toMatchObject({ name: "Alder Vale Medical" });
  await Bun.sleep(0);
  expect(world.api.dump().names.get(older.me)).toBe("Alder Vale Medical");
  // Without a shelf a world is what it was before there were private orders.
  const plain = await fakeWorld(() => START);
  expect((await as(plain, "shipper").create(DRAFT, "new")).id).toBe("fake-2");
});

test("the trip page of a private order gives out no logger link, and an older order's does", async () => {
  // The browser that wrote and locked the order, and has the key of no carrier.
  const links = async (sample?: "private") => {
    const world = await fakeWorld(() => START, {}, undefined, { sample });
    const all = fakePlay(world, world.id);
    await all.ready;
    expect((await all.get().press("lock", 1)).kind).toBe("ok");
    const { seats, ...rest } = playWorld(world);
    const play = makePlay({ ...rest, seats: seats.slice(0, 1) }, world.id);
    await play.ready;
    return [1, 2, 3].map((n) => play.get().logger.hand(n) !== null);
  };
  expect(await links()).toEqual([true, true, true]);
  // Its carrier reads the key in its own page.
  expect(await links("private")).toEqual([false, false, false]);
});
