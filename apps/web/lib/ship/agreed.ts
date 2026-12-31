// The one guard before any key signs. The Steed server is an index, so its answers never decide who is paid, how
// much, for which trip or how many times. The plan and the trip screen both lock through lockable, and every other
// press compares the ledger with the screen through agreed.
import { rawDigest } from "@steed/schema";
import { isRef } from "@steed/sdk/private";
import { carrierSeed, loggerSeed, orderHash, shipmentId, tripNonce } from "@steed/sdk/shipment";
import type { Company, Shipment, Trip } from "@steed/sdk/shipment-wire";
import { waybillId } from "@steed/sdk/waybill";
import type { Waybill, WaybillTerms } from "@steed/sdk/waybill-types";
import { Keypair } from "@stellar/stellar-sdk";
import { isDemo } from "./acting";
import { StoreFault } from "./store";
import type { Seat, Stored } from "./types";

/** What the page says when a server answer is not the plan the shipper pressed on. */
export const NOT_THE_PLAN =
  "Steed's answer does not match the plan on this screen. Nothing was signed and nothing was sent.";
/** What the page says when a server answer points at a waybill that is not this trip. */
export const NOT_THE_LEDGER =
  "Steed's answer does not match the ledger. Nothing was signed and nothing was sent.";

/** What the page says when Stellar listed only a part of the shipper's waybills. A half-read ledger is not an empty one. */
export const NOT_ALL_READ =
  "Stellar did not give the whole answer. Nothing was signed and nothing was sent.";
/** What the page says when a server answer would lock a trip that this browser has already signed a lock for. */
export const NOT_THE_RECORD =
  "Steed's answer does not match the lock this browser signed before. Nothing was signed and nothing was sent.";
/** What the page says when an answer describes another shipment than the one this browser fixed at its first lock. */
export const NOT_THE_SEALED =
  "This shipment does not match the one this browser sealed. Nothing was signed and nothing was sent.";
/** What the page says when this browser will not keep a note of a lock. Without the note it could lock twice. */
export const NOT_KEPT =
  "This browser did not keep a note of the lock. Nothing was signed and nothing was sent.";
/** What both screens say when this browser kept no order for the shipment. Only the browser that wrote an order locks it. */
export const NO_ORDER_HERE =
  "This order was written in another browser. Lock it there. Nothing was signed and nothing was sent.";
/** What the plan says in a browser that did not write the order, in place of every press that needs its secrets. */
/** Said wherever an order starts: which browser can lock it, and what clearing that browser costs. */
export const ONLY_HERE =
  "Lock and invite from this browser. If you clear it, money still comes back, but this order cannot be locked.";
export const ELSEWHERE =
  "This order was written in another browser. Invite and lock from there. Here you can watch, take money back and share.";
/** What the trip screen says when a company on a waiting trip is not one this browser holds. It shows names only. */
export const NO_SEAT_HERE =
  "This browser does not hold every company on these trips. Lock from the plan, where each address is shown. Nothing was signed and nothing was sent.";
/** What the page says when a plan's pickup time is over. The contract takes no such lock. */
export const LATE_PLAN = "The plan's times have passed. Nothing was signed and nothing was sent.";
/** What the page says when a new try's giver is none of the three that a server can be asked for. */
export const NO_SUCH_GIVER =
  "This trip's giver is not the stop before it, the shipper or the carrier before it. Nothing was signed and nothing was sent.";
/** What the page says when a new try does not start with the carrier that the ledger shows still has the box. */
export const NOT_THE_HOLDER =
  "The carrier of the try before still has this box. Plan the trip again and say who has it. Nothing was signed and nothing was sent.";
/** A trip has at most this many tries, 0 to 15 (protocol/shipments.md, limits). A reader looks for every one. */
export const TRIES = 16;

/** A plan's deadline is a number of seconds after the lock until the shipper locks. After that it is a time. */
export const isOffset = (seconds: number) => seconds < 1_000_000_000;
/** Whether a trip waits for its lock: a page offers to lock these and no others. */
export const waits = (trip: Trip) => trip.status === "planned" || trip.status === "waiting";
const PARTIES = ["carrier", "giver", "receiver"] as const;
type Role = "sponsor" | (typeof PARTIES)[number];
/** What only this browser can know of a trip, and whose key is about to sign for which company. */
export type Own = {
  /** The waybill's nonce, when this browser holds the shipment's key. */
  nonce?: string;
  /** The logger keys that the waybill may name, when this browser can work them out. None of them: it agrees to none. */
  loggers?: readonly string[];
  /** The address of each key that is about to sign, under the company it signs as. */
  signs?: Partial<Record<Role, string>>;
};

/**
 * Whether a waybill read from the ledger is the trip on the screen. Call it before a pickup, a delivery, a proof, a
 * refund or a signed count. idOf is the contract's own hash of the terms. sponsor is the shipper on the screen.
 */
export function agreed(
  trip: Trip,
  sponsor: string,
  w: Waybill,
  idOf: (terms: WaybillTerms) => string,
  own: Own = {},
): string | null {
  const { terms } = w;
  if (idOf(terms) !== w.id || (trip.waybillId !== null && trip.waybillId !== w.id)) return "id";
  if (terms.sponsor !== sponsor) return "shipper";
  for (const role of PARTIES) if (terms[role] !== trip[role]?.address) return role;
  if (String(terms.pickup_fee) !== trip.terms.pickupFee) return "pickup fee";
  if (String(terms.delivery_fee) !== trip.terms.deliveryFee) return "delivery fee";
  if (String(terms.bonus) !== trip.terms.bonus) return "bonus";
  if (terms.prove_secs !== trip.terms.proveSecs) return "proof time";
  if (own.nonce !== undefined && own.nonce !== terms.nonce) return "nonce";
  if (own.loggers && !own.loggers.includes(terms.logger)) return "logger";
  for (const role of ["sponsor", ...PARTIES] as const) {
    const signer = own.signs?.[role];
    if (signer !== undefined && signer !== terms[role]) return `${role}'s key`;
  }
  return null;
}

/** Everything that a page can say about a company: its address, its name, whose address it is and who signed that. */
function saidOf(company: Company | null | undefined) {
  if (!company) return null;
  const { address, name, usual, statement: s } = company;
  const signed = s && [s.round, s.company, s.name, s.address, s.byCompany, s.byAddress];
  return JSON.stringify([address, name, usual, signed]);
}
/**
 * Whether two answers name the same company at a place. In a private order (id) the page also says whose an address is
 * that was made for it, and that is checked in the newest answer. So it has to be what the person read, to the last
 * signature. In an older order the address is the company, and its name may change.
 */
const sameCompany = (id: string, one: Company | null | undefined, two: Company | null | undefined) =>
  isRef(id) ? saidOf(one) === saidOf(two) : one?.address === two?.address;
/**
 * Whether an answer about a private order names everybody at this trip as the screen did: its three companies, and those
 * of its two stops. Of an older order the ledger's own addresses say enough.
 */
export function sameNames(saw: Shipment, answer: Shipment, position: number): boolean {
  if (!isRef(answer.id)) return true;
  const tripOf = ({ trips }: Shipment) => trips.find((t) => t.live && t.position === position);
  const [shown, theirs] = [tripOf(saw), tripOf(answer)];
  return (
    PARTIES.every((role) => sameCompany(answer.id, shown?.[role], theirs?.[role])) &&
    [position - 1, position].every((at) => {
      const [one, two] = [saw, answer].map(({ stops }) => stops.find((s) => s.position === at)?.company);
      return sameCompany(answer.id, one, two);
    })
  );
}

/**
 * Whether a server answer is still the plan the shipper saw when they pressed. Call it after every answer on the way to
 * a lock. Parties, stops, order, fees, bonus and time limits must be the same. A deadline that the shipper saw as an
 * offset may come back as a time, if all of them were counted from one moment in the last minute before now. A trip's
 * status is no part of this: a screen that reads the ledger itself is ahead of an honest server. lockable holds it.
 */
export function planAgreed(saw: Shipment, answer: Shipment, now: number): string | null {
  if (answer.shipper.address !== saw.shipper.address) return "shipper";
  if (answer.orderFile !== saw.orderFile) return "order";
  if (answer.stops.length !== saw.stops.length) return "stops";
  for (const stop of saw.stops) {
    const theirs = answer.stops.find((s) => s.position === stop.position);
    const same =
      theirs?.name === stop.name &&
      theirs.place === stop.place &&
      sameCompany(answer.id, theirs.company, stop.company);
    if (!same) return `stop ${stop.position}`;
  }
  const live = (shipment: Shipment) => shipment.trips.filter((trip) => trip.live);
  if (live(answer).length !== live(saw).length) return "trips";
  let lead: number | null = null;
  for (const trip of live(saw)) {
    const at = `trip ${trip.position}`;
    const theirs = live(answer).find((t) => t.position === trip.position && t.attempt === trip.attempt);
    if (!theirs) return at;
    for (const role of PARTIES)
      if (!trip[role] || !sameCompany(answer.id, theirs[role], trip[role])) return `${at} ${role}`;
    for (const part of ["pickupFee", "deliveryFee", "bonus", "proveSecs"] as const)
      if (theirs.terms[part] !== trip.terms[part]) return `${at} ${part}`;
    for (const due of ["pickupBy", "deliverBy"] as const) {
      const [mine, time] = [trip.terms[due], theirs.terms[due]];
      if (time === mine) continue;
      if (!isOffset(mine) || isOffset(time)) return `${at} ${due}`;
      lead ??= time - mine;
      if (time - mine !== lead || lead > now || lead < now - 60) return `${at} ${due}`;
    }
  }
  return null;
}

const hex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
/** A simulated logger's public key, from its seed. */
export const loggerKey = (seed: string) =>
  hex(Keypair.fromRawEd25519Seed(rawDigest(seed) as Buffer).rawPublicKey());
/** One try of one trip. */
export type Place = Pick<Trip, "position" | "attempt">;
/**
 * The seeds that a waybill of this try may name: its carrier's own, then the one from before seeds named a carrier. None
 * for a carrier whose address cannot be read: a server can say anything.
 */
function seedsOf(box: string, { position, attempt }: Place, carrier: string): string[] {
  try {
    return [carrierSeed(box, position, attempt, carrier), loggerSeed(box, position, attempt)];
  } catch {
    return [];
  }
}
/** The logger keys that go with them. A new lock always signs for the first. */
export const loggersOf = (box: string, place: Place, carrier: string): string[] =>
  seedsOf(box, place, carrier).map(loggerKey);
/** The seed whose key the ledger names, or undefined. logger null: not locked yet, so it is the carrier's own. */
export function seedFor(
  box: string,
  place: Place,
  carrier: string,
  logger: string | null,
): string | undefined {
  const seeds = seedsOf(box, place, carrier);
  return logger === null ? seeds[0] : seeds.find((seed) => loggerKey(seed) === logger);
}
/** A trip whose waybill still holds money: its carrier can still need its logger's key. */
export const running = (trip: Trip) =>
  trip.live && (trip.status === "open" || trip.status === "moving" || trip.status === "delivered");
/** The key of a trip's logger, and the company that the shipper hands it to. */
export type ToHand = {
  seed: string;
  /** The carrier's address, as the lock on the ledger has it. */
  address: string;
  /** The carrier's name when the shipper locked. Undefined where this browser kept none. */
  name?: string;
  /** The carrier's own key is in this browser too. It needs the link only if it drives with another device. */
  here: boolean;
};
/**
 * What the shipper hands to a trip's carrier on another device. The server names the trip, its carrier and its
 * waybill, and w is that waybill as the ledger has it. Nothing is handed over without it: a company that can still be
 * taken off the plan gets no key, and neither does one that the ledger does not name. The sponsor has to be one of
 * seats, because anybody can lock money of its own with a logger's public key. Only the browser that wrote the order
 * has a seed. called: the carrier's name in this browser's note of the lock. Null for a company of the demo that is
 * among seats: it is in this browser and nowhere else.
 */
export function seedToHand(
  trip: Trip,
  w: Waybill | null | undefined,
  held: Pick<Held, "box" | "order"> | undefined,
  seats: readonly (Pick<Seat, "n" | "name"> & { signer: { address: string } })[],
  called?: string,
): ToHand | null {
  if (!held?.order || !running(trip) || !w || w.id !== trip.waybillId) return null;
  if (w.state !== "Open" && w.state !== "Moving" && w.state !== "Delivered") return null;
  const { sponsor, carrier, logger } = w.terms;
  const seatOf = (address: string) => seats.find((seat) => seat.signer.address === address);
  if (carrier !== trip.carrier?.address || !seatOf(sponsor)) return null;
  const own = seatOf(carrier);
  if (own && isDemo(own)) return null;
  const seed = seedFor(held.box, trip, carrier, logger);
  return seed ? { seed, address: carrier, name: called, here: !!own } : null;
}
/** Whether these terms hash to this id. Terms that cannot be read do not. */
const sound = (id: string, terms: WaybillTerms) => {
  try {
    return waybillId(terms) === id;
  } catch {
    return false;
  }
};

/**
 * The shipment's id on the ledger, worked out here from the order, the key, the signer and the first and last stop.
 * No server answer is taken for it. Null while the order or an end stop is missing.
 */
export function wholeId(plan: Shipment, key: string, sponsor: string): string | null {
  const stops = [...plan.stops].sort((a, b) => a.position - b.position);
  const [origin, destination] = [stops[0]?.company, stops.at(-1)?.company];
  if (!plan.orderFile || stops.length < 2 || !origin || !destination) return null;
  return shipmentId({
    key,
    sponsor,
    origin: origin.address,
    destination: destination.address,
    orderHash: orderHash(new TextEncoder().encode(plan.orderFile)),
  });
}

/**
 * The shipment id that a nonce may come from in this browser. claimed is named in a server's answer or worked out from
 * one, and the server learns the shipment's key at the seal. So it counts only when it is the id this browser sealed.
 * A browser that kept no sealed id takes it only for a waybill whose lock it signed itself.
 */
export const ownId = (
  held: Pick<Held, "sealed">,
  claimed: string | null | undefined,
  signedHere: boolean,
): string | null =>
  claimed && (held.sealed === undefined ? signedHere : held.sealed === claimed) ? claimed : null;

/** An order as its text gives it. */
export type Order = {
  number: string;
  goods: { name: string; quantity: number; unit: string }[];
  deliverTo: string;
  needBy: string;
  note: string;
};
/** Reads an order's text, for every screen and for the guard. Null when the text is no order. */
export function readOrder(file: string | undefined): Order | null {
  try {
    const { v, number, goods, deliverTo, needBy, note } = JSON.parse(file ?? "") as Order & {
      v: number;
    };
    const listed =
      Array.isArray(goods) &&
      goods.every(
        (g) =>
          typeof g?.name === "string" && typeof g.quantity === "number" && typeof g.unit === "string",
      );
    return v === 1 && listed ? { number, goods, deliverTo, needBy, note } : null;
  } catch {
    return null;
  }
}
/**
 * Whether an order's own text lists exactly these goods. Only the text is hashed into the shipment's id, so goods
 * that a server lists beside it are no part of what is sealed. A text that is no order lists nothing.
 */
export function sameGoods(order: string | undefined, goods: Shipment["goods"]) {
  const lines = (all: Shipment["goods"]) =>
    JSON.stringify(all.map(({ name, quantity, unit }) => [name, quantity, unit]));
  const listed = readOrder(order)?.goods;
  return !!listed && lines(listed) === lines(goods);
}
/** Whether the number and the goods that a server lists beside an order are those of the order's own text. */
export const sameOrder = ({
  orderFile,
  number,
  goods,
}: Pick<Shipment, "orderFile" | "number" | "goods">) =>
  readOrder(orderFile)?.number === number && sameGoods(orderFile, goods);

/**
 * Whether a plan's numbers can be signed for. Stops count from 0 with none missing. Every live trip has its own whole
 * number from 1 to the last stop, and a try from 0 to 15. A trip number is hashed to the same bytes as 1 and as "1",
 * so text is no number here.
 */
export function numbered(plan: Shipment): boolean {
  const whole = (n: unknown, from: number, to: number): n is number =>
    typeof n === "number" && Number.isInteger(n) && n >= from && n <= to;
  const stops = plan.stops.map((stop) => stop.position).sort((a, b) => a - b);
  const live = plan.trips.filter((trip) => trip.live);
  return (
    stops.every((position, n) => position === n) &&
    live.every((t) => whole(t.position, 1, stops.length - 1) && whole(t.attempt, 0, TRIES - 1)) &&
    new Set(live.map((t) => t.position)).size === live.length
  );
}

/**
 * Which giver the server is asked for when a trip's deadlines are written: the stop before the trip, the shipper, or
 * the carrier of the last earlier try that was picked up. Null when the trip on the screen names none of them.
 */
export function giverOf(plan: Shipment, t: Trip): "stop" | "shipper" | "carrier" | null {
  const from = plan.stops.find((stop) => stop.position === t.position - 1)?.company?.address;
  const last = plan.trips
    .filter((x) => x.position === t.position && x.attempt < t.attempt && x.pickedAt !== null)
    .sort((a, b) => a.attempt - b.attempt)
    .at(-1)?.carrier?.address;
  const giver = t.giver?.address;
  if (!giver) return null;
  return giver === from
    ? "stop"
    : giver === plan.shipper.address
      ? "shipper"
      : giver === last
        ? "carrier"
        : null;
}

/** A waybill's terms as a store keeps them. Money and times are text, because a store holds no bigint. */
export type KeptTerms = {
  [K in keyof WaybillTerms]: WaybillTerms[K] extends bigint ? string : WaybillTerms[K];
};
/**
 * What a browser notes about one waybill, beside its logger's readings. Every screen keeps it in this one shape and
 * place. signed: the lock this browser signed, written before it is sent. landed: the ledger showed that lock at least
 * once. next: the nonce of the try the shipper asked for after this one, by pressing Replace.
 */
export type Noted = {
  signed?: KeptTerms;
  /** The carrier's name on the screen that the shipper locked from. */
  called?: string;
  landed?: boolean;
  next?: string;
};
/**
 * What a browser keeps for one shipment. sealed: the shipment id it fixed. stops: how many stops the plan had then.
 * order: the order's text, kept only when the order was typed or made in this browser. Without it nothing is locked.
 */
export type Held = { key: string; box: string; order?: string; sealed?: string; stops?: number };
type Run = Stored["runs"][string] & Noted;
/** The part of a browser's store that a lock reads and writes. */
export type Book = {
  shipment(id: string): Held | undefined;
  saveShipment(id: string, held: Stored["shipments"][string] & Held): void;
  runs(): { [waybillId: string]: Run };
  saveRun(waybillId: string, run: Run): void;
};
/** A note as a lock reads it. terms are only those that hash to the note's own waybill id. */
export type Note = { id: string; terms?: WaybillTerms; landed?: boolean; next?: string };
export type Notes = {
  all(): Note[];
  /** The carrier's name when this browser signed a waybill's lock. The ledger has its address, and no name. */
  called(id: string): string | undefined;
  /**
   * Adds to what is noted about a waybill. Throws StoreFault when the browser did not keep it. The first name that is
   * noted for a carrier stays.
   */
  keep(note: Note & { called?: string }): void;
  /** Forgets the terms of a lock that certainly did not land, and its carrier's name. */
  drop(id: string): void;
};
/**
 * The shipment id a browser fixed for a shipment, and how many stops its plan had. Every nonce it signs comes from that
 * id. The id covers only the first and the last stop, so the number of stops is fixed beside it.
 */
export type Sealed = {
  /** id is the shipment the page asked for. */
  of(id: string): string | undefined;
  stops(id: string): number | undefined;
  /** Throws StoreFault when the browser did not keep them, or keeps another id or number for this shipment already. */
  keep(id: string, shipmentId: string, stops: number): void;
};

const random = () => hex(crypto.getRandomValues(new Uint8Array(32)));
const asKept = (t: WaybillTerms): KeptTerms => ({
  ...t,
  pickup_fee: String(t.pickup_fee),
  delivery_fee: String(t.delivery_fee),
  bonus: String(t.bonus),
  pickup_by: String(t.pickup_by),
  deliver_by: String(t.deliver_by),
});
function fromKept(id: string, t: KeptTerms | undefined): WaybillTerms | undefined {
  try {
    if (!t) return undefined;
    const terms: WaybillTerms = {
      ...t,
      prove_secs: Number(t.prove_secs),
      pickup_fee: BigInt(t.pickup_fee),
      delivery_fee: BigInt(t.delivery_fee),
      bonus: BigInt(t.bonus),
      pickup_by: BigInt(t.pickup_by),
      deliver_by: BigInt(t.deliver_by),
    };
    return sound(id, terms) ? terms : undefined;
  } catch {
    return undefined;
  }
}
/**
 * The notes of a browser, kept with each waybill's run. A waybill gets its run here when its lock is signed, with the
 * salt its logger's record will use and no readings.
 */
export const notesOf = (book: Pick<Book, "runs" | "saveRun">): Notes => ({
  all: () =>
    Object.entries(book.runs()).map(([id, run]) => ({
      id,
      terms: fromKept(id, run.signed),
      landed: run.landed === true,
      next: typeof run.next === "string" ? run.next : undefined,
    })),
  called(id) {
    const called = book.runs()[id]?.called;
    return typeof called === "string" ? called : undefined;
  },
  keep({ id, terms, called, landed, next }) {
    const run: Run = { ...(book.runs()[id] ?? { readings: [], salt: random(), refusals: [] }) };
    if (terms) run.signed = asKept(terms);
    if (called) run.called ??= called;
    if (landed) run.landed = true;
    if (next) run.next = next;
    book.saveRun(id, run);
    const kept = book.runs()[id];
    if (terms && JSON.stringify(kept?.signed) !== JSON.stringify(run.signed)) throw new StoreFault();
    if (next && kept?.next !== next) throw new StoreFault();
  },
  drop(id) {
    try {
      const run = book.runs()[id];
      if (run) book.saveRun(id, { ...run, signed: undefined, called: undefined });
    } catch {
      // A note that stays only makes the next lock more careful.
    }
  },
});
/** The sealed ids of a browser, each beside its shipment's key. */
export const sealedOf = (book: Pick<Book, "shipment" | "saveShipment">): Sealed => ({
  of(id) {
    const sealed = book.shipment(id)?.sealed;
    return typeof sealed === "string" ? sealed : undefined;
  },
  stops(id) {
    const stops = book.shipment(id)?.stops;
    return typeof stops === "number" ? stops : undefined;
  },
  keep(id, sealed, stops) {
    const held = book.shipment(id);
    // Both are fixed once. Another id or number is never put in their place.
    const other =
      (held?.sealed !== undefined && held.sealed !== sealed) ||
      (held?.stops !== undefined && held.stops !== stops);
    if (!held || other) throw new StoreFault();
    if (held.sealed === undefined || held.stops === undefined)
      book.saveShipment(id, { order: "", ...held, sealed, stops });
  },
});

/** A lock this browser signed. landed: the ledger showed this waybill to this browser at least once. */
export type Signed = { id: string; terms: WaybillTerms; landed?: boolean };
export type Seen = {
  /** The shipper: the signer's own address. */
  sponsor: string;
  /** Whether the ledger's search for the shipper's waybills was complete. A half-read ledger is not an empty one. */
  whole: boolean;
  /** The waybills read from the ledger: every one the search found and every one this browser keeps a note of. */
  ledger: readonly (Waybill | null)[];
  signed: readonly Signed[];
  /** The nonces of the new tries the shipper asked for by pressing Replace, as this browser noted them. */
  wanted: readonly string[];
  /** The close time of the last ledger. */
  now: number;
};
export type Try =
  /** Sign new terms for this try. */
  | { kind: "open" }
  /** Send these very terms again and sign no others: this browser signed them, and they may still land. */
  | { kind: "again"; signed: Signed }
  /** The ledger holds this try. Sign nothing for it. */
  | { kind: "locked"; waybill: Waybill }
  /** Sign nothing. why names the first thing that does not agree. noted: only this browser's notes know the trip. */
  | { kind: "stop"; why: string; noted: boolean };

/**
 * What a lock may do for one trip. asked is the try the screen names, which came from the server. nonceOf gives the
 * nonce of each try of this trip. Every try from 0 to 15 is looked for among the shipper's waybills and this browser's
 * own locks. The next try is one more than the highest one found, or 0, and it is signed only when the ledger shows
 * the one before as Refunded and the shipper pressed Replace. Any other number is a mismatch.
 */
export function nextTry(asked: number, nonceOf: (attempt: number) => string, seen: Seen): Try {
  const landed = new Map<string, Waybill>();
  for (const w of seen.ledger) if (w && w.terms.sponsor === seen.sponsor) landed.set(w.id, w);
  const unseen = new Map<string, Signed>();
  for (const s of seen.signed)
    if (s.terms.sponsor === seen.sponsor && !landed.has(s.id)) unseen.set(s.id, s);
  const tries = Array.from({ length: TRIES }, (_, attempt) => {
    const nonce = nonceOf(attempt);
    return {
      nonce,
      landed: [...landed.values()].filter((w) => w.terms.nonce === nonce),
      unseen: [...unseen.values()].filter((s) => s.terms.nonce === nonce),
    };
  });
  const noted = tries.some((t) => t.unseen.length) && !tries.some((t) => t.landed.length);
  const stop = (why: string): Try => ({ kind: "stop", why, noted });
  if (!seen.whole) return stop("half-read ledger");
  if (!Number.isInteger(asked) || asked < 0 || asked >= TRIES) return stop("try");
  let highest = -1;
  for (const [attempt, found] of tries.entries())
    if (found.landed.length + found.unseen.length > 0) highest = attempt;
  if (asked < highest || asked > highest + 1) return stop("try");

  const mine = tries[asked];
  if (!mine || mine.landed.length > 1) return stop("twin");
  const [waybill] = mine.landed;
  if (waybill) return waybill.state === "Refunded" ? stop("refunded try") : { kind: "locked", waybill };
  // A lock the ledger once showed did land. A node that no longer returns it does not make the try free again.
  if (mine.unseen.some((s) => s.landed)) return stop("lost waybill");
  // The contract refuses terms whose pickup time has passed, so a lock that never landed can no longer land.
  const alive = mine.unseen.filter((s) => s.terms.pickup_by > BigInt(seen.now));
  if (alive.length > 1) return stop("twin");
  if (alive[0]) return { kind: "again", signed: alive[0] };
  if (asked === 0) return { kind: "open" };
  const before = tries[asked - 1]?.landed ?? [];
  if (before.length !== 1 || before[0]?.state !== "Refunded") return stop("try before");
  return seen.wanted.includes(mine.nonce) ? { kind: "open" } : stop("replace");
}

/** Whether the shipper, on the ledger or in this browser's notes, already has a waybill with one of this box's loggers. */
export function loggedBefore(
  box: string,
  stops: number,
  seen: Pick<Seen, "sponsor" | "ledger" | "signed">,
): boolean {
  const mine = [...seen.ledger, ...seen.signed].flatMap((w) =>
    w && w.terms.sponsor === seen.sponsor ? w.terms : [],
  );
  const loggers = new Set(mine.map((terms) => terms.logger));
  if (!loggers.size) return false;
  // The waybills name their carriers, so one that was taken off the plan since is looked for too.
  const carriers = [...new Set(mine.map((terms) => terms.carrier))];
  for (let position = 1; position < stops; position++)
    for (let attempt = 0; attempt < TRIES; attempt++) {
      const seeds = [
        loggerSeed(box, position, attempt),
        ...carriers.map((carrier) => carrierSeed(box, position, attempt, carrier)),
      ];
      if (seeds.some((seed) => loggers.has(loggerKey(seed)))) return true;
    }
  return false;
}

/**
 * The terms a lock signs for a trip of the shipment with this id. Null until the trip's deadlines are times and it has
 * its three companies. The logger is always the carrier's own, whatever an earlier lock used.
 */
export function termsOf(trip: Trip, sponsor: string, held: Held, id: string): WaybillTerms | null {
  const { terms: t, carrier, giver, receiver } = trip;
  if (isOffset(t.pickupBy) || isOffset(t.deliverBy) || !carrier || !giver || !receiver) return null;
  return {
    nonce: tripNonce(held.key, id, trip.position, trip.attempt),
    sponsor,
    carrier: carrier.address,
    giver: giver.address,
    receiver: receiver.address,
    logger: loggerKey(carrierSeed(held.box, trip.position, trip.attempt, carrier.address)),
    pickup_fee: BigInt(t.pickupFee),
    delivery_fee: BigInt(t.deliveryFee),
    bonus: BigInt(t.bonus),
    pickup_by: BigInt(t.pickupBy),
    deliver_by: BigInt(t.deliverBy),
    prove_secs: t.proveSecs,
  };
}
/**
 * Whether a lock of this plan would send nothing new: this browser's notes hold a lock with the very terms of every
 * trip that waits. Only then is a second send a copy that the contract refuses.
 */
export function signedBefore(plan: Shipment, held: Held | undefined, notes: readonly Note[]): boolean {
  try {
    const sponsor = plan.shipper.address;
    const id = held && wholeId(plan, held.key, sponsor);
    const waiting = plan.trips.filter((t) => t.live && waits(t));
    if (!held || !id || !waiting.length) return false;
    return waiting.every((trip) => {
      const terms = termsOf(trip, sponsor, held, id);
      const waybill = terms && waybillId(terms);
      return notes.some((note) => note.id === waybill && note.terms);
    });
  } catch {
    return false;
  }
}

export type Asked = {
  /** The shipment the page asked for. */
  route: string;
  /** The plan on the screen when the shipper pressed, and the server's newest answer. */
  saw: Shipment;
  answer: Shipment;
  /** The address of the key that signs. */
  sponsor: string;
  /** What this browser kept for the shipment when the press began. Left out, only the plan itself is judged. */
  held?: Held;
  /** The close time of the last ledger. */
  now: number;
};
/** What a lock does for one waiting trip. terms and waybill are null until the trip's deadlines are times. */
export type Step = { trip: Trip } & (
  | { kind: "locked"; waybill: string }
  | { kind: "open" | "again"; terms: WaybillTerms | null; waybill: string | null }
);
export type Verdict =
  /** id is the shipment's id on the ledger. steps is empty until seen is given. */
  | { kind: "go"; id: string; steps: Step[] }
  /** The server has not sealed this plan. Its id may be kept in this browser, and the server asked to seal it. */
  | { kind: "seal"; id: string }
  /**
   * Sign nothing. shipment: the answer is about another shipment. plan: it is not the plan on the screen. sealed: it
   * is not the shipment this browser sealed. ledger: it does not fit what the ledger holds. note: it does not fit
   * what this browser signed before. giver: a trip's giver is not one that may hold its box. holder: the carrier of
   * the try before still has the box, and the new try starts with neither its carrier nor its hand. order: this
   * browser did not write the order.
   */
  | {
      kind: "stop";
      with: "shipment" | "plan" | "sealed" | "ledger" | "note" | "giver" | "holder" | "order";
    }
  /** This browser signed other terms for this trip, and they may still land until their pickup time. */
  | { kind: "pending"; position: number; until: number };

/**
 * Whether the shipper's key may lock, and what for. It is asked again after every server answer on the way to a lock,
 * and nothing is signed unless the last answer still gives go. In order: the answer is about the shipment the page
 * asked for. Its trips and stops are numbered as a plan is. Its order's text is an order, with the number and the
 * goods the page shows. It is the plan on the screen. This browser wrote the order, and the page shows that very text.
 * Its id, worked out here, is the one this browser sealed, with as many stops. With seen, each waiting trip gets the
 * one try that the ledger and this browser's notes allow, for the companies of the stops on the screen. A trip that
 * the ledger does not hold is signed for only if it waited on the screen too.
 */
export function lockable({ route, saw, answer, sponsor, held, now }: Asked, seen?: Seen): Verdict {
  const stop = (what: Extract<Verdict, { kind: "stop" }>["with"]): Verdict => ({
    kind: "stop",
    with: what,
  });
  try {
    if (saw.id !== route || answer.id !== route) return stop("shipment");
    if (!numbered(saw) || !numbered(answer) || saw.shipper.address !== sponsor) return stop("plan");
    // What a page shows of the order must be what its text says, on the screen and in the answer. A text that is
    // no order is not locked for.
    if (!sameOrder(saw) || !sameOrder(answer)) return stop("plan");
    if (planAgreed(saw, answer, now) !== null) return stop("plan");
    if (!held) return { kind: "go", id: "", steps: [] };
    // Only the browser that wrote an order locks it. A text that a server shows is never taken for this browser's
    // own, so a second or cleared browser, or the same order under a new id and key, stops here.
    if (!held.order) return stop("order");
    if (answer.key !== undefined && answer.key !== held.key) return stop("plan");
    // The order this browser kept is the one it seals and locks for, whatever the server returns later.
    if (held.order !== saw.orderFile) return stop("sealed");
    const id = wholeId(saw, held.key, sponsor);
    if (!id) return stop("plan");
    // Every nonce comes from the shipment's id, and that from an order and end stops which the server returns.
    if (held.sealed !== undefined && held.sealed !== id) return stop("sealed");
    // The id does not cover the stops between its ends. One more stop would be one more trip to lock under it.
    if (held.stops !== undefined && held.stops !== saw.stops.length) return stop("sealed");
    if (answer.shipmentId && answer.shipmentId !== id) return stop("plan");
    if (!seen) return { kind: "go", id, steps: [] };

    if (seen.ledger.some((w) => w && !sound(w.id, w.terms))) return stop("ledger");
    // Without a sealed id and its number of stops this would be the first lock. A waybill with one of this box's
    // loggers says it is not.
    const first = held.sealed === undefined || held.stops === undefined;
    if (first && loggedBefore(held.box, saw.stops.length, seen)) return stop("sealed");
    const steps: Step[] = [];
    const waiting = answer.trips
      .filter((t) => t.live && waits(t))
      .sort((a, b) => a.position - b.position);
    for (const trip of waiting) {
      const nonceOf = (attempt: number) => tripNonce(held.key, id, trip.position, attempt);
      const next = nextTry(trip.attempt, nonceOf, seen);
      if (next.kind === "stop") return stop(next.noted ? "note" : "ledger");
      if (next.kind === "locked") {
        const own = { nonce: nonceOf(trip.attempt) };
        if (agreed({ ...trip, waybillId: null }, sponsor, next.waybill, waybillId, own))
          return stop("ledger");
        steps.push({ trip, kind: "locked", waybill: next.waybill.id });
        continue;
      }
      // A page offers to lock the trips it shows as waiting, and names their sum. Nothing is signed for any other.
      const offered = (t: Trip) =>
        t.live && t.position === trip.position && t.attempt === trip.attempt && waits(t);
      if (!saw.trips.some(offered)) return stop("plan");
      // A plan shows each stop's company and never a trip's own giver or receiver, so they must be those companies.
      const at = (position: number) => saw.stops.find((s) => s.position === position)?.company?.address;
      const [giver, receiver] = [trip.giver?.address, trip.receiver?.address];
      if (!receiver || receiver !== at(trip.position)) return stop("plan");
      // A later try may also start with the shipper, or with the carrier that still holds the box: the last earlier
      // try that the ledger, and not the server, shows as picked up, never delivered and Refunded. After a delivery
      // the box is with the receiver.
      const tried = Array.from({ length: trip.attempt }, (_, attempt) => nonceOf(attempt));
      const last = seen.ledger
        .flatMap((w) => (w && w.terms.sponsor === sponsor && w.picked_at > 0 ? w : []))
        .map((w) => ({ w, attempt: tried.indexOf(w.terms.nonce) }))
        .sort((a, b) => b.attempt - a.attempt)[0];
      const holder =
        last &&
        last.attempt >= 0 &&
        last.w.delivered_at === 0 &&
        last.w.state === "Refunded" &&
        last.w.terms.carrier;
      const givers = [at(trip.position - 1), ...(trip.attempt > 0 ? [sponsor, holder] : [])];
      if (!giver || !givers.includes(giver)) return stop("giver");
      // While a carrier still has the box, the shared page follows two next tries and no other: that carrier goes on,
      // or it hands the box to another one itself.
      if (holder && (trip.carrier?.address === holder) === (giver === holder)) return stop("holder");
      const terms = termsOf(trip, sponsor, held, id);
      const waybill = terms && waybillId(terms);
      // Other deadlines under the same nonce would be a second lock, if the first one still lands.
      if (next.kind === "again" && next.signed.id !== waybill)
        return { kind: "pending", position: trip.position, until: Number(next.signed.terms.pickup_by) };
      steps.push({ trip, kind: next.kind, terms, waybill });
    }
    // Every trip is judged before the server is asked to seal a new plan.
    return answer.shipmentId ? { kind: "go", id, steps } : { kind: "seal", id };
  } catch {
    // A field that cannot be read is no plan to sign.
    return stop("plan");
  }
}
