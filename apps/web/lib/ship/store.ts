// The one place that reads and writes this browser's storage. Everything sits under one key, for Testnet only.
// A company's secret is its 32-byte ed25519 seed as 64 lower-case hex digits.
import type { Trip } from "@steed/sdk/shipment-wire";
import type { LinkedProof } from "../../components/ship/receipt-link";
import { type Seat, STORE_KEY, type Stored } from "./types";

export type Store = Stored & {
  /** A carrier's simulated logger seed from its invitation link, by "<shipment id>/<trip number>". */
  loggers: { [place: string]: string };
  /** What each receipt's link carries, by waybill id. sent.ts writes it and says what is in it. */
  receipts: { [waybillId: string]: { proof?: LinkedProof; hashes: string[] } };
  /** The seat whose company acts now, on every screen and in every tab. It says who is shown, never what a key signs. */
  acting: Seat["n"] | null;
  /** The wallet that signed in last and what its company calls itself, so a page can name it without asking the server. */
  wallet: { address: string; name: string | null } | null;
};
/** The single trip's entry in the store. Its key makes the waybill's nonce and its box makes the logger. */
export const SOLO = "solo";
/** Whether an entry is a single trip: the one going on now, or an older one kept as "solo:<n>". */
export const isSolo = (id: string) => id === SOLO || id.startsWith(`${SOLO}:`);
/** Thrown when this browser did not keep a change. Stop before any money moves. */
export class StoreFault extends Error {
  constructor() {
    super("This browser did not keep the change.");
  }
}

const record = (value: unknown) =>
  value && typeof value === "object" && !Array.isArray(value) ? value : {};
const seatNumber = (n: unknown) =>
  Number.isInteger(n) && (n as number) >= 1 && (n as number) <= 9 ? (n as Seat["n"]) : null;
function parse(text: string | null): Store {
  let kept: Partial<Store> = {};
  try {
    kept = record(JSON.parse(text ?? "{}"));
  } catch {}
  return {
    companies: Array.isArray(kept.companies) ? kept.companies : [],
    shipments: record(kept.shipments) as Store["shipments"],
    runs: record(kept.runs) as Store["runs"],
    loggers: record(kept.loggers) as Store["loggers"],
    receipts: record(kept.receipts) as Store["receipts"],
    acting: seatNumber(kept.acting),
    wallet:
      typeof kept.wallet?.address === "string"
        ? { address: kept.wallet.address, name: kept.wallet.name ? String(kept.wallet.name) : null }
        : null,
  };
}
// Reaching for localStorage throws where the browser blocks it, and there is none on the server.
function read(): string | null {
  try {
    return localStorage.getItem(STORE_KEY);
  } catch {
    return null;
  }
}
function write(text: string) {
  try {
    localStorage.setItem(STORE_KEY, text);
  } catch {
    throw new StoreFault();
  }
  if (read() !== text) throw new StoreFault();
}

const watchers = new Set<() => void>();
const tell = () => {
  for (const heard of [...watchers]) heard();
};
let last: { text: string | null; store: Store } = { text: null, store: parse(null) };

/** What this browser holds now. Read only: the same object comes back until something changes. */
export function stored(): Store {
  const text = read();
  if (text !== last.text) last = { text, store: parse(text) };
  return last.store;
}
let runs = () => stored().runs;
/** The fake build keeps its notes about waybills in the tab, and says here where. */
export const runsFrom = (read: typeof runs) => {
  runs = read;
};
/** Whether this trip's carrier chose, in this browser, to file no proof. The ledger and the server know nothing of it. */
export function saidNothing({ waybillId }: Trip): boolean {
  const run = waybillId ? runs()[waybillId] : undefined;
  return !!run && "unsaid" in run && run.unsaid === true;
}
/** Reads the newest store, edits it and writes it back. Throws StoreFault if the browser did not keep it. */
export function change(edit: (store: Store) => void): Store {
  const store = parse(read());
  edit(store);
  write(JSON.stringify(store));
  tell();
  return stored();
}
/** Whether this browser keeps what it is given, with room for a whole shipment. Leaves the store as it was. */
export function canStore(): boolean {
  const text = read();
  try {
    // Spaces after JSON are harmless, so a tab closed halfway loses nothing.
    write((text ?? "{}") + " ".repeat(32_768));
    return true;
  } catch {
    return false;
  } finally {
    try {
      if (text === null) localStorage.removeItem(STORE_KEY);
      else localStorage.setItem(STORE_KEY, text);
    } catch {}
  }
}
/** Deletes every key and record. Locked money can still go back to the shipper's address after its deadline. */
export function forget() {
  try {
    localStorage.removeItem(STORE_KEY);
  } catch {}
  tell();
}
/** Calls back after a change in this tab or another one. Answers the way to stop. */
export function watchStore(heard: () => void): () => void {
  const elsewhere = (event: StorageEvent) => {
    if (event.key === STORE_KEY || event.key === null) heard();
  };
  watchers.add(heard);
  globalThis.window?.addEventListener("storage", elsewhere);
  return () => {
    watchers.delete(heard);
    globalThis.window?.removeEventListener("storage", elsewhere);
  };
}
