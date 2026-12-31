// What this browser keeps of private orders: the plans it wrote, the places it holds and what companies are called. The
// order's own secret and text stay in store.ts, where the lock looks for them. Nothing in here is ever sent as it is.
import { rawDigest } from "@steed/schema";
import type { From, Kept, Reply, SeatPage } from "@steed/sdk/private-wire";
import type { Mode, Terms } from "@steed/sdk/shipment-wire";
import { Keypair } from "@stellar/stellar-sdk";
import type { Held } from "../agreed";
import { change, stored, takeOut, writeText } from "../store";

/** Local storage has this second key. Only this file reads or writes it. */
export const BOOK_KEY = "steed.ship.private.1";

/** One try of one trip, as the shipper planned it here. */
export type WrittenTrip = {
  position: number;
  attempt: number;
  live: boolean;
  mode: Mode;
  from: From;
  /** Its two deadlines are offsets until the lock writes the times. */
  terms: Terms;
  /**
   * Set just before the lock, with the three addresses in it. Null again when the trip is planned anew. Only a try that
   * starts with the last carrier has its giver from the plan on: the ledger said then who still has the box.
   */
  waybillId: string | null;
  carrier: string | null;
  giver: string | null;
  receiver: string | null;
  /** When the trip was planned again. */
  plannedAt?: number;
};
/** One invitation. A round is never used again, so an entry is never deleted. */
export type WrittenSeat = {
  slot: string;
  round: number;
  label: string;
  expiresAt: number;
  /** What the company answered, once it was opened and checked here. bad: it did not check. */
  reply: Reply | "bad" | null;
  acceptedAt: number | null;
  /** gone: removed or replaced by a newer invitation. past: a new try has another carrier, and this one still reads its own. */
  end?: "gone" | "past";
};
/** An order written in this browser. */
export type Written = {
  /** The shipper's address. */
  company: string;
  /** The key that the page created it with, so that the same press twice is one order. */
  request: string;
  /** Whether the server has it. */
  sent: boolean;
  createdAt: number;
  editedAt: number;
  /** The plan's revision on the screen. */
  edits: number;
  /** The last revision given to a page. It only grows. */
  revision: number;
  trips: WrittenTrip[];
  seats: WrittenSeat[];
  /** What was last written to the server, by "full" or "<slot>/<round>": the digest of the page without its revision. */
  wrote: { [page: string]: string };
};
/** A place that a company of this browser holds. */
export type Taken = {
  company: string;
  slot: string;
  round: number;
  /** The invitation's secret. It opens this place's page and nothing else. */
  seat: string;
  /** The address that signs here. The company's own one, or the one made for this order. */
  address: string;
  kept: Kept | null;
  page: SeatPage | null;
};
export type Book = {
  /** What each company of this browser calls itself. */
  names: { [address: string]: string };
  written: { [ref: string]: Written };
  /** The newest last. A company has one address in an order at a time, so its newest place says which. */
  taken: { [ref: string]: Taken[] };
  /** The companies whose name the server still has, because an older order needs it. */
  named: string[];
};

/** Where the adapter keeps things. A page uses browserShelf. A test brings its own. */
export type Shelf = {
  /** The order's secrets and text: stored().shipments[ref]. */
  held(ref: string): Held | undefined;
  /** null: lets go of them. */
  hold(ref: string, held: (Held & { order: string }) | null): void;
  /** Keeps a trip's logger seed where the trip screen looks for it. */
  logger(ref: string, position: number, seed: string): void;
  /** Never throws. A book that cannot be read is an empty one. */
  book(): Book;
  /**
   * Reads the newest book, edits it, writes it and reads it back. Throws StoreFault when it was not kept, and always in a
   * page from before the last "Delete the keys".
   */
  change(edit: (book: Book) => void): Book;
  /** The secret of a company that this browser made, or null. */
  secret(address: string): string | null;
};
const record = <T>(value: unknown) =>
  (value && typeof value === "object" && !Array.isArray(value) ? value : {}) as { [key: string]: T };
function read(): string | null {
  try {
    return localStorage.getItem(BOOK_KEY);
  } catch {
    return null;
  }
}
function book(): Book {
  let kept: { [part: string]: unknown } = {};
  try {
    kept = record(JSON.parse(read() ?? "{}"));
  } catch {}
  return {
    names: record(kept.names),
    written: record(kept.written),
    taken: record(kept.taken),
    named: Array.isArray(kept.named) ? kept.named : [],
  };
}
/** What the pages of this browser use. */
export const browserShelf: Shelf = {
  held: (ref) => stored().shipments[ref],
  hold: (ref, held) =>
    void change((store) => {
      if (held) store.shipments[ref] = held;
      else delete store.shipments[ref];
    }),
  logger(ref, position, seed) {
    const place = `${ref}/${position}`;
    if (stored().loggers[place] === seed) return;
    change((store) => {
      store.loggers[place] = seed;
    });
  },
  book,
  change(edit) {
    const next = book();
    edit(next);
    writeText(BOOK_KEY, JSON.stringify(next));
    return next;
  },
  secret: (address) =>
    stored().companies.find(
      ({ secret }) => Keypair.fromRawEd25519Seed(rawDigest(secret) as Buffer).publicKey() === address,
    )?.secret ?? null,
};
/** Deletes the whole book. forget() in store.ts calls it. false: this browser did not let it go. */
export const forgetBook = () => takeOut(() => globalThis.localStorage, BOOK_KEY);
