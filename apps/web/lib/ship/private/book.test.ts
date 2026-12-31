import { afterEach, beforeEach, expect, test } from "bun:test";
import { Keypair } from "@stellar/stellar-sdk";
import { StoreFault, stored } from "../store";
import { STORE_KEY } from "../types";
import { BOOK_KEY, type Book, browserShelf, forgetBook, type Written } from "./book";

const before = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
const put = (storage: PropertyDescriptor) =>
  Object.defineProperty(globalThis, "localStorage", { configurable: true, ...storage });
const memory = (keeps = true) => {
  const held = new Map<string, string>();
  return {
    held,
    getItem: (key: string) => held.get(key) ?? null,
    setItem: (key: string, value: string) => void (keeps && held.set(key, value)),
    removeItem: (key: string) => void held.delete(key),
  };
};
let storage = memory();
beforeEach(() => {
  storage = memory();
  put({ value: storage });
});
afterEach(() => {
  if (before) Object.defineProperty(globalThis, "localStorage", before);
  else Reflect.deleteProperty(globalThis, "localStorage");
});
const ref = `p${"a".repeat(32)}`;
const empty: Book = { names: {}, written: {}, taken: {}, named: [] };
const written: Written = {
  company: "GA",
  request: "r",
  sent: false,
  createdAt: 1,
  editedAt: 1,
  edits: 0,
  revision: 0,
  trips: [],
  seats: [],
  wrote: {},
};
const called = (book: Book) => {
  book.names.GA = "Alder Vale";
};
const held = { key: "4b".repeat(32), box: "b0".repeat(32), order: "{}" };

test("the book has its own key, and what it keeps comes back after a reload", () => {
  expect(browserShelf.book()).toEqual(empty);
  const next = browserShelf.change((book) => {
    book.names.GA = "Alder Vale";
    book.written[ref] = written;
    book.named.push("GB");
  });
  expect(browserShelf.book()).toEqual(next);
  expect([...storage.held.keys()]).toEqual([BOOK_KEY]);
  // Each edit starts from the newest book, so another tab's change is not lost.
  storage.held.set(BOOK_KEY, JSON.stringify({ ...next, names: { GA: "Alder Vale", GC: "Pier 9" } }));
  expect(
    browserShelf.change((book) => {
      book.names.GD = "Kestrel";
    }).names,
  ).toEqual({
    GA: "Alder Vale",
    GC: "Pier 9",
    GD: "Kestrel",
  });
});

test("an order's secrets and text stand where the lock looks for them, and not in the book", () => {
  expect(browserShelf.held(ref)).toBeUndefined();
  browserShelf.hold(ref, held);
  expect(browserShelf.held(ref)).toEqual(held);
  expect(stored().shipments[ref]).toEqual(held);
  browserShelf.logger(ref, 2, "5e".repeat(32));
  expect(stored().loggers[`${ref}/2`]).toBe("5e".repeat(32));
  expect([...storage.held.keys()]).toEqual([STORE_KEY]);
});

test("a browser that keeps nothing says so before anything is sent", () => {
  const silent: PropertyDescriptor = { value: memory(false) };
  const full: PropertyDescriptor = {
    value: {
      ...memory(),
      setItem() {
        throw new DOMException("full", "QuotaExceededError");
      },
    },
  };
  const blocked: PropertyDescriptor = {
    get() {
      throw new DOMException("blocked", "SecurityError");
    },
  };
  for (const kind of [silent, full, blocked, { value: undefined }]) {
    put(kind);
    expect(() => browserShelf.change(called)).toThrow(StoreFault);
    expect(() => browserShelf.hold(ref, held)).toThrow(StoreFault);
    expect(() => browserShelf.logger(ref, 1, "5e".repeat(32))).toThrow(StoreFault);
    // Reading never throws, and neither does forgetting.
    expect(browserShelf.book()).toEqual(empty);
    expect(browserShelf.held(ref)).toBeUndefined();
    expect(browserShelf.secret("GA")).toBeNull();
    forgetBook();
  }
});

test("a book that cannot be read is an empty one", () => {
  for (const text of ["", "{", "null", "[]", "7", '{"names":[],"written":3,"taken":null,"named":{}}']) {
    storage.held.set(BOOK_KEY, text);
    expect([text, browserShelf.book()]).toEqual([text, empty]);
  }
});

test("the secret of a company that this browser made is found by its address", () => {
  const pair = Keypair.random();
  const secret = Buffer.from(pair.rawSecretKey()).toString("hex");
  storage.held.set(STORE_KEY, JSON.stringify({ companies: [{ seat: 5, secret }] }));
  expect(browserShelf.secret(pair.publicKey())).toBe(secret);
  expect(browserShelf.secret(Keypair.random().publicKey())).toBeNull();
});

test("forgetting the book takes all of it and nothing else", () => {
  browserShelf.hold(ref, held);
  browserShelf.change((book) => {
    book.written[ref] = written;
  });
  forgetBook();
  expect(browserShelf.book()).toEqual(empty);
  expect([...storage.held.keys()]).toEqual([STORE_KEY]);
});
