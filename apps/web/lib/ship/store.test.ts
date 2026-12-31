import { afterEach, beforeEach, expect, test } from "bun:test";
import { invitation } from "./invitation";
import { canStore, change, keepLinks, linksOf, StoreFault, stored, watchStore } from "./store";
import { STORE_KEY } from "./types";

/** Storage that holds at most room characters, as a browser with little space left does. */
function memory(room = Number.POSITIVE_INFINITY) {
  const held = new Map<string, string>();
  return {
    held,
    getItem: (key: string) => held.get(key) ?? null,
    setItem(key: string, value: string) {
      if (value.length > room) throw new DOMException("full", "QuotaExceededError");
      held.set(key, value);
    },
    removeItem: (key: string) => void held.delete(key),
  };
}
const put = (storage: unknown) =>
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    ...(typeof storage === "function" ? { get: storage as () => unknown } : { value: storage }),
  });
const before = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
let storage = memory();
beforeEach(() => {
  storage = memory();
  put(storage);
});
afterEach(() => {
  if (before) Object.defineProperty(globalThis, "localStorage", before);
  else Reflect.deleteProperty(globalThis, "localStorage");
});
const secret = "ab".repeat(32);

test("everything sits under one key and comes back after a reload", () => {
  change((s) => {
    s.companies.push({ seat: 1, secret });
    s.shipments["id-1"] = { key: "4b", box: "b0", order: "{}" };
    s.runs.w1 = {
      readings: [{ at: 5, centi: 460, opened: true }],
      salt: "01",
      refusals: [{ press: "changeAnswer", hash: "h" }],
    };
    s.loggers["id-1/2"] = "cd";
  });
  expect([...storage.held.keys()]).toEqual([STORE_KEY]);
  const again = memory();
  again.held.set(STORE_KEY, storage.held.get(STORE_KEY) as string);
  put(again);
  expect(stored()).toEqual({
    companies: [{ seat: 1, secret }],
    shipments: { "id-1": { key: "4b", box: "b0", order: "{}" } },
    runs: {
      w1: {
        readings: [{ at: 5, centi: 460, opened: true }],
        salt: "01",
        refusals: [{ press: "changeAnswer", hash: "h" }],
      },
    },
    loggers: { "id-1/2": "cd" },
    receipts: {},
    acting: null,
    wallet: null,
    feeKey: null,
    passkeys: {},
    links: {},
    aside: [],
  });
});

test("a change starts from what another tab wrote", () => {
  change((s) => s.companies.push({ seat: 1, secret }));
  const other = JSON.parse(storage.held.get(STORE_KEY) as string);
  other.companies.push({ seat: 2, secret });
  storage.held.set(STORE_KEY, JSON.stringify(other));
  change((s) => s.companies.push({ seat: 3, secret }));
  expect(stored().companies.map((c) => c.seat)).toEqual([1, 2, 3]);
});

test("a store that cannot keep a change says so and keeps the old one", () => {
  change((s) => s.companies.push({ seat: 1, secret }));
  const full = memory(storage.held.get(STORE_KEY)?.length);
  full.held.set(STORE_KEY, storage.held.get(STORE_KEY) as string);
  put(full);
  expect(() => change((s) => s.companies.push({ seat: 2, secret }))).toThrow(StoreFault);
  expect(stored().companies).toHaveLength(1);
  expect(canStore()).toBe(false);
});

test("a blocked storage is read as empty and cannot store", () => {
  put(() => {
    throw new DOMException("blocked", "SecurityError");
  });
  expect(stored().companies).toEqual([]);
  expect(canStore()).toBe(false);
  expect(() => change(() => {})).toThrow(StoreFault);
  // A browser that takes a write and forgets it.
  put({ getItem: () => null, setItem() {}, removeItem() {} });
  expect(canStore()).toBe(false);
  expect(() => change((s) => s.companies.push({ seat: 1, secret }))).toThrow(StoreFault);
});

test("asking whether there is room leaves the store as it was", () => {
  expect(canStore()).toBe(true);
  expect(storage.held.size).toBe(0);
  change((s) => s.companies.push({ seat: 1, secret }));
  const kept = storage.held.get(STORE_KEY);
  expect(canStore()).toBe(true);
  expect(storage.held.get(STORE_KEY)).toBe(kept as string);
});

test("text that is not a store is read as empty", () => {
  for (const text of ["", "{", "null", "[]", '{"companies":7,"runs":null}']) {
    storage.held.set(STORE_KEY, text);
    expect(stored()).toEqual({
      companies: [],
      shipments: {},
      runs: {},
      loggers: {},
      receipts: {},
      acting: null,
      wallet: null,
      feeKey: null,
      passkeys: {},
      links: {},
      aside: [],
    });
  }
});

test("an invitation link can be copied again after a reload, until its place is taken or emptied", () => {
  keepLinks("id-1", {
    "carrier:1": "https://steed.test/invite#a",
    "stop:0": "https://steed.test/invite#b",
  });
  keepLinks("id-2", { "stop:0": "https://steed.test/invite#c" });
  const again = memory();
  again.held.set(STORE_KEY, storage.held.get(STORE_KEY) as string);
  put(again);
  expect(linksOf("id-1")).toEqual({
    "carrier:1": "https://steed.test/invite#a",
    "stop:0": "https://steed.test/invite#b",
  });
  // A new link for the place takes the old one's place, also when the place was just emptied.
  keepLinks("id-1", { "carrier:1": "https://steed.test/invite#d" }, ["carrier:1", "stop:0"]);
  expect(linksOf("id-1")).toEqual({ "carrier:1": "https://steed.test/invite#d" });
  keepLinks("id-1", {}, ["carrier:1"]);
  expect(Object.keys(stored().links)).toEqual(["id-2"]);
  // Nothing to forget writes nothing, so a page that asks on every read wakes nobody.
  let heard = 0;
  const stop = watchStore(() => heard++);
  keepLinks("id-1", {}, ["carrier:1", "stop:0"]);
  stop();
  expect(heard).toBe(0);
  // A browser that keeps nothing still shows the page.
  put(memory(0));
  expect(() => keepLinks("id-3", { "stop:0": "x" })).not.toThrow();
  expect(linksOf("id-3")).toEqual({});
  storage.held.set(STORE_KEY, '{"links":{"id-1":7}}');
  put(storage);
  expect(linksOf("id-1")).toEqual({});
});

test("a watcher hears a change and a forget, and an unchanged store is the same object", async () => {
  // The page that deletes the keys writes nothing any more, so it is one of its own.
  const { change, forget, stored, watchStore }: typeof import("./store") = await import(
    `${"./store"}.ts?page=${crypto.randomUUID()}`
  );
  let heard = 0;
  const stop = watchStore(() => heard++);
  change((s) => s.companies.push({ seat: 1, secret }));
  expect(heard).toBe(1);
  expect(stored()).toBe(stored());
  invitation.keep(`#${"ab".repeat(32)}`, null);
  forget();
  // What this tab had open goes with the keys, also when a sign-out never answered.
  expect(invitation.link()).toBeNull();
  expect(heard).toBe(2);
  // Nothing stays but the mark that tells the other tabs of it.
  expect([...storage.held.keys()]).toEqual(["steed.ship.deleted"]);
  expect(stored().companies).toEqual([]);
  stop();
  expect(() => change(() => {})).toThrow("The keys were deleted in this browser. Load the page again.");
  expect(heard).toBe(2);
});

test("a passkey is kept only beside its own C address, and only whole", () => {
  const address = `C${"A".repeat(55)}`;
  const passkey = { credentialId: "Y3JlZA", publicKey: `B${"a".repeat(86)}`, ruleId: 0 };
  const read = (wallet: unknown) => {
    storage.held.set(STORE_KEY, JSON.stringify({ wallet }));
    return stored().wallet;
  };
  expect(read({ address, name: "Delta Pharma", passkey: { ...passkey, more: 1 } })).toEqual({
    address,
    name: "Delta Pharma",
    passkey,
  });
  expect(read({ address, name: null, passkey: { ...passkey, ruleId: 3 } })?.passkey?.ruleId).toBe(3);
  // An ordinary address signs by itself, so nothing of a passkey belongs to it.
  const ordinary = `G${"A".repeat(55)}`;
  expect(read({ address: ordinary, name: null, passkey })).toStrictEqual({
    address: ordinary,
    name: null,
  });
  for (const broken of [
    null,
    [],
    "x",
    { ...passkey, credentialId: "" },
    { ...passkey, credentialId: "a+b" },
    { ...passkey, credentialId: "a".repeat(256) },
    { ...passkey, publicKey: "Y3JlZA" },
    { ...passkey, publicKey: `A${"a".repeat(86)}` },
    { ...passkey, publicKey: 7 },
    { ...passkey, ruleId: -1 },
    { ...passkey, ruleId: 0.5 },
    { ...passkey, ruleId: 2 ** 32 },
    { ...passkey, ruleId: "0" },
  ])
    expect(read({ address, name: null, passkey: broken })).toStrictEqual({ address, name: null });
});

test("what has still to be read about a company is kept, and an unclear note counts as not checked", () => {
  const address = `C${"A".repeat(55)}`;
  const read = (unread: unknown) => {
    localStorage.setItem(STORE_KEY, JSON.stringify({ wallet: { address, name: null, unread } }));
    return stored().wallet?.unread;
  };
  expect(read({ shared: true, more: 1 })).toStrictEqual({ shared: true });
  expect(read({ shared: false, late: true })).toStrictEqual({ shared: false, late: true });
  for (const odd of [{}, { shared: "no" }, "yes", 7, true, { shared: null, late: 1 }])
    expect([odd, read(odd)]).toStrictEqual([odd, { shared: null }]);
  for (const none of [undefined, null, false]) expect(read(none)).toBeUndefined();
});
