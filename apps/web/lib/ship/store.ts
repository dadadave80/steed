// The one place that reads and writes this browser's storage. Everything sits under one key, for Testnet only.
// A company's secret is its 32-byte ed25519 seed as 64 lower-case hex digits.
import type { Trip } from "@steed/sdk/shipment-wire";
import type { LinkedProof } from "../../components/ship/receipt-link";
import { INVITATION_KEY, invitation } from "./invitation";
import { forgetBook } from "./private/book";
import { type Seat, STORE_KEY, type Stored } from "./types";

export type Store = Stored & {
  /** A carrier's simulated logger seed from its logger link, by "<shipment id>/<trip number>". */
  loggers: { [place: string]: string };
  /** What each receipt's link carries, by waybill id. sent.ts writes it and says what is in it. */
  receipts: { [waybillId: string]: { proof?: LinkedProof; hashes: string[] } };
  /** The seat whose company acts now, on every screen and in every tab. It says who is shown, never what a key signs. */
  acting: Seat["n"] | null;
  /**
   * The company that signed in to seat 9 last and what it calls itself, so a page can name it without asking the
   * server. passkey: what a company with a C address signs with. unread: what its last sign-in said and nobody has
   * pressed Continue under yet. It is kept here so that a reload or another tab cannot lose it. All of it is public.
   */
  wallet: { address: string; name: string | null; passkey?: Passkey; unread?: Unread | null } | null;
  /**
   * The secret of the small ordinary account that pays network fees for a company with a passkey, or null until one is
   * needed. It is never a company. A sign-out leaves it here.
   */
  feeKey: string | null;
  /**
   * By a company's address: which passkeys the person has said are theirs, as passkeyMark in @steed/accounts writes
   * them, and whether this browser has asked them for a backup. It stays through a sign-out, so nobody is asked twice.
   */
  passkeys: { [address: string]: { known?: string[]; asked?: true } };
  /**
   * The invitation links that this browser made, by shipment and place, so that one can be copied again. The server
   * keeps no copy. A link opens one place, for 72 hours, and it is forgotten when the place is taken or emptied.
   */
  links: { [id: string]: { [slot: string]: string } };
  /** What the shipper has read or given up on its board, by a need's own key. It is only about what this browser shows. */
  aside: string[];
};
/** Which passkey signs for a company: its id, its public key and the account's rule for it. No secret is in it. */
export type Passkey = { credentialId: string; publicKey: string; ruleId: number };
/**
 * What a person has to read about its own company. shared: whether another passkey opens it too, null when Stellar did
 * not say. late: the faucet sent no test money.
 */
export type Unread = { shared: boolean | null; late?: true };
/** The single trip's entry in the store. Its key makes the waybill's nonce and its box makes the logger. */
export const SOLO = "solo";
/** Whether an entry is a single trip: the one going on now, or an older one kept as "solo:<n>". */
export const isSolo = (id: string) => id === SOLO || id.startsWith(`${SOLO}:`);
/** What a page says that is older than the last "Delete the keys". */
export const DELETED_HERE = ["The keys were deleted in this browser.", "Load the page again"] as const;
export const KEYS_DELETED = `${DELETED_HERE.join(" ")}.`;
/** Thrown when this browser did not keep a change. Stop before any money moves. */
export class StoreFault extends Error {
  constructor() {
    super(outlived() ? KEYS_DELETED : "This browser did not keep the change.");
  }
}

const record = (value: unknown) =>
  value && typeof value === "object" && !Array.isArray(value) ? value : {};
const seatNumber = (n: unknown) =>
  Number.isInteger(n) && (n as number) >= 1 && (n as number) <= 9 ? (n as Seat["n"]) : null;
/** A passkey as it was kept, or null. Only a whole one beside a C address counts. */
function passkeyOf(address: string, kept: unknown): Passkey | null {
  const { credentialId, publicKey, ruleId } = record(kept) as Partial<Passkey>;
  return /^C[A-Z2-7]{55}$/.test(address) &&
    typeof credentialId === "string" &&
    /^[\w-]{1,255}$/.test(credentialId) &&
    typeof publicKey === "string" &&
    // The 65 bytes of a P-256 point, as base64url. The first of them is always 4.
    /^B[\w-]{86}$/.test(publicKey) &&
    Number.isInteger(ruleId) &&
    (ruleId as number) >= 0 &&
    (ruleId as number) < 2 ** 32
    ? { credentialId, publicKey, ruleId: ruleId as number }
    : null;
}
function walletOf(kept: Partial<NonNullable<Store["wallet"]>> | null | undefined): Store["wallet"] {
  if (typeof kept?.address !== "string") return null;
  const passkey = passkeyOf(kept.address, kept.passkey);
  const name = kept.name ? String(kept.name) : null;
  const said = kept.unread && (record(kept.unread) as Partial<Unread>);
  // Anything there that cannot be read counts as "nobody could check it".
  const unread: Unread | null = said
    ? {
        shared: typeof said.shared === "boolean" ? said.shared : null,
        ...(said.late === true && { late: true as const }),
      }
    : null;
  return { address: kept.address, name, ...(passkey && { passkey }), ...(unread && { unread }) };
}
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
    wallet: walletOf(kept.wallet),
    feeKey: /^[0-9a-f]{64}$/.test(String(kept.feeKey)) ? String(kept.feeKey) : null,
    passkeys: record(kept.passkeys) as Store["passkeys"],
    links: record(kept.links) as Store["links"],
    aside: Array.isArray(kept.aside) ? kept.aside.filter((key) => typeof key === "string") : [],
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

/** A tab keeps the open link of a result page under this key, as invitation.ts keeps an invitation. */
export const RESULT_KEY = "steed.result";
/** The only thing that a deletion leaves: a random mark that is another one after each deletion. */
const DELETED_KEY = "steed.ship.deleted";
function lastDeletion(): string | null {
  try {
    return localStorage.getItem(DELETED_KEY);
  } catch {
    return null;
  }
}
const loaded = lastDeletion();
/** The storage that this page itself deleted the keys from. It counts also where the browser would not keep the mark. */
let emptied: Storage | undefined;
function storage(): Storage | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}
/**
 * Whether the keys were deleted, here or in another tab, since this page was loaded. Such a page may still show an
 * order, or wait for an answer about one. It writes nothing any more, so it signs nothing either: a note always comes
 * before a signature. Loading the page anew ends that.
 */
export const outlived = () => deletedHere() || lastDeletion() !== loaded;
const deletedHere = () => !!emptied && emptied === storage();
/** Whether another tab did it. This page has to say so then. The page that deletes them says by itself how it went. */
export const deletedElsewhere = () => !deletedHere() && outlived();
/** Writes a key and reads it back. Throws StoreFault when it was not kept. A deletion always wins, also one in between. */
export function writeText(key: string, text: string) {
  if (outlived()) throw new StoreFault();
  let kept: string | null;
  try {
    localStorage.setItem(key, text);
    kept = localStorage.getItem(key);
    if (outlived()) {
      localStorage.removeItem(key);
      kept = null;
    }
  } catch {
    throw new StoreFault();
  }
  if (kept !== text) throw new StoreFault();
}
/** Takes a key out of a storage. false: the browser did not let it go, or does not say. */
export function takeOut(from: () => Storage | undefined, key: string): boolean {
  try {
    from()?.removeItem(key);
    return (from()?.getItem(key) ?? null) === null;
  } catch {
    return false;
  }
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
/** The passkey this browser has for a company, so that it can sign as it. */
export function passkeyFor(address: string): Passkey | undefined {
  const { wallet } = stored();
  return wallet?.address === address ? wallet.passkey : undefined;
}
/** The passkeys of a company that the person knows. Any other that Stellar names is news to them. */
export function knownPasskeys(address: string): string[] {
  const { known } = record(stored().passkeys[address]) as { known?: unknown };
  return Array.isArray(known) ? known.filter((mark) => typeof mark === "string") : [];
}
/** Remembers passkeys that the person used, made here or called theirs. A browser that keeps nothing asks again. */
export function knowPasskeys(address: string, marks: string[]) {
  const known = [...new Set([...knownPasskeys(address), ...marks])];
  try {
    change((store) => {
      store.passkeys[address] = { ...store.passkeys[address], known };
    });
  } catch {}
}
/** Whether this browser has asked for a backup passkey of this company. asked: it does so now. */
export function askedForBackup(address: string, asked = false): boolean {
  if (asked)
    try {
      change((store) => {
        store.passkeys[address] = { ...store.passkeys[address], asked };
      });
    } catch {}
  return asked || stored().passkeys[address]?.asked === true;
}
/** Whether a lock asks for a backup first: the company opens with one passkey, and nobody was asked here before. */
export const backupFirst = (address: string) =>
  address.startsWith("C") && knownPasskeys(address).length < 2 && !askedForBackup(address);
/** The invitation links of a shipment that this browser still has. */
export const linksOf = (id: string): { [slot: string]: string } =>
  record(stored().links[id]) as { [slot: string]: string };
/** Remembers the links just made, and forgets the ones of these places. A browser that keeps nothing has the page's own. */
export function keepLinks(id: string, made: { [slot: string]: string }, gone: readonly string[] = []) {
  const last = linksOf(id);
  if (!Object.keys(made).length && !gone.some((slot) => slot in last)) return;
  try {
    change((store) => {
      const links = Object.entries({ ...record(store.links[id]), ...made });
      const left = links.filter(([slot]) => slot in made || !gone.includes(slot));
      if (left.length) store.links[id] = Object.fromEntries(left) as { [slot: string]: string };
      else delete store.links[id];
    });
  } catch {}
}
/** Takes something off the shipper's board. False in a browser that keeps nothing: it goes on showing it. */
export function setAside(key: string): boolean {
  try {
    if (!stored().aside.includes(key))
      change((store) => {
        store.aside = [...store.aside.slice(-199), key];
      });
  } catch {}
  return stored().aside.includes(key);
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
/**
 * Reads the newest store, edits it and writes it back. Throws StoreFault if the browser did not keep it, and always in a
 * page from before the last "Delete the keys".
 */
export function change(edit: (store: Store) => void): Store {
  const store = parse(read());
  edit(store);
  writeText(STORE_KEY, JSON.stringify(store));
  tell();
  return stored();
}
/** Whether this browser keeps what it is given, with room for a whole shipment. Leaves the store as it was. */
export function canStore(): boolean {
  const text = read();
  try {
    // Spaces after JSON are harmless, so a tab closed halfway loses nothing.
    writeText(STORE_KEY, (text ?? "{}") + " ".repeat(32_768));
    return true;
  } catch {
    return false;
  } finally {
    try {
      if (text === null) localStorage.removeItem(STORE_KEY);
      else writeText(STORE_KEY, text);
    } catch {}
  }
}
/**
 * Deletes every key and record, the private orders and the links that this tab has open. Locked money can still go back
 * to the shipper's address after its deadline. From here on this page writes nothing, so load it anew. Answers whether
 * all of it is gone and every other open page of this browser can see that. After a false, say that this browser did
 * not delete everything, and never that it did.
 */
export function forget(): boolean {
  emptied = storage();
  invitation.leave();
  const wipe = () =>
    [
      takeOut(() => globalThis.localStorage, STORE_KEY),
      forgetBook(),
      takeOut(() => globalThis.sessionStorage, INVITATION_KEY),
      takeOut(() => globalThis.sessionStorage, RESULT_KEY),
    ].every(Boolean);
  // Once before the mark, so that a full browser has room for it, and once after it, for what a tab wrote until then.
  wipe();
  const last = lastDeletion();
  try {
    localStorage.setItem(DELETED_KEY, crypto.randomUUID());
  } catch {}
  const gone = wipe() && (lastDeletion() !== last || !hasStorage());
  tell();
  return gone;
}
/** false: there is no storage here at all, so nothing can be in it. A browser that blocks its storage has one. */
function hasStorage(): boolean {
  try {
    return globalThis.localStorage !== undefined;
  } catch {
    return true;
  }
}
/** Calls back after a change in this tab or another one. Answers the way to stop. */
export function watchStore(heard: () => void): () => void {
  const elsewhere = (event: StorageEvent) => {
    if (event.key === STORE_KEY || event.key === DELETED_KEY || event.key === null) heard();
  };
  watchers.add(heard);
  globalThis.window?.addEventListener("storage", elsewhere);
  return () => {
    watchers.delete(heard);
    globalThis.window?.removeEventListener("storage", elsewhere);
  };
}
