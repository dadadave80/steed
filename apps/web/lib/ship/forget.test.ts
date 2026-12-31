// "Delete the keys": what goes, what the browser refuses to let go, and who would write it back.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { invitation } from "./invitation";
import { BOOK_KEY, browserShelf, type Taken, type Written } from "./private/book";
import {
  canStore,
  change,
  forget,
  keepLinks,
  linksOf,
  outlived,
  RESULT_KEY,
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
  tab.setItem(RESULT_KEY, `r1.${"ef".repeat(32)}`);
}
/** What is left anywhere, but for the mark of the deletion itself. */
const left = () =>
  [...local.held.keys(), ...tab.held.keys()].filter((key) => key !== "steed.ship.deleted");

test("the store, the book of private orders and what the tab has open all go", () => {
  filled();
  expect(left().sort()).toEqual(["steed.invitation", RESULT_KEY, BOOK_KEY, STORE_KEY].sort());
  expect(forget()).toBe(true);
  expect(left()).toEqual([]);
  expect(invitation.link()).toBeNull();
  // The mark that stays says nothing but that there was a deletion.
  expect([...local.held].join()).toMatch(/^steed\.ship\.deleted,[0-9a-f-]{36}$/);
  expect(tab.held.size).toBe(0);
});

test("forgetting an empty browser works, also where there is no storage at all", () => {
  expect(forget()).toBe(true);
  put("localStorage", { value: undefined });
  put("sessionStorage", { value: undefined });
  expect(forget()).toBe(true);
});

test("a browser that does not let go of something is never said to have deleted it", () => {
  for (const [storage, key] of [
    [() => local, STORE_KEY],
    [() => local, BOOK_KEY],
    [() => tab, "steed.invitation"],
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
      expect([key, way, forget()]).toEqual([key, way, false]);
      // Everything else goes all the same.
      expect(left()).toEqual([key]);
      storage().removeItem = removeItem;
      expect([key, forget(), left()]).toEqual([key, true, []]);
    }
  // It does not even let anybody look.
  put("localStorage", {
    get() {
      throw new DOMException("blocked", "SecurityError");
    },
  });
  expect(forget()).toBe(false);
});

test("a full browser can still delete, and the mark finds room then", () => {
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
  expect(forget()).toBe(true);
  expect(local.held.has("steed.ship.deleted")).toBe(true);
});

test("another tab that saves right after the deletion does not bring anything back", async () => {
  filled();
  expect(outlived()).toBe(false);
  // This page was loaded before. The deletion happens in another one.
  expect((await page()).forget()).toBe(true);
  expect(outlived()).toBe(true);
  const late = [
    () => browserShelf.change((book) => void book.taken[ref]?.push(taken)),
    () =>
      browserShelf.change((book) => {
        book.written[ref] = written;
      }),
    () => browserShelf.hold(ref, held),
    () => browserShelf.logger(ref, 1, "5e".repeat(32)),
    () =>
      change((store) => {
        store.shipments[ref] ??= held;
      }),
    () =>
      change((store) => {
        store.links[ref] = { "stop:1": "https://steed.test/invite#a" };
      }),
  ];
  for (const write of late) expect(write).toThrow(StoreFault);
  // The page's own way to keep links never throws, and keeps none.
  keepLinks(ref, { "stop:1": "https://steed.test/invite#a" });
  expect(linksOf(ref)).toEqual({});
  expect(left()).toEqual([]);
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
  expect(forget()).toBe(true);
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
    expect([nth, writes, left()]).toEqual([nth, 2, []]);
  }
});

test("a page that is loaded after the deletion keeps its orders again", async () => {
  filled();
  forget();
  const fresh = await page();
  expect(fresh.outlived()).toBe(false);
  fresh.change((store) => {
    store.shipments[other] = held;
  });
  // The page from before still adds nothing, and takes nothing away from the new one.
  expect(() => browserShelf.hold(ref, held)).toThrow(StoreFault);
  expect(Object.keys(stored().shipments)).toEqual([other]);
  // What is not of a private order goes on as before in every open tab: a new company, an open order.
  change((store) => {
    store.companies.push({ seat: 9, secret: "cd".repeat(32) });
    store.shipments["0f8b6c1e"] = held;
  });
  expect(Object.keys(stored().shipments)).toEqual([other, "0f8b6c1e"]);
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
