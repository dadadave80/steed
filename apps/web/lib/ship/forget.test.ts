// "Delete the keys": what goes, what the browser refuses to let go, and who would write it back.
import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Chain, Waybill, WaybillTerms } from "@steed/sdk/waybill-types";
import { fakeSeats } from "./fake";
import { INVITATION_KEY, invitation, RESULT_KEY, resultLink } from "./invitation";
import { storeKept } from "./play";
import { BOOK_KEY, browserShelf, type Taken, type Written } from "./private/book";
import { noting } from "./sent";
import {
  askedForBackup,
  canStore,
  change,
  deletedElsewhere,
  forget as forgetHere,
  KEYS_DELETED,
  keepLinks,
  knowPasskeys,
  linksOf,
  outlived,
  StoreFault,
  stored,
  watchStore,
} from "./store";
import { STORE_KEY } from "./types";

const names = ["localStorage", "sessionStorage"] as const;
const before = names.map((name) => Object.getOwnPropertyDescriptor(globalThis, name));
const put = (name: (typeof names)[number], storage: PropertyDescriptor) =>
  Object.defineProperty(globalThis, name, { configurable: true, ...storage });
const memory = () => {
  const held = new Map<string, string>();
  return {
    held,
    getItem: (key: string) => held.get(key) ?? null,
    setItem: (key: string, value: string) => void held.set(key, value),
    removeItem: (key: string) => void held.delete(key),
  };
};
let local = memory();
let tab = memory();
beforeEach(() => {
  local = memory();
  tab = memory();
  put("localStorage", { value: local });
  put("sessionStorage", { value: tab });
});
afterEach(() => {
  invitation.drop();
  resultLink.drop();
  names.forEach((name, n) => {
    const was = before[n];
    if (was) Object.defineProperty(globalThis, name, was);
    else Reflect.deleteProperty(globalThis, name);
  });
});
/** Another page of the same browser: it has its own copy of store.ts, and the same storage. */
const page = async (): Promise<typeof import("./store")> =>
  import(`${"./store"}.ts?page=${crypto.randomUUID()}`);

const ref = `p${"a".repeat(32)}`;
const other = `p${"b".repeat(32)}`;
const WORDS = "Vaccine for the clinic";
const held = { key: "4b".repeat(32), box: "b0".repeat(32), order: `{"note":"${WORDS}"}` };
const written: Written = {
  company: "GA",
  request: "r",
  sent: true,
  createdAt: 1,
  editedAt: 1,
  edits: 0,
  revision: 1,
  trips: [],
  seats: [],
  wrote: {},
};
const taken: Taken = {
  company: "GA",
  slot: "stop:1",
  round: 1,
  seat: "5e".repeat(32),
  address: "GA",
  kept: null,
  page: null,
};
/** Everything that a browser can hold of private orders. */
function filled() {
  change((store) => {
    store.companies.push({ seat: 1, secret: "ab".repeat(32) });
  });
  browserShelf.hold(ref, held);
  browserShelf.logger(ref, 1, "5e".repeat(32));
  keepLinks(ref, { "stop:1": `https://steed.test/invite#i2.${"cd".repeat(32)}` });
  browserShelf.change((book) => {
    book.names.GA = WORDS;
    book.written[ref] = written;
    book.taken[ref] = [taken];
  });
  invitation.keep(`#i2.${"cd".repeat(32)}`, null);
  resultLink.keep(`#r1.${"ef".repeat(32)}`, null);
}
/** What is left anywhere, but for the mark of the deletion itself. */
const left = () =>
  [...local.held.keys(), ...tab.held.keys()].filter((key) => key !== "steed.ship.deleted");
const forget = async () => (await page()).forget();
const hash = "ab".repeat(32);
/** Everything that writes to this browser, as the pages call it. true: it says so when nothing was kept. */
const WRITES: [string, boolean, () => unknown][] = [
  [
    "a place",
    true,
    () => browserShelf.change((book) => void Object.assign(book.taken, { [ref]: [taken] })),
  ],
  [
    "a plan",
    true,
    () => browserShelf.change((book) => void Object.assign(book.written, { [ref]: written })),
  ],
  ["an order", true, () => browserShelf.hold(ref, held)],
  ["a logger", true, () => browserShelf.logger(ref, 1, "5e".repeat(32))],
  ["an older order", true, () => storeKept.saveShipment("0f8b6c1e", held)],
  ["an older logger", true, () => storeKept.saveSeed("0f8b6c1e", 1, "5e".repeat(32))],
  ["a note", true, () => storeKept.saveRun(hash, { readings: [], salt: "", refusals: [] })],
  [
    "a company",
    true,
    () => change((store) => void store.companies.push({ seat: 9, secret: "cd".repeat(32) })),
  ],
  // These have a page to go on with, so they do not throw.
  ["links", false, () => keepLinks(ref, { "stop:1": "https://steed.test/invite#a" })],
  ["known passkeys", false, () => knowPasskeys("CA", ["mark"])],
  ["a question asked", false, () => askedForBackup("CA", true)],
  ["room", false, () => expect(canStore()).toBe(false)],
];

test("the store, the book of private orders and what the tab has open all go", async () => {
  filled();
  let told = 0;
  const stop = resultLink.watch(() => told++);
  expect(left().sort()).toEqual([INVITATION_KEY, RESULT_KEY, BOOK_KEY, STORE_KEY].sort());
  expect(await forget()).toBe(true);
  stop();
  expect(left()).toEqual([]);
  // The page of a result that is open in this tab hears of it and shows nothing more.
  expect([invitation.link(), resultLink.link(), told]).toEqual([null, null, 1]);
  // The mark that stays says nothing but that there was a deletion.
  expect([...local.held].join()).toMatch(/^steed\.ship\.deleted,[0-9a-f-]{36}$/);
  expect(tab.held.size).toBe(0);
});

test("forgetting an empty browser works, also where there is no storage at all", async () => {
  expect(await forget()).toBe(true);
  put("localStorage", { value: undefined });
  put("sessionStorage", { value: undefined });
  expect(await forget()).toBe(true);
});

test("a browser that does not let go of something is never said to have deleted it", async () => {
  for (const [storage, key] of [
    [() => local, STORE_KEY],
    [() => local, BOOK_KEY],
    [() => tab, INVITATION_KEY],
    [() => tab, RESULT_KEY],
  ] as const)
    for (const way of ["throws", "silent"]) {
      for (const all of [local, tab]) all.held.clear();
      filled();
      const { removeItem } = storage();
      storage().removeItem = (one: string) => {
        if (one !== key) return removeItem(one);
        if (way === "throws") throw new DOMException("no", "SecurityError");
      };
      expect([key, way, await forget()]).toEqual([key, way, false]);
      // Everything else goes all the same.
      expect(left()).toEqual([key]);
      storage().removeItem = removeItem;
      expect([key, await forget(), left()]).toEqual([key, true, []]);
    }
  // It does not even let anybody look.
  put("localStorage", {
    get() {
      throw new DOMException("blocked", "SecurityError");
    },
  });
  expect(await forget()).toBe(false);
});

test("a full browser can still delete, and the mark finds room then", async () => {
  filled();
  const { setItem } = local;
  local.setItem = (key, value) => {
    const used = [...local.held].reduce(
      (sum, [name, text]) => sum + (name === key ? 0 : text.length),
      0,
    );
    if (used + value.length > 60) throw new DOMException("full", "QuotaExceededError");
    setItem(key, value);
  };
  expect(await forget()).toBe(true);
  expect(local.held.has("steed.ship.deleted")).toBe(true);
});

test("a page from before the deletion writes nothing any more, whatever it is", async () => {
  // Each of them keeps something before the deletion, so that none of them is refused for another reason.
  for (const [what, , write] of WRITES.filter(([name]) => name !== "room")) {
    local.held.clear();
    write();
    expect([what, local.held.size]).toEqual([what, 1]);
  }
  filled();
  expect(outlived()).toBe(false);
  expect(await forget()).toBe(true);
  expect(outlived()).toBe(true);
  for (const [what, throws, write] of WRITES) {
    let fault: unknown;
    try {
      write();
    } catch (error) {
      fault = error;
    }
    expect([what, fault instanceof StoreFault]).toEqual([what, throws]);
    if (throws) expect((fault as Error).message).toBe(KEYS_DELETED);
    expect([what, left()]).toEqual([what, []]);
  }
  expect(linksOf(ref)).toEqual({});
});

test("a page is told of a deletion made elsewhere, and the page that deletes says by itself how it went", async () => {
  filled();
  const deletes = await page();
  expect([deletedElsewhere(), deletes.deletedElsewhere()]).toEqual([false, false]);
  expect(deletes.forget()).toBe(true);
  expect([deletedElsewhere(), deletes.deletedElsewhere()]).toEqual([true, false]);
  expect([outlived(), deletes.outlived()]).toEqual([true, true]);
  // A page that is loaded after it is a page like any other.
  expect((await page()).deletedElsewhere()).toBe(false);
});

test("a stale page keeps no receipt either, and what was sent before goes on", async () => {
  filled();
  expect(await forget()).toBe(true);
  // A receipt's note is a courtesy: the transaction that it is about was sent before.
  let sent = 0;
  const send: Chain["send"] = async () => {
    sent++;
    return { kind: "ok", value: { hash, at: 1, ledger: 1 } };
  };
  const by = { payer: fakeSeats()[0]!.signer, signers: [] };
  const [carrier, giver, receiver] = fakeSeats()
    .slice(1)
    .map((seat) => seat.signer.address) as [string, string, string];
  // Only a company of the waybill sends for it.
  const terms: WaybillTerms = {
    ...{ nonce: hash, sponsor: by.payer.address, carrier, giver, receiver, logger: hash },
    ...{ pickup_fee: 1n, delivery_fee: 1n, bonus: 1n, pickup_by: 1n, deliver_by: 61n, prove_secs: 60 },
  };
  const waybill: Waybill = {
    ...{ id: hash, terms, state: "Open", root: null },
    ...{ picked_at: 0, delivered_at: 0, closed_at: 0 },
  };
  const read: Chain["read"] = async () => ({ kind: "ok", value: [waybill] });
  await noting({ read, send }, () => hash).send({ kind: "refund", id: hash }, by);
  expect([sent, left()]).toEqual([1, []]);
});

test("an answer that arrives after the deletion, in the same page, is not kept", async () => {
  let answer = () => {};
  const asked = new Promise<void>((done) => {
    answer = done;
  });
  // The first order ever here, so there was no book to delete.
  const accepting = asked.then(() =>
    browserShelf.change((book) => {
      book.taken[ref] = [taken];
    }),
  );
  expect(await forget()).toBe(true);
  answer();
  expect(await accepting.catch((error) => error)).toBeInstanceOf(StoreFault);
  expect(left()).toEqual([]);
});

test("a deletion in the middle of a write wins", async () => {
  const elsewhere = await page();
  for (const [key, write] of [
    [BOOK_KEY, () => browserShelf.change((book) => void book.named.push("GB"))],
    [
      STORE_KEY,
      () => change((store) => void store.companies.push({ seat: 2, secret: "cd".repeat(32) })),
    ],
  ] as const) {
    local = memory();
    put("localStorage", { value: local });
    filled();
    const { setItem } = local;
    // Another process deletes after this page has read everything, and before its write lands.
    local.setItem = (name, value) => {
      if (name === key) {
        local.setItem = setItem;
        expect(elsewhere.forget()).toBe(true);
      }
      setItem(name, value);
    };
    expect(write).toThrow(StoreFault);
    expect([key, left()]).toEqual([key, []]);
  }
});

test("a deletion while this page asks for room is not undone when the page puts the store back", async () => {
  const elsewhere = await page();
  for (const nth of [1, 2]) {
    local = memory();
    put("localStorage", { value: local });
    filled();
    const { setItem } = local;
    let writes = 0;
    local.setItem = (name, value) => {
      if (name === STORE_KEY && ++writes === nth) expect(elsewhere.forget()).toBe(true);
      setItem(name, value);
    };
    canStore();
    expect([nth, writes, left()]).toEqual([nth, nth, []]);
  }
});

test("a page that is loaded after the deletion keeps its orders again", async () => {
  filled();
  expect(await forget()).toBe(true);
  const fresh = await page();
  expect(fresh.outlived()).toBe(false);
  fresh.change((store) => {
    store.shipments[other] = held;
  });
  // Somebody signs in again there, or makes a company.
  const signedIn = { address: `G${"A".repeat(55)}`, name: "North Pier Foods" };
  fresh.change((store) => {
    store.wallet = signedIn;
    store.companies.push({ seat: 1, secret: "cd".repeat(32) });
  });
  expect(fresh.canStore()).toBe(true);
  // The page from before still adds nothing, and takes nothing away from the new one.
  const now = local.held.get(STORE_KEY);
  for (const [, throws, write] of WRITES) if (throws) expect(write).toThrow(StoreFault);
  expect(local.held.get(STORE_KEY)).toBe(now as string);
  expect([Object.keys(stored().shipments), stored().wallet]).toEqual([[other], signedIn]);
});

test("an open tab hears that the keys were deleted elsewhere", () => {
  const listeners = new Set<(event: { key: string | null }) => void>();
  const was = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      addEventListener: (_: string, heard: (event: { key: string | null }) => void) =>
        listeners.add(heard),
      removeEventListener: (_: string, heard: (event: { key: string | null }) => void) =>
        listeners.delete(heard),
    },
  });
  try {
    let heard = 0;
    const stop = watchStore(() => heard++);
    for (const key of ["steed.ship.deleted", STORE_KEY, null, "steed.theme"])
      for (const listener of listeners) listener({ key });
    stop();
    expect([heard, listeners.size]).toEqual([3, 0]);
  } finally {
    if (was) Object.defineProperty(globalThis, "window", was);
    else Reflect.deleteProperty(globalThis, "window");
  }
});

test("a mark that cannot be written is said, and the page that deleted remembers it by itself", async () => {
  for (const way of ["throws", "silent"]) {
    local = memory();
    put("localStorage", { value: local });
    filled();
    const { setItem } = local;
    local.setItem = (key, value) => {
      if (key !== "steed.ship.deleted") return setItem(key, value);
      if (way === "throws") throw new DOMException("full", "QuotaExceededError");
    };
    // Everything is gone. But another open tab cannot know of it, so this is not a whole deletion.
    expect([way, forgetHere(), left()]).toEqual([way, false, []]);
    expect(outlived()).toBe(true);
    for (const [what, throws, write] of WRITES) {
      if (throws) expect(write).toThrow(KEYS_DELETED);
      else write();
      expect([way, what, left()]).toEqual([way, what, []]);
    }
    // An older mark does not count as this one's.
    local.held.set("steed.ship.deleted", "older");
    expect((await page()).forget()).toBe(false);
    local.setItem = setItem;
    expect(forgetHere()).toBe(true);
  }
});
