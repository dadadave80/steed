"use client";

// The play of one shipment, or of one trip alone. It reads the ledger before it sends anything, so a closed tab,
// a second tab or a lost answer never sends a step twice. The seal and the temperatures stay in this browser.
import type { Slot } from "@steed/mission/waybill";
import {
  LADDER,
  loggerSeed,
  moneyOf,
  orderHash,
  PROVE_SECS,
  shipmentId,
  tripNonce,
} from "@steed/sdk/shipment";
import type { Company, Draft, Shipment, Trip } from "@steed/sdk/shipment-wire";
import type {
  Act,
  Answer,
  Chain,
  Filing,
  Signer,
  Waybill,
  WaybillTerms,
} from "@steed/sdk/waybill-types";
import { useEffect, useState } from "react";
import {
  agreed,
  dated,
  isOffset,
  LATE_PLAN,
  NO_SUCH_GIVER,
  NOT_ALL_READ,
  NOT_KEPT,
  NOT_THE_LEDGER,
  NOT_THE_PLAN,
  NOT_THE_RECORD,
  NOT_THE_SEALED,
  planAgreed,
  TRIES,
} from "./agreed";
import { ORDER_FILE, SEATS, SHIPMENT } from "./sample";
import { SOLO } from "./setup";
import { change, stored } from "./store";
import {
  type Play,
  type Press,
  type Reading,
  type Seat,
  type ShipApi,
  ShipFault,
  type Stored,
} from "./types";
import { answerWords, xlm } from "./words";

type Lie = "changeAnswer" | "swapReadings";
/** A waybill's terms as a store keeps them. Money and times are text, because a store holds no bigint. */
export type KeptTerms = {
  [K in keyof WaybillTerms]: WaybillTerms[K] extends bigint ? string : WaybillTerms[K];
};
/**
 * A lie the contract refused when asked. hash: the failed transaction that records it on the ledger, or empty.
 * ended: how the recording ended when it left no transaction. silent: Stellar gave no answer. no: it failed for sure,
 * or the contract answered with another error. Neither: this browser does not know, as after a reload in the middle.
 */
export type Refusal = Stored["runs"][string]["refusals"][number] & { ended?: "silent" | "no" };
/**
 * What this browser keeps about one waybill: the logger's raw readings, the record's salt and the lies it tried.
 * The rest is kept beside them under the same waybill id, because the store has no other place for it.
 */
export type Run = Omit<Stored["runs"][string], "refusals"> & {
  refusals: Refusal[];
  /**
   * The lock this browser signed for this waybill. It is written before the lock is sent. The shipper's board keeps
   * its locks under this name and in this form too, so each screen reads the other's.
   */
  signed?: KeptTerms;
  /** The ledger showed that lock to this browser at least once. Such a note is never taken back. */
  landed?: boolean;
  /** How many times that lock was sent. Only a note with one send can be taken back by the press that made it. */
  sends?: number;
  /** The page played this trip, because the visitor asked. */
  byPage?: boolean;
  /** The visitor put this trip's cheat on the slip. */
  cheat?: boolean;
  /** Lies whose recording was sent and got no answer: the transaction of each. */
  lost?: { [press in Lie]?: string };
};
export type Secrets = Stored["shipments"][string] & {
  /** The shipment id this browser fixed before its first lock. Every nonce it signs comes from that id. */
  sealed?: string;
};
export type { Slot };
/** What survives a reload. Only the store behind it touches the browser's storage. */
export type Kept = {
  shipment(id: string): Secrets | undefined;
  saveShipment(id: string, secrets: Secrets): void;
  /** The simulated logger's seed for one try of a trip, if this browser holds it. */
  seed(id: string, position: number, attempt: number): string | undefined;
  run(waybillId: string): Run | undefined;
  /** Every waybill this browser keeps something about. */
  runs(): { [waybillId: string]: Run };
  saveRun(waybillId: string, run: Run): void;
};
/** A trip as its logger saw it, once the ledger has set both times. */
export type Trace = {
  id: string;
  seed: string;
  readings: Reading[];
  pickedAt: number;
  deliveredAt: number;
  salt: string;
};
/** The simulated logger and the prover. Nothing it is given leaves the browser but a filing. */
export type Logger = {
  /** The logger's public key, 64 hex digits. */
  key(seed: string): string;
  /** The 16 readings a record would hold if the box were signed for at deliveredAt. Throws if a reading is missing. */
  slots(trace: Pick<Trace, "readings" | "pickedAt" | "deliveredAt">): Slot[];
  /** Whether one reading fails the rule: seal opened, or outside 2 to 8 °C. */
  fails(slot: Slot): boolean;
  /** The signed record and a true proof about it. */
  file(trace: Trace): Promise<Filing>;
  /** A real proof about 16 invented readings that pass (cold) or fail. Its record is not the logger's. */
  forge(trace: Trace, cold: boolean): Promise<Filing>;
  /** Loads the prover's files ahead of the first proof. */
  warm?(): void;
};
export type PlayWorld = {
  chain: Chain;
  seats: Seat[];
  /** The Steed server, asked as one company. Never called for a single trip. */
  api(seat: Seat): ShipApi;
  kept: Kept;
  logger: Logger;
  waybillId(terms: WaybillTerms): string;
  /** This browser's clock, in milliseconds. Only the simulated logger uses it. */
  clock(): number;
  wait(ms: number): Promise<void>;
  /** Runs the work unless another tab of this browser is already doing it. Answers null when one is. */
  alone<T>(name: string, work: () => Promise<T>): Promise<T | null>;
  /**
   * Whether a transaction is on the ledger as a failed call about this waybill. Null when it is not there, or when
   * nobody can say. A world without it never looks a lost answer up.
   */
  failedThere?(waybillId: string, hash: string): Promise<boolean | null>;
};

export type Box = {
  /** The lid, now. */
  open: boolean;
  /** The seal. Once opened it stays opened. */
  opened: boolean;
  /** The newest reading, in hundredths of a degree. */
  centi: number;
  /** The readings so far, at most 16. After delivery they are the signed record's. */
  slots: Slot[];
  signed: boolean;
  /** How many of the slots fail the rule. */
  failing: number;
  /** The reading the seal opened at, counted from 1. 0 while it is closed. */
  openedFrom: number;
};
/** The next press. away: the companies it needs whose keys are not in this browser. No seat stands in for them. */
export type Next = NonNullable<Play["next"]> & { away?: Company[] };
/** The play, and what only this browser knows about it. */
export type LivePlay = Play & {
  next: Next | null;
  /** False until the ledger has answered once. */
  ready: boolean;
  /** The close time of the last ledger this page saw. */
  now: number;
  /** done says why the last press did not do it. A lie that was refused did what it was pressed for. */
  wrong: boolean;
  /** Stellar did not answer the last read. That is not a refusal. */
  quiet: boolean;
  /** What the Steed server said when it could not answer. */
  fault: string | null;
  boxes: { [position: number]: Box };
  lies: { [position: number]: Run["refusals"] };
  /** The lies this page is sending to the ledger at this moment. */
  recording: { [position: number]: Lie[] };
  /** This browser is making a proof. Nothing has been asked or sent yet. */
  making: boolean;
  /** The trip whose cheat is on the slip. */
  cheat: number;
  /** Trips whose proof is on its way while the next trip goes ahead. */
  proving: number[];
  /** The trip the page is playing by itself, because the visitor asked. */
  pagePlays: number | null;
  pagePlayed: number[];
  /** The contract said yes to a lie when asked. Nothing more is sent. */
  stopped: boolean;
  closeBox(position: number): void;
  /** Puts the cheat of this trip on the slip. */
  cheatOn(position: number): void;
  /** The page signs this trip's steps with its companies' own keys. */
  playItself(position: number): Promise<void>;
  refresh(): Promise<void>;
  /** Puts on the slip what another screen of this play has just done. */
  told(words: string): void;
};
type Own = {
  seats?: readonly { n: Seat["n"]; address: string }[];
  /** Trips whose proof is on its way. The next trip does not wait for them. */
  proving?: ReadonlySet<number>;
  cheat?: { position: number; opened: boolean; lies: Run["refusals"] };
};

const ok = <T>(value: T) => ({ kind: "ok", value }) as const;
const failed = (why: "wallet" | "signature" | "funds" | "other") => ({ kind: "failed", why }) as const;
const closed = ["cold", "warm", "refunded"];
const NO_PROOF = "No valid proof came in time.";
const LIES: readonly Lie[] = ["changeAnswer", "swapReadings"];
/** Whether a box holds the whole signed record: all 16 readings, as the logger signed them. */
const hasRecord = (box: Box | undefined): box is Box => !!box && box.signed && box.slots.length === 16;
const asKept = (t: WaybillTerms): KeptTerms => ({
  ...t,
  pickup_fee: String(t.pickup_fee),
  delivery_fee: String(t.delivery_fee),
  bonus: String(t.bonus),
  pickup_by: String(t.pickup_by),
  deliver_by: String(t.deliver_by),
});
const fromKept = (t: KeptTerms): WaybillTerms => ({
  ...t,
  prove_secs: Number(t.prove_secs),
  pickup_fee: BigInt(t.pickup_fee),
  delivery_fee: BigInt(t.delivery_fee),
  bonus: BigInt(t.bonus),
  pickup_by: BigInt(t.pickup_by),
  deliver_by: BigInt(t.deliver_by),
});

/** A trip as the ledger has it. The page's own read wins over what the server last saw. */
function seen(trip: Trip, w: Waybill | undefined, at: number, ledger: number | null): Trip {
  if (!w) return trip;
  return {
    ...trip,
    terms: {
      pickupFee: String(w.terms.pickup_fee),
      deliveryFee: String(w.terms.delivery_fee),
      bonus: String(w.terms.bonus),
      pickupBy: Number(w.terms.pickup_by),
      deliverBy: Number(w.terms.deliver_by),
      proveSecs: w.terms.prove_secs,
    },
    logger: w.terms.logger,
    waybillId: w.id,
    status: w.state.toLowerCase() as Trip["status"],
    pickedAt: w.picked_at || null,
    deliveredAt: w.delivered_at || null,
    closedAt: w.closed_at || null,
    root: w.root,
    seenLedger: ledger,
    seenAt: at,
  };
}
const withLedger = (
  shipment: Shipment,
  waybills: readonly (Waybill | null)[],
  now: number,
  ledger: number | null = null,
) =>
  shipment.trips.map((trip) =>
    seen(trip, waybills.find((w) => w && w.id === trip.waybillId) ?? undefined, now, ledger),
  );

/**
 * The one thing to press next, and who presses it. now is the close time of the last ledger, never the visitor's clock.
 * The next pickup waits for the delivery before it. A proof that is on its way does not hold the next trip back.
 * Money whose deadline has passed comes before everything else, on whichever trip it is.
 */
export function nextPress(
  shipment: Shipment,
  waybills: readonly (Waybill | null)[],
  now: number,
  own: Own = {},
): Next | null {
  const trips = withLedger(shipment, waybills, now)
    .filter((trip) => trip.live)
    .sort((a, b) => a.position - b.position);
  /**
   * A press that needs these companies' keys. It goes to the first of them that this browser holds, and the others are
   * named as away. Without a list of seats the sample's usual seat numbers stand.
   */
  const by = (press: Press, position: number, usual: number, ...needs: (Company | null)[]): Next => {
    const all = own.seats;
    if (!all) return { press, position, seat: Math.min(usual, 9) as Seat["n"] };
    const held = needs.map((company) => all.find((s) => s.address === company?.address)?.n);
    const away = needs.filter((company, n): company is Company => !!company && held[n] === undefined);
    const seat = held.find((n) => n !== undefined) ?? all[0]?.n ?? (Math.min(usual, 9) as Seat["n"]);
    return away.length ? { press, position, seat, away } : { press, position, seat };
  };
  /** A press that anyone may send. Nobody is waited for. */
  const anyone = (press: Press, position: number, usual: number, first: Company | null): Next => {
    const { press: p, position: at, seat } = by(press, position, usual, first);
    return { press: p, position: at, seat };
  };
  const late = trips.find(({ status, terms, deliveredAt, position }) =>
    status === "open"
      ? now >= terms.pickupBy
      : status === "moving"
        ? now >= terms.deliverBy
        : status === "delivered" &&
          !own.proving?.has(position) &&
          now >= (deliveredAt ?? 0) + terms.proveSecs,
  );
  if (late) return anyone("refund", late.position, 1, shipment.shipper);
  const unlocked = trips.find((trip) => trip.status === "planned" || trip.status === "waiting");
  // A plan whose pickup time has passed cannot be locked. The contract takes no such terms.
  if (unlocked && (isOffset(unlocked.terms.pickupBy) || now < unlocked.terms.pickupBy))
    return by("lock", unlocked.position, 1, shipment.shipper);
  for (const trip of trips) {
    const { position, status } = trip;
    if (status === "open") return by("pickup", position, position + 4, trip.giver, trip.carrier);
    if (status === "moving")
      return now < (trip.pickedAt ?? 0) + 15
        ? by("openBox", position, position + 1, trip.carrier)
        : by("deliver", position, position + 5, trip.receiver);
    if (status === "delivered") {
      if (own.proving?.has(position)) continue;
      const cheat = own.cheat?.position === position ? own.cheat : null;
      if (!cheat) return anyone("prove", position, position + 1, trip.carrier);
      const lied = (press: Press) => cheat.lies.some((lie) => lie.press === press);
      return anyone(
        !lied("changeAnswer") ? "changeAnswer" : !lied("swapReadings") ? "swapReadings" : "prove",
        position,
        cheat.opened ? position + 1 : 1,
        cheat.opened ? trip.carrier : shipment.shipper,
      );
    }
    // A trip that was refunded before the box arrived has to be replaced before anything else can happen.
    if (status === "refunded" && trip.deliveredAt === null) return null;
  }
  return null;
}

const none = () => Promise.reject(Error("This build holds no keys."));
const nobody: Signer = { address: SHIPMENT.me, message: none, authorize: none, transaction: none };
const sampleSeat = (n: number, signer: Signer = nobody): Seat => {
  const { name, short, what } = SEATS[n - 1] ?? { name: "", short: "", what: "" };
  return { n: n as Seat["n"], name, short, what, signer };
};
/** The sample's trip 1 alone, with this browser's own companies on it. */
function oneTrip(seats: readonly Seat[]): Shipment {
  const company = (n: number): Company => {
    const seat = seats.find((s) => s.n === n) ?? sampleSeat(n);
    return { address: seat.signer.address, name: seat.name };
  };
  const [shipper, carrier, giver, receiver] = [1, 2, 5, 6].map(company) as [
    Company,
    Company,
    Company,
    Company,
  ];
  return {
    ...SHIPMENT,
    id: "",
    me: shipper.address,
    shipper,
    tripCount: 1,
    stops: SHIPMENT.stops.slice(0, 2).map((stop, n) => ({ ...stop, company: n ? receiver : giver })),
    trips: SHIPMENT.trips.slice(0, 1).map((trip) => ({ ...trip, carrier, giver, receiver })),
  };
}
/** The sample standing still, for the moment before the ledger answers and for a build that holds no keys. */
function still(solo: boolean): LivePlay {
  const shipment = solo ? oneTrip([]) : SHIPMENT;
  const idle = async () => {};
  return {
    shipment,
    me: sampleSeat(1),
    money: moneyOf(shipment.trips),
    next: null,
    busy: null,
    done: null,
    press: async () => failed("other"),
    wrong: false,
    ready: false,
    now: 0,
    quiet: false,
    fault: null,
    boxes: {},
    lies: {},
    recording: {},
    making: false,
    cheat: 1,
    proving: [],
    pagePlays: null,
    pagePlayed: [],
    stopped: false,
    closeBox: () => {},
    cheatOn: () => {},
    playItself: idle,
    refresh: idle,
    told: () => {},
  };
}

const random = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
const calm = [0, 6, -4, 9, -7, 3];
const short = (seats: readonly Seat[], company: Company | null) =>
  seats.find((s) => s.signer.address === company?.address)?.short ?? company?.name ?? "The carrier";
const and = (names: (string | null | undefined)[]) => [...new Set(names.filter(Boolean))].join(" and ");
const total = (trip: Trip) =>
  BigInt(trip.terms.pickupFee) + BigInt(trip.terms.deliveryFee) + BigInt(trip.terms.bonus);
const faultLine = (error: unknown) =>
  error instanceof ShipFault
    ? error.message || "Steed is not answering."
    : "Something broke on this page. Nothing was sent. Load it again.";

/** Plays one shipment in a world. solo plays the sample's first trip alone and calls no server. */
export function makePlay(world: PlayWorld, id: string, solo = false) {
  const { chain, kept, logger } = world;
  const heard = new Set<(play: LivePlay) => void>();
  const waybills = new Map<string, Waybill>();
  const lids = new Set<number>();
  const proving = new Set<number>();
  const pagePlayed = new Set<number>();
  const sending = new Set<string>();
  const filings = new Map<string, Promise<Filing>>();
  const limits = new Map<string, string>();
  const tails = new Map<string, Promise<unknown>>();
  let base: Shipment = solo ? oneTrip(world.seats) : still(false).shipment;
  let own: string | null = null;
  let loaded = false;
  let ready = false;
  let now = 0;
  let ledger: number | null = null;
  let searched = false;
  let searchedOut: string | null = null;
  let half = false;
  let making = false;
  let offset = Number.NEGATIVE_INFINITY;
  let quiet = false;
  let fault: string | null = null;
  let busy: Press | null = null;
  let done: string | null = null;
  let wrong = false;
  let cheating: number | null = null;
  let pagePlays: number | null = null;
  let stopped = false;
  /** The last press found another tab at the same work. */
  let elsewhere = false;
  let play = still(solo);
  let turn: Promise<unknown> = Promise.resolve();

  const seatOf = (company: Company | null | undefined) =>
    world.seats.find((s) => s.signer.address === company?.address);
  const shipperSeat = () => seatOf(base.shipper) ?? world.seats.find((s) => s.n === 1);
  const fresh = (): Run => ({ readings: [], salt: random(), refusals: [] });
  const liveTrips = () =>
    withLedger(base, [...waybills.values()], now, ledger)
      .filter((trip) => trip.live)
      .sort((a, b) => a.position - b.position);
  const ledgerMs = () => world.clock() + (Number.isFinite(offset) ? offset : 0);
  const secrets = () => kept.shipment(solo ? SOLO : id);
  const seedOf = (trip: Trip) =>
    solo
      ? (() => {
          const box = secrets()?.box;
          return box ? loggerSeed(box, 1, 0) : undefined;
        })()
      : kept.seed(id, trip.position, trip.attempt);

  /** The shipment's id on the ledger, worked out here from its first and last stop. No server answer is taken for it. */
  function wholeId(plan: Shipment, key: string, sponsor: string, order: string | undefined) {
    const stops = [...plan.stops].sort((a, b) => a.position - b.position);
    const [origin, destination] = [stops[0]?.company?.address, stops.at(-1)?.company?.address];
    if (!origin || !destination || order === undefined) return null;
    return shipmentId({
      key,
      sponsor,
      origin,
      destination,
      orderHash: orderHash(new TextEncoder().encode(order)),
    });
  }
  /** The single trip's own shipment id, so its nonce cannot meet another waybill's. */
  function oneNonce(key: string) {
    const [origin, destination] = [base.stops[0]?.company, base.stops[1]?.company];
    const whole = shipmentId({
      key,
      sponsor: base.shipper.address,
      origin: origin?.address ?? "",
      destination: destination?.address ?? "",
      orderHash: orderHash(new TextEncoder().encode(ORDER_FILE)),
    });
    return tripNonce(key, whole, 1, 0);
  }
  /** What only this browser can know of a trip's waybill: its nonce from the shipment's key, and its logger. */
  function ownOf(t: Trip) {
    const [held, seed] = [secrets(), seedOf(t)];
    // The order is this browser's own copy where it kept one. A server that leaves the order out changes nothing.
    const whole =
      held && !solo ? wholeId(base, held.key, base.shipper.address, held.order || base.orderFile) : null;
    return {
      // A browser that holds the key and cannot work the nonce out agrees to no waybill.
      nonce: !held
        ? undefined
        : solo
          ? oneNonce(held.key)
          : whole
            ? tripNonce(held.key, whole, t.position, t.attempt)
            : "",
      logger: seed ? logger.key(seed) : undefined,
    };
  }
  /** The locks this browser signed and wrote down, for any of these nonces. A note that does not hash back is no note. */
  function signedBefore(nonces: readonly string[]) {
    const found: { id: string; terms: WaybillTerms; landed: boolean }[] = [];
    for (const [wid, run] of Object.entries(kept.runs())) {
      if (!run.signed || !nonces.includes(run.signed.nonce)) continue;
      try {
        const terms = fromKept(run.signed);
        if (world.waybillId(terms) === wid) found.push({ id: wid, terms, landed: run.landed === true });
      } catch {
        // Not terms at all.
      }
    }
    return found;
  }
  /** Writes a lock down before it is sent, and counts the send. False when this browser did not keep it. */
  function remember(wid: string, terms: WaybillTerms) {
    try {
      const run = kept.run(wid) ?? fresh();
      // A note that is here already stands for at least one send that may still land.
      const earlier = run.signed ? (run.sends ?? 1) : 0;
      kept.saveRun(wid, { ...run, signed: asKept(terms), sends: earlier + 1 });
    } catch {
      return false;
    }
    return signedBefore([terms.nonce]).some((note) => note.id === wid);
  }
  /** Takes a lock's note back, once it is certain that the lock is not on the ledger and never can be. */
  function forgetLock(wid: string) {
    const run = kept.run(wid);
    if (!run?.signed) return;
    try {
      kept.saveRun(wid, { ...run, signed: undefined });
    } catch {
      // The note stays. It can only stop a lock, never cause one.
    }
  }
  /** Marks a lock's note once the ledger has shown the lock, so that it counts when a node no longer returns it. */
  function sawLock(wid: string) {
    const run = kept.run(wid);
    if (!run?.signed || run.landed) return;
    try {
      kept.saveRun(wid, { ...run, landed: true });
    } catch {
      // Without the mark the note counts until its pickup time.
    }
  }
  type Found = { id: string; nonce: string; there: Waybill | null };
  /**
   * Every lock with one of these nonces: what the ledger has among the shipper's waybills, and what this browser
   * signed. The ledger's search reaches only as far back as the node keeps events, and a note is read by its own id.
   * A search that is not whole answers nothing, and then nothing is signed.
   */
  async function known(sponsor: string, nonces: readonly string[]): Promise<Step | { found: Found[] }> {
    const scan = await chain.opened(sponsor);
    if (scan.kind !== "ok") return { answer: scan };
    if (!scan.value.complete) return { answer: failed("other"), said: NOT_ALL_READ };
    const notes = signedBefore(nonces);
    const ids = [...new Set([...scan.value.ids, ...notes.map((note) => note.id)])];
    const read = ids.length ? await chain.read(ids) : ok([]);
    if (read.kind !== "ok") return { answer: read };
    const found: Found[] = [];
    for (const w of read.value)
      if (w && w.terms.sponsor === sponsor && nonces.includes(w.terms.nonce))
        found.push({ id: w.id, nonce: w.terms.nonce, there: w });
    for (const { id: wid, terms, landed } of notes) {
      if (found.some((lock) => lock.id === wid)) sawLock(wid);
      // The ledger does not have these terms, and after their pickup time the contract takes them no more. They
      // never locked and never can, so the note is spent. A lock the ledger once showed did land, and its note stays.
      else if (!landed && BigInt(now) >= terms.pickup_by) forgetLock(wid);
      else found.push({ id: wid, nonce: terms.nonce, there: null });
    }
    return { found };
  }
  /**
   * The single trip's waybill. This browser's own note says which it is. Without a note the shipper's waybills are
   * searched until one search is whole, and until then the page does not know whether the trip is locked. The search
   * is heavy on a node, so only a read that also asks the server makes it: the first, every fifth, and a lock's.
   */
  async function findOwn(search: boolean): Promise<Answer<unknown>> {
    const key = secrets()?.key;
    // Another tab may have written the note, or taken a spent one back, since the last read.
    const notes = key ? signedBefore([oneNonce(key)]) : [];
    own = (notes.find((note) => waybills.has(note.id)) ?? notes[0])?.id ?? searchedOut;
    if (!key || own || searched) {
      half = false;
      return ok(null);
    }
    if (!search) return { kind: "silent", why: "busy" };
    half = false;
    const nonce = oneNonce(key);
    const opened = await chain.opened(base.shipper.address);
    if (opened.kind !== "ok") return opened;
    if (!opened.value.complete) {
      half = true;
      return { kind: "silent", why: "busy" };
    }
    const read = opened.value.ids.length ? await chain.read(opened.value.ids) : ok([]);
    if (read.kind !== "ok") return read;
    own = searchedOut = read.value.find((w) => w?.terms.nonce === nonce)?.id ?? null;
    searched = true;
    return ok(null);
  }

  /** The simulated logger. One reading a second on the ledger's clock while the box is out, and never a gap. */
  function sample(trip: Trip, w: Waybill, upTo: number, opening = false) {
    if (!w.picked_at) return;
    const run = kept.run(w.id) ?? fresh();
    const end = w.delivered_at
      ? w.delivered_at * 1000
      : Math.min(upTo, Number(w.terms.deliver_by) * 1000);
    const readings = [...run.readings];
    const last = readings.at(-1);
    let centi = last?.centi ?? 460;
    let opened = last?.opened ?? false;
    const open = lids.has(trip.position);
    let at = last ? (Math.floor(last.at / 1000) + 1) * 1000 : w.picked_at * 1000;
    for (; at <= end; at += Math.max(1, Math.floor((at / 1000 - w.picked_at) / 1800)) * 1000) {
      const rest = 460 + (calm[(at / 1000 - w.picked_at) % calm.length] ?? 0);
      centi = open ? Math.min(centi + 45, 2200) : centi > rest + 30 ? centi - 30 : rest;
      opened ||= open;
      readings.push({ at, centi, opened });
    }
    // The seal breaks at the moment the box opens, not at the next whole second.
    const newest = readings.at(-1)?.at;
    if (opening && !w.delivered_at && newest !== undefined)
      readings.push({ at: Math.max(Math.floor(upTo), newest + 1), centi, opened: true });
    if (readings.length === run.readings.length && kept.run(w.id)) return;
    try {
      kept.saveRun(w.id, { ...run, readings });
    } catch {
      // A browser that will not keep the readings cannot prove this trip later. The trip itself goes on.
    }
  }
  function sampleAll(opening?: number) {
    for (const trip of liveTrips()) {
      const w = trip.waybillId ? waybills.get(trip.waybillId) : undefined;
      if (!w) continue;
      // A browser that read nothing while the box was out makes up no record afterwards.
      if (w.state === "Moving" || (w.state === "Delivered" && kept.run(w.id)?.readings.length))
        sample(trip, w, ledgerMs(), opening === trip.position);
    }
  }
  function boxOf(trip: Trip): Box | undefined {
    const w = trip.waybillId ? waybills.get(trip.waybillId) : undefined;
    const run = w ? kept.run(w.id) : undefined;
    if (!w?.picked_at || !run?.readings.length) return undefined;
    const signed = w.delivered_at > 0;
    const readings = signed ? run.readings.filter((r) => r.at <= w.delivered_at * 1000) : run.readings;
    const last = readings.at(-1);
    if (!last) return undefined;
    const until = signed ? w.delivered_at : Math.floor(last.at / 1000);
    let slots: Slot[] = [];
    try {
      slots =
        signed || until - w.picked_at >= 15
          ? logger.slots({ readings, pickedAt: w.picked_at, deliveredAt: until })
          : readings.filter((r) => r.at % 1000 === 0).slice(0, 16);
    } catch {
      // A record with a gap cannot be shown or proven.
    }
    const opened = signed ? slots.some((slot) => slot.opened) : last.opened;
    return {
      open: lids.has(trip.position) && !signed,
      opened,
      centi: last.centi,
      slots,
      signed,
      failing: slots.filter((slot) => logger.fails(slot)).length,
      openedFrom: slots.findIndex((slot) => slot.opened) + 1,
    };
  }

  /** One read of the ledger, and of the server when asked. Nothing is sent. */
  async function look(server: boolean): Promise<Answer<unknown>> {
    if (solo) {
      const found = await findOwn(server);
      if (found.kind !== "ok") return found;
      base = oneTrip(world.seats);
      base = { ...base, trips: base.trips.map((trip) => ({ ...trip, waybillId: own })) };
    } else if (server || !loaded) {
      const reader = shipperSeat() ?? world.seats[0];
      try {
        if (!reader) throw new ShipFault(401, "NO_SESSION", "Sign in to see this.");
        base = await world.api(reader).get(id);
        loaded = true;
        fault = null;
      } catch (error) {
        fault = faultLine(error);
      }
    }
    // Until the server has answered once, base is only the sample. Nothing of it is asked of the ledger or shown.
    const shown = solo || loaded;
    const ids = shown ? base.trips.flatMap((trip) => trip.waybillId ?? []) : [];
    const [time, read] = await Promise.all([chain.time(), ids.length ? chain.read(ids) : ok([])]);
    if (time.kind !== "ok") return time;
    if (read.kind !== "ok") return read;
    now = time.value.at;
    ledger = time.value.ledger;
    offset = Math.max(offset, now * 1000 - world.clock());
    for (const w of read.value) if (w) waybills.set(w.id, w);
    ready = shown;
    return ok(null);
  }
  function emit() {
    const trips = withLedger(base, [...waybills.values()], now, ledger);
    const shipment: Shipment = {
      ...base,
      trips,
      ledger: { stale: quiet, reason: quiet ? "down" : null, ledger, at: now || null },
    };
    const boxes: LivePlay["boxes"] = {};
    const lies: LivePlay["lies"] = {};
    const recording: LivePlay["recording"] = {};
    let chosen: number | null = null;
    for (const trip of trips.filter((t) => t.live)) {
      const box = boxOf(trip);
      if (box) boxes[trip.position] = box;
      const run = trip.waybillId ? kept.run(trip.waybillId) : undefined;
      if (run?.refusals.length) lies[trip.position] = run.refusals;
      if (run?.byPage) pagePlayed.add(trip.position);
      if (run?.cheat) chosen = trip.position;
      const going = LIES.filter((lie) => sending.has(`${trip.waybillId}/${lie}`));
      if (going.length) recording[trip.position] = going;
    }
    const cheat = cheating ?? chosen ?? (pagePlayed.has(1) ? 2 : 1);
    // A lie needs the record. A browser that does not hold all 16 readings is offered none.
    const record = boxes[cheat];
    const next =
      stopped || pagePlays !== null || !ready
        ? null
        : nextPress(base, [...waybills.values()], now, {
            seats: world.seats.map((s) => ({ n: s.n, address: s.signer.address })),
            proving,
            cheat: hasRecord(record)
              ? { position: cheat, opened: record.opened, lies: lies[cheat] ?? [] }
              : undefined,
          });
    // The company whose turn it is, if its key is here. If not, a company of this browser that the trip names, and
    // never a seat that only has the usual number.
    const at = trips.find((t) => t.live && t.position === next?.position);
    const me =
      (next && !next.away ? world.seats.find((s) => s.n === next.seat) : undefined) ??
      (next?.away ? [at?.carrier, at?.giver, at?.receiver].map(seatOf).find(Boolean) : undefined) ??
      seatOf(base.shipper) ??
      (next?.away ? world.seats[0] : shipperSeat()) ??
      sampleSeat(1);
    play = {
      shipment,
      me,
      money: moneyOf(trips),
      next,
      busy,
      done,
      wrong,
      press,
      ready,
      now,
      quiet,
      fault,
      boxes,
      lies,
      recording,
      making,
      cheat,
      proving: [...proving],
      pagePlays,
      pagePlayed: [...pagePlayed],
      stopped,
      closeBox,
      cheatOn,
      playItself,
      refresh,
      told,
    };
    for (const hear of heard) hear(play);
  }
  /** Reads, lets the logger catch up and tells the screens. One at a time, so an older read never lands on a newer one. */
  function sync(server = false): Promise<Answer<unknown>> {
    const mine = turn.then(async () => {
      const answer = await look(server).catch((): Answer<unknown> => ({ kind: "silent", why: "down" }));
      quiet = answer.kind !== "ok";
      if (!quiet) sampleAll();
      if (!quiet && server) await findLost();
      emit();
      return answer;
    });
    turn = mine;
    return mine;
  }
  const refresh = async () => void (await sync(true));
  function told(words: string) {
    done = words;
    wrong = false;
    emit();
  }
  const trip = (position: number) => play.shipment.trips.find((t) => t.live && t.position === position);

  /** One trip's terms. whole and sponsor are this browser's own: the id worked out here and the address that signs. */
  function termsOf(
    t: Trip,
    key: string,
    seed: string,
    whole: string,
    sponsor: string,
  ): WaybillTerms | null {
    if (!t.carrier || !t.giver || !t.receiver) return null;
    return {
      nonce: tripNonce(key, whole, t.position, t.attempt),
      sponsor,
      carrier: t.carrier.address,
      giver: t.giver.address,
      receiver: t.receiver.address,
      logger: logger.key(seed),
      pickup_fee: BigInt(t.terms.pickupFee),
      delivery_fee: BigInt(t.terms.deliveryFee),
      bonus: BigInt(t.terms.bonus),
      pickup_by: BigInt(t.terms.pickupBy),
      deliver_by: BigInt(t.terms.deliverBy),
      prove_secs: t.terms.proveSecs,
    };
  }
  /**
   * Sends one open, unless the ledger already has it. 302 after a lock means it is already locked. The lock is written
   * down in this browser before it goes out, and a browser that will not keep the note sends nothing.
   */
  async function open(terms: WaybillTerms, payer: Signer): Promise<Step> {
    const wid = world.waybillId(terms);
    if (waybills.has(wid)) return { answer: ok(null) };
    if (BigInt(now) >= terms.pickup_by) return { answer: failed("other"), said: LATE_PLAN };
    if (!remember(wid, terms)) return { answer: failed("other"), said: NOT_KEPT };
    const sent = await chain.send({ kind: "open", terms }, { payer, signers: [] });
    const fine = sent.kind === "ok" || (sent.kind === "refused" && sent.code === 302);
    await sync();
    if (fine || waybills.has(wid)) {
      sawLock(wid);
      return { answer: ok(null) };
    }
    // A failure or a refusal is certain: nothing of this send landed. Other terms may be signed for this trip only
    // if no other send of these terms is out, so the note goes only when this press made it and nobody sent it since.
    if (sent.kind !== "silent" && kept.run(wid)?.sends === 1) forgetLock(wid);
    return { answer: sent };
  }
  async function lockOne(payer: Signer): Promise<Step> {
    const t = base.trips[0];
    if (!t?.carrier || !t.giver || !t.receiver) return { answer: failed("other") };
    let held = secrets();
    if (!held) {
      held = { key: random(), box: random(), order: ORDER_FILE };
      try {
        kept.saveShipment(SOLO, held);
      } catch {
        // Without its key and logger kept, the trip could never be proven. Nothing is locked.
        return { answer: failed("other"), said: NOT_KEPT };
      }
    }
    // The ledger and this browser's own note are read again before every lock, whatever this tab saw earlier.
    const nonce = oneNonce(held.key);
    const before = await known(base.shipper.address, [nonce]);
    if ("answer" in before) return before;
    const there = before.found.find((lock) => lock.there);
    if (there) {
      own = searchedOut = there.id;
      await sync();
      return { answer: ok(null) };
    }
    const [pickupBy, deliverBy] = LADDER[0];
    // Terms that were sent and not seen to land are sent again as they were, so they cannot lock twice.
    const terms: WaybillTerms = signedBefore([nonce])[0]?.terms ?? {
      nonce,
      sponsor: base.shipper.address,
      carrier: t.carrier.address,
      giver: t.giver.address,
      receiver: t.receiver.address,
      logger: logger.key(loggerSeed(held.box, 1, 0)),
      pickup_fee: BigInt(t.terms.pickupFee),
      delivery_fee: BigInt(t.terms.deliveryFee),
      bonus: BigInt(t.terms.bonus),
      pickup_by: BigInt(now + pickupBy),
      deliver_by: BigInt(now + deliverBy),
      prove_secs: PROVE_SECS,
    };
    own = world.waybillId(terms);
    return open(terms, payer);
  }
  /**
   * Locks every trip that waits. saw is the plan on the screen when the shipper pressed. Every server answer on the way
   * must still be that plan, and the terms are built from this browser's own key, seeds and address. Which try of a trip
   * is locked is for the ledger and this browser's notes to say, never for the server.
   */
  async function lock(saw: Shipment): Promise<Step> {
    const no = (why: "signature" | "other" = "other"): Step => ({ answer: failed(why) });
    const off: Step = { answer: failed("other"), said: NOT_THE_PLAN };
    const shipper = shipperSeat();
    if (!shipper) return no("signature");
    if (solo) return own && waybills.has(own) ? { answer: ok(null) } : lockOne(shipper.signer);
    if (!loaded || fault) return no();
    const sponsor = shipper.signer.address;
    if (saw.shipper.address !== sponsor) return no("signature");
    const api = world.api(shipper);
    const held = secrets();
    const key = held?.key ?? saw.key;
    const whole = key ? wholeId(saw, key, sponsor, saw.orderFile) : null;
    if (!key || !whole || !base.shipmentId) return no();
    // Every nonce comes from the shipment's id, and that from an order and end stops which the server returns. The id
    // this browser fixed before its first lock is the only one it signs for.
    if (held?.sealed !== undefined && held.sealed !== whole)
      return { answer: failed("other"), said: NOT_THE_SEALED };
    let plan = saw;
    const wrong = (answer: Shipment) =>
      planAgreed(plan, answer, now) !== null ||
      (answer.key !== undefined && answer.key !== key) ||
      answer.shipmentId !== whole;
    if (wrong(base)) return off;
    const waiting = (s: Shipment) =>
      s.trips.filter((t) => t.live && (t.status === "planned" || t.status === "waiting"));
    const todo = waiting(base);
    if (!todo.length) return { answer: ok(null) };
    // A lock whose pickup time has passed is not sent. The contract would only answer Terms.
    if (todo.some((t) => !isOffset(t.terms.pickupBy) && now >= t.terms.pickupBy))
      return { answer: failed("other"), said: LATE_PLAN };

    // Every try of this shipment's trips that was ever locked, by the ledger and by this browser's own notes.
    // They are read before anything is written to the server, and half an answer ends the press here.
    const nonces = new Map(
      base.trips
        .filter((t) => t.live)
        .map((t) => [
          t.position,
          Array.from({ length: TRIES }, (_, attempt) => tripNonce(key, whole, t.position, attempt)),
        ]),
    );
    const before = await known(sponsor, [...nonces.values()].flat());
    if ("answer" in before) return before;

    // The plan's deadlines are offsets until now. The real ones are written before anything is signed.
    const loose = todo.filter((t) => isOffset(t.terms.pickupBy));
    if (loose.length) {
      if (base.orderFile === undefined) return no();
      const lead = now;
      if (!base.trips.some((t) => t.waybillId)) {
        const draft: Draft = {
          orderFile: base.orderFile,
          stops: base.stops.map(({ name, place }) => ({ name, place })),
          trips: dated(base, lead)
            .trips.filter((t) => t.live)
            .map((t) => ({ ...t.terms, mode: t.mode })),
        };
        base = await api.savePlan(id, base.revision, draft);
        plan = dated(plan, lead);
        if (wrong(base)) return off;
      }
      // Other trips are on the ledger already, so the whole plan cannot be written again. Each new try is.
      else
        for (const t of loose) {
          const from = base.stops.find((stop) => stop.position === t.position - 1)?.company?.address;
          // After a pickup the box is with the carrier of the try before, and that carrier hands it on.
          const last = base.trips
            .filter((x) => x.position === t.position && x.attempt < t.attempt && x.pickedAt !== null)
            .sort((a, b) => a.attempt - b.attempt)
            .at(-1)?.carrier?.address;
          const giver =
            t.giver?.address === from
              ? "stop"
              : t.giver?.address === sponsor
                ? "shipper"
                : last && t.giver?.address === last
                  ? "carrier"
                  : null;
          if (!giver) return { answer: failed("other"), said: NO_SUCH_GIVER };
          const terms = {
            ...t.terms,
            pickupBy: lead + t.terms.pickupBy,
            deliverBy: lead + t.terms.deliverBy,
          };
          base = await api.saveTrip(id, t.position, {
            attempt: t.attempt,
            terms,
            newCarrier: false,
            giver,
          });
          plan = {
            ...plan,
            trips: plan.trips.map((x) => (x.live && x.position === t.position ? { ...x, terms } : x)),
          };
          if (wrong(base)) return off;
        }
    }
    const plans: WaybillTerms[] = [];
    for (const t of waiting(base)) {
      const seed = seedOf(t);
      const terms = seed ? termsOf(t, key, seed, whole, sponsor) : null;
      const mine = nonces.get(t.position);
      if (!terms || !mine) return no();
      // The id is worked out here from the terms. The server is only told it.
      const wid = world.waybillId(terms);
      const tries = before.found
        .map((lock) => ({ ...lock, attempt: mine.indexOf(lock.nonce) }))
        .filter((lock) => lock.attempt >= 0);
      const highest = Math.max(-1, ...tries.map((lock) => lock.attempt));
      const clash: Step = {
        answer: failed("other"),
        said: tries.length && tries.every((lock) => !lock.there) ? NOT_THE_RECORD : NOT_THE_LEDGER,
      };
      // The try number is not the server's to choose. It is the highest try ever locked, or one more, or 0.
      if (t.attempt !== highest && t.attempt !== highest + 1) return clash;
      // A new try is signed only when the ledger shows that the money of every try before it went back.
      if (tries.some((lock) => lock.attempt < t.attempt && lock.there?.state !== "Refunded"))
        return clash;
      // A try that was locked or sent before is only ever sent again with the very same terms.
      if (tries.some((lock) => lock.attempt === t.attempt && lock.id !== wid)) return clash;
      if (t.waybillId !== wid) {
        base = await api.link(id, t.position, t.attempt, wid);
        if (wrong(base)) return off;
      }
      plans.push(terms);
    }
    // The shipment id is fixed in this browser before its first lock. Without that, nothing is sent.
    if (plans.length && held?.sealed === undefined) {
      try {
        if (held) kept.saveShipment(id, { ...held, sealed: whole });
      } catch {
        // Not kept. The read below says so.
      }
      if (secrets()?.sealed !== whole) return { answer: failed("other"), said: NOT_KEPT };
    }
    await sync();
    for (const terms of plans) {
      const step = await open(terms, shipper.signer);
      if (step.answer.kind !== "ok") return step;
    }
    return { answer: ok(null) };
  }

  function traceOf(t: Trip, w: Waybill): Trace | null {
    const [run, seed] = [kept.run(w.id), seedOf(t)];
    if (!run?.readings.length || !seed || !w.delivered_at) return null;
    return {
      id: w.id,
      seed,
      readings: run.readings.filter((r) => r.at <= w.delivered_at * 1000),
      pickedAt: w.picked_at,
      deliveredAt: w.delivered_at,
      salt: run.salt,
    };
  }
  /** The logger's record and the true proof, made once for each waybill. */
  function filingOf(t: Trip, w: Waybill): Promise<Filing> | null {
    const trace = traceOf(t, w);
    if (!trace) return null;
    const made = filings.get(w.id) ?? logger.file(trace);
    filings.set(w.id, made);
    made.catch(() => filings.delete(w.id));
    return made;
  }
  /** One waybill's sends go out one after another, so a lie never lands after the proof that closes the trip. */
  function queued<T>(wid: string, work: () => Promise<T>): Promise<T> {
    const mine = (tails.get(wid) ?? Promise.resolve()).then(work, work);
    tails.set(
      wid,
      mine.catch(() => {}),
    );
    return mine;
  }
  /**
   * Notes a refused lie. hash: the failed transaction it stands in on the ledger. ended: how its recording ended
   * without one. lost: a transaction that was sent and got no answer.
   */
  function saveLie(wid: string, press: Lie, hash: string, ended?: Refusal["ended"], lost?: string) {
    const run = kept.run(wid);
    if (!run) return;
    const lie: Refusal = ended ? { press, hash, ended } : { press, hash };
    const refusals = [...run.refusals.filter((made) => made.press !== press), lie];
    try {
      kept.saveRun(wid, { ...run, refusals, lost: { ...run.lost, [press]: lost } });
    } catch {
      // The refusal stands on the ledger whether this browser keeps the note or not.
    }
  }
  /** A lie whose recording was sent and got no answer is looked up by its transaction, where the world can. */
  async function findLost() {
    if (!world.failedThere) return;
    for (const t of liveTrips()) {
      const lost = t.waybillId ? kept.run(t.waybillId)?.lost : undefined;
      if (!t.waybillId || !lost) continue;
      for (const press of LIES) {
        const hash = lost[press];
        const there = hash ? await world.failedThere(t.waybillId, hash).catch(() => null) : null;
        if (hash && there) saveLie(t.waybillId, press, hash);
      }
    }
  }

  /** after: what a refused lie still has to do once the slip is given back. */
  type Step = { answer: Answer<unknown>; said?: string; after?: () => Promise<void> };
  /** One press, after a fresh read. release lets the slip move on while a send that needs no one is still on its way. */
  async function act(
    p: Press,
    position: number,
    release: (said?: string) => void,
    saw: Shipment,
  ): Promise<Step> {
    const read = await sync(p === "lock");
    // Half an answer about the shipper's waybills is not silence, and it is no ground for a lock either.
    if (read.kind !== "ok")
      return half ? { answer: failed("other"), said: NOT_ALL_READ } : { answer: read };
    const as = (who: (string | null | undefined)[], what: string) => `Done as ${and(who)}: ${what}`;
    if (p === "lock") {
      const { answer, said } = await lock(saw).catch((error): Step => {
        fault = faultLine(error);
        return { answer: failed("other") };
      });
      const open = liveTrips().filter((t) => t.status === "open");
      const sum = open.reduce((all, t) => all + total(t), 0n);
      return {
        answer,
        said:
          answer.kind === "ok"
            ? as(
                [base.shipper.name],
                `${xlm(sum)} XLM locked in ${open.length} ${open.length === 1 ? "waybill" : "waybills"}.`,
              )
            : (said ?? fault ?? undefined),
      };
    }
    const t = liveTrips().find((x) => x.position === position);
    const w = t?.waybillId ? waybills.get(t.waybillId) : undefined;
    if (!t || !w) return { answer: failed("other") };
    const wid = w.id;
    const carrier = seatOf(t.carrier);
    // The server only says which waybill is this trip's. Before any key signs, the ledger's own terms must be this
    // trip: the same companies and money, the nonce of this browser's key, and the key that signs in its own role.
    const planned = base.trips.find((x) => x.live && x.position === position);
    const signs =
      p === "pickup"
        ? { carrier: carrier?.signer.address, giver: seatOf(t.giver)?.signer.address }
        : p === "deliver"
          ? { receiver: seatOf(t.receiver)?.signer.address }
          : {};
    if (
      !planned ||
      agreed(planned, base.shipper.address, w, world.waybillId, { ...ownOf(planned), signs })
    )
      return { answer: failed("other"), said: NOT_THE_LEDGER };
    const name = short(world.seats, t.carrier);
    const fee = (...parts: bigint[]) => xlm(parts.reduce((a, b) => a + b, 0n));
    const { pickup_fee: pickup, delivery_fee: delivery, bonus } = w.terms;
    /** A step the ledger already has is done, whoever sent it. A lost answer is looked up before anything is said. */
    const sendOnce = async (
      step: Act,
      by: { payer: Signer; signers: Signer[] },
      from: Waybill["state"],
      landed: (seen: Waybill) => boolean,
    ): Promise<Answer<unknown>> => {
      if (landed(w)) return ok(null);
      if (w.state !== from) return failed("other");
      const sent = await chain.send(step, by);
      await sync();
      const after = waybills.get(wid);
      return sent.kind !== "ok" && after && landed(after) ? ok(null) : sent;
    };

    if (p === "openBox") {
      if (w.state !== "Moving") return { answer: failed("other") };
      sampleAll();
      lids.add(position);
      sampleAll(position);
      return { answer: ok(null), said: as([t.carrier?.name], "box opened. The seal is broken.") };
    }
    if (p === "pickup") {
      const before = liveTrips().find((x) => x.position === position - 1);
      if (w.state === "Open" && before && before.deliveredAt === null)
        return { answer: failed("other"), said: `The box is still on trip ${before.position}.` };
      const giver = seatOf(t.giver);
      if (!carrier || !giver) return { answer: failed("signature") };
      const answer = await sendOnce(
        { kind: "pickup", id: wid },
        { payer: carrier.signer, signers: [giver.signer] },
        "Open",
        (x) => x.picked_at > 0,
      );
      // The proof files are asked for now, so they are here before the box is.
      if (answer.kind === "ok") logger.warm?.();
      return {
        answer,
        said: as([t.giver?.name, t.carrier?.name], `pickup signed. ${name} has ${fee(pickup)}.`),
      };
    }
    if (p === "deliver") {
      const receiver = seatOf(t.receiver);
      if (!receiver) return { answer: failed("signature") };
      const answer = await sendOnce(
        { kind: "deliver", id: wid },
        { payer: receiver.signer, signers: [] },
        "Moving",
        (x) => x.delivered_at > 0,
      );
      return {
        answer,
        said: as([t.receiver?.name], `box signed for. ${name} has ${fee(pickup, delivery)}.`),
      };
    }
    if (p === "refund" || p === "withdraw") {
      // Anyone may send a refund after its time, so any company of this browser pays for the call.
      const payer = shipperSeat() ?? carrier ?? world.seats[0];
      if (!payer) return { answer: failed("signature") };
      if (w.state === "Cold" || w.state === "Warm") return { answer: failed("other") };
      const back =
        w.state === "Open" ? pickup + delivery + bonus : w.state === "Moving" ? delivery + bonus : bonus;
      const answer = await sendOnce(
        { kind: "refund", id: wid },
        { payer: payer.signer, signers: [] },
        w.state,
        (x) => x.state === "Refunded",
      );
      return { answer, said: as([payer.name], `${fee(back)} XLM went back to the shipper.`) };
    }

    // The proof and the two lies. All three need the logger's record, which only this browser holds.
    if (w.state !== "Delivered")
      return {
        answer: p === "prove" && (w.state === "Cold" || w.state === "Warm") ? ok(null) : failed("other"),
      };
    // Past the proof window the contract takes no proof at all. Nothing is asked and nothing is sent, and its
    // answer Late is never shown as if the visitor had done something wrong.
    const over: Step = { answer: failed("other"), said: NO_PROOF };
    if (now >= w.delivered_at + w.terms.prove_secs)
      return { answer: failed("other"), said: `${NO_PROOF} Nothing was sent.` };
    const late = (answer: Answer<unknown>) => answer.kind === "refused" && answer.code === 305;
    const filed = hasRecord(boxOf(t)) ? filingOf(t, w) : null;
    if (!filed)
      return {
        answer: failed("other"),
        said: "This browser does not hold this trip's readings. Nothing was sent.",
      };
    /** A proof is made in this browser. The slip says so until it is ready. */
    const make = async (proof: Promise<Filing>) => {
      making = true;
      emit();
      try {
        return await proof;
      } finally {
        making = false;
        emit();
      }
    };
    const filing = await make(filed);
    const opened = boxOf(t)?.opened ?? !filing.cold;
    const liar =
      (play.cheat === position || p !== "prove" ? (opened ? carrier : shipperSeat()) : carrier) ??
      carrier ??
      shipperSeat() ??
      world.seats[0];
    if (!liar) return { answer: failed("signature") };
    const honest: Act = { kind: "prove", id: wid, ...filing };
    // The honest call's limits are taken before any lie, because a refused question gives none.
    if (!limits.has(wid)) {
      const asked = await chain.ask(honest);
      if (asked.kind !== "ok") {
        await sync();
        return late(asked) ? over : { answer: asked };
      }
      limits.set(wid, asked.value.limits);
    }
    const limit = limits.get(wid) as string;
    if (p === "prove") {
      const later = liveTrips().some((x) => x.position > position && !closed.includes(x.status));
      const proof = queued(wid, () =>
        chain.send(honest, { payer: liar.signer, signers: [], limits: limit }),
      );
      if (later) {
        proving.add(position);
        release(`Sent as ${liar.name}: the proof of trip ${position}. Anyone can send one.`);
      }
      const sent = await proof.finally(() => proving.delete(position));
      await sync();
      const state = waybills.get(wid)?.state;
      const settled = state === "Cold" || state === "Warm";
      if (!settled && late(sent)) return over;
      return {
        answer: settled ? ok(null) : sent,
        said: as(
          [liar.name],
          (settled ? state === "Cold" : filing.cold)
            ? `proof filed. ${name} has all ${fee(pickup, delivery, bonus)}.`
            : `proof filed. ${fee(bonus)} XLM went back to the shipper.`,
        ),
      };
    }
    if (p !== "changeAnswer" && p !== "swapReadings") return { answer: failed("other") };
    const trace = traceOf(t, w);
    if (!trace) return { answer: failed("other") };
    const forged = p === "swapReadings" ? await make(logger.forge(trace, !filing.cold)) : filing;
    const lie: Act = { ...honest, cold: !filing.cold, binding: forged.binding, proof: forged.proof };
    const asked = await chain.ask(lie);
    if (asked.kind === "ok") {
      stopped = true;
      return {
        answer: failed("other"),
        said: `The contract said yes to a lie. We only asked. Nothing was sent and no money has moved. This should never happen, so do not trust this contract. The ${fee(bonus)} XLM is still locked.`,
      };
    }
    if (asked.kind !== "refused" || asked.code !== 307) {
      await sync();
      return late(asked) ? over : { answer: asked };
    }
    saveLie(wid, p, "");
    const said = as([liar.name], `refused. ${fee(bonus)} XLM is still locked.`);
    // The same lie goes on the public ledger, with the honest call's limits. It fails there too. Only while that call
    // is on its way does the page say that it is sending.
    const going = `${wid}/${p}`;
    const after = async () => {
      sending.add(going);
      const recording = queued(wid, () =>
        chain.recordRefusal(lie, { payer: liar.signer, limits: limit }),
      ).finally(() => sending.delete(going));
      release(said);
      const recorded = await recording;
      if (recorded.kind === "ok") saveLie(wid, p, recorded.value.hash);
      // No answer. A transaction that was sent is looked up now and at every later read of the server.
      else if (recorded.kind === "silent") saveLie(wid, p, "", "silent", recorded.hash);
      // It failed for sure, or the contract answered with another error. The refused lie is not on the ledger.
      else saveLie(wid, p, "", "no");
      await findLost();
      await sync();
    };
    return { answer: asked, said, after };
  }

  async function run(p: Press, position: number): Promise<Answer<null>> {
    // One press sends once. A second press while the first is on its way sends nothing.
    if (busy) return failed("other");
    elsewhere = false;
    // What the screen shows at the press. A lock signs this plan and no other.
    const saw = play.shipment;
    busy = p;
    emit();
    const t = trip(position);
    const due =
      !t || (p !== "refund" && p !== "withdraw")
        ? undefined
        : t.status === "open"
          ? t.terms.pickupBy
          : t.status === "moving"
            ? t.terms.deliverBy
            : (t.deliveredAt ?? 0) + t.terms.proveSecs;
    let free = false;
    let released: string | null = null;
    const release = (said?: string) => {
      free = true;
      busy = null;
      if (said) {
        done = released = said;
        wrong = false;
      }
      emit();
    };
    let step: Step | null = null;
    try {
      step = await world.alone(`steed.ship/${solo ? SOLO : id}/${p === "lock" ? p : position}`, () =>
        act(p, position, release, saw),
      );
      // The trip's lock has ended here, so the next press on this trip is taken while the lie is still on its way.
      await step?.after?.();
    } catch (error) {
      step = { answer: failed("other"), said: faultLine(error) };
    } finally {
      // The slip is given back whatever happened, also when a wallet or the prover threw.
      if (!free) busy = null;
    }
    // Another tab is doing this very thing. This tab sends nothing and waits for the ledger.
    if (!step) {
      elsewhere = true;
      await sync();
      return failed("other");
    }
    const { answer, said } = step;
    // A press that let the slip go says how it ended only if no later press has spoken since.
    const mine = !free || done === released;
    if (answer.kind === "ok") {
      if (mine && said) {
        done = said;
        wrong = false;
      }
    } else if (!free || answer.kind !== "refused") {
      done = (answer.kind === "failed" && said) || answerWords(answer, due);
      wrong = true;
    }
    await sync(p === "lock");
    return answer.kind === "ok" ? ok(null) : answer;
  }
  // While the page plays a trip, and after the contract said yes to a lie, a press sends nothing.
  const press = (p: Press, position: number): Promise<Answer<null>> =>
    pagePlays === null && !stopped ? run(p, position) : Promise.resolve(failed("other"));

  function closeBox(position: number) {
    if (!lids.has(position)) return;
    sampleAll();
    lids.delete(position);
    const t = trip(position);
    wrong = false;
    done = `Done as ${t?.carrier?.name ?? "the carrier"}: box closed. The seal stays broken in the record.`;
    emit();
  }
  /** Notes a choice of the visitor beside the trip's readings, so that it outlives a reload. */
  function note(position: number, choice: Pick<Run, "byPage" | "cheat">) {
    const wid = trip(position)?.waybillId;
    try {
      if (wid) kept.saveRun(wid, { ...(kept.run(wid) ?? fresh()), ...choice });
    } catch {
      // Without the note only a reload forgets the choice.
    }
  }
  function cheatOn(position: number) {
    cheating = position;
    note(position, { cheat: true });
    emit();
  }
  async function playItself(position: number) {
    if (pagePlays !== null || busy) return;
    pagePlays = position;
    pagePlayed.add(position);
    // The trip still says who played it after a reload, and the cheat stays on the next one.
    note(position, { byPage: true });
    emit();
    try {
      for (let tries = 0; tries < 400; tries++) {
        await sync();
        const t = liveTrips().find((x) => x.position === position);
        if (!t || closed.includes(t.status) || t.status === "planned" || t.status === "waiting") break;
        const step: Press | null =
          t.status === "open"
            ? "pickup"
            : t.status === "delivered"
              ? "prove"
              : now >= (t.pickedAt ?? 0) + 15
                ? "deliver"
                : null;
        if (!step) {
          await world.wait(2000);
          continue;
        }
        const answer = await run(step, position);
        const early = answer.kind === "refused" && answer.code === 306;
        // On any trouble the page stops playing, and the visitor carries on by hand. The trip is then not the page's,
        // also after a reload, unless another tab goes on playing it.
        if (answer.kind !== "ok" && !early) {
          if (!elsewhere) {
            pagePlayed.delete(position);
            note(position, { byPage: false });
          }
          break;
        }
        if (early) await world.wait(2000);
      }
    } finally {
      pagePlays = null;
      await sync();
    }
  }

  let watchers = 0;
  let timer: ReturnType<typeof setInterval> | undefined;
  let beats = 0;
  /** The logger reads once a second. The ledger is read every third second, and the server every fifth read. */
  function beat() {
    beats++;
    if (beats % 3 === 0 && !busy) void sync(beats % 15 === 0);
    else if (ready && !quiet) {
      sampleAll();
      emit();
    }
  }
  return {
    get: () => play,
    refresh,
    ready: sync(true).then(() => {
      // A trip the page was playing when the tab went away is played to its end.
      const asked = liveTrips().find(
        (t) => t.waybillId && kept.run(t.waybillId)?.byPage && !closed.includes(t.status),
      );
      if (asked) void playItself(asked.position);
    }),
    subscribe(hear: (play: LivePlay) => void) {
      heard.add(hear);
      hear(play);
      return () => void heard.delete(hear);
    },
    /** As subscribe, and the play keeps itself fresh for as long as somebody watches. */
    watch(hear: (play: LivePlay) => void) {
      heard.add(hear);
      hear(play);
      if (++watchers === 1) timer = setInterval(beat, 1000);
      return () => {
        heard.delete(hear);
        if (--watchers === 0) clearInterval(timer);
      };
    },
  };
}
export type Engine = ReturnType<typeof makePlay>;

/** The store of this browser, as the play uses it. */
export const storeKept: Kept = {
  shipment: (id) => stored().shipments[id],
  saveShipment: (id, secrets) =>
    void change((store) => {
      store.shipments[id] = secrets;
    }),
  seed(id, position, attempt) {
    const { shipments, loggers } = stored();
    const box = shipments[id]?.box;
    return box ? loggerSeed(box, position, attempt) : loggers[`${id}/${position}`];
  },
  run: (id) => stored().runs[id],
  runs: () => stored().runs,
  saveRun: (id, run) =>
    void change((store) => {
      store.runs[id] = run;
    }),
};
/** One tab at a time, through the browser's own locks. A browser without them has only the ledger's own guard. */
export async function alone<T>(name: string, work: () => Promise<T>): Promise<T | null> {
  const locks = globalThis.navigator?.locks;
  if (!locks) return work();
  return locks.request(name, { ifAvailable: true }, (lock) => (lock ? work() : null));
}

const engines = new Map<string, Promise<Engine>>();
/** Stellar Testnet, the Steed server and the companies this browser made. It is put together in the browser, once. */
let real: Promise<PlayWorld> | undefined;
async function browserWorld(): Promise<PlayWorld> {
  const [
    { TESTNET },
    { keySigner, waybillChain, waybillId },
    { shipApi },
    { browserSeats },
    { logger },
  ] = await Promise.all([
    import("@steed/accounts/protocol"),
    import("@steed/sdk/waybill"),
    import("./client"),
    import("./wallet"),
    import("./prove"),
  ]);
  let made: { of: string; seats: Seat[] } | undefined;
  return {
    chain: waybillChain(TESTNET.rpcUrl),
    // Companies can be made after the play starts, so they are read again whenever the store's list changes.
    get seats() {
      const of = stored()
        .companies.map((company) => `${company.seat}${company.secret}`)
        .join();
      if (made?.of !== of) made = { of, seats: browserSeats(keySigner) };
      return made.seats;
    },
    api: shipApi,
    kept: storeKept,
    logger,
    waybillId,
    clock: Date.now,
    wait: (ms) => new Promise((done) => setTimeout(done, ms)),
    alone,
    // A recording whose answer was lost is looked up by its transaction, with the receipt's own reader.
    async failedThere(waybill, hash) {
      try {
        const { lookUp } = await import("../../components/ship/receipt-link");
        const [seen] = await lookUp(waybill, [hash]);
        return seen ? seen.act === "prove" && !seen.landed : null;
      } catch {
        return null;
      }
    },
  };
}
function browser() {
  if (!real) {
    real = browserWorld();
    real.catch(() => {
      real = undefined;
    });
  }
  return real;
}

/**
 * The shared play of one shipment, or of one trip alone when solo is set. Every screen of a shipment shares one play,
 * so a company's screen can change without the logger losing a reading.
 */
export function usePlay(id: string, solo = false): LivePlay {
  const [play, setPlay] = useState(() => still(solo));
  useEffect(() => {
    let stop = () => {};
    let gone = false;
    const name = solo ? SOLO : `shipment ${id}`;
    let engine = engines.get(name);
    if (!engine) {
      // Only a fake build loads the fake. The test is written out here so every other build drops the import.
      engine =
        process.env.NEXT_PUBLIC_STEED_SHIP_FAKE === "1"
          ? import("./fake").then(({ pagePlay }) => pagePlay(id, solo))
          : browser().then((world) => makePlay(world, id, solo));
      engines.set(name, engine);
      engine.catch(() => engines.delete(name));
    }
    engine.then(
      (found) => {
        if (!gone) stop = found.watch(setPlay);
      },
      () => {},
    );
    return () => {
      gone = true;
      stop();
    };
  }, [id, solo]);
  return play;
}
