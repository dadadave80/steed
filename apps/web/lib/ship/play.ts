"use client";

// The play of one shipment, or of one trip alone. It reads the ledger before it sends anything, so a closed tab,
// a second tab or a lost answer never sends a step twice. The seal and the temperatures stay in this browser.
import type { Slot } from "@steed/mission/waybill";
import { isRef } from "@steed/sdk/private";
import {
  LADDER,
  loggerSeed,
  moneyOf,
  orderHash,
  PROVE_SECS,
  shipmentId,
  tripNonce,
} from "@steed/sdk/shipment";
import type { Company, Shipment, Trip } from "@steed/sdk/shipment-wire";
import type { heldHalf, readHalf } from "@steed/sdk/waybill";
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
import { isDemo, signInTo, signInTurn } from "./acting";
import {
  agreed,
  isOffset,
  type KeptTerms,
  LATE_PLAN,
  loggersOf,
  NO_ORDER_HERE,
  NO_SEAT_HERE,
  NO_SUCH_GIVER,
  NOT_ALL_READ,
  NOT_KEPT,
  NOT_THE_HOLDER,
  NOT_THE_LEDGER,
  NOT_THE_PLAN,
  NOT_THE_RECORD,
  NOT_THE_SEALED,
  nextTry,
  notesOf,
  ownId,
  type Place,
  sameNames,
  sealedOf,
  seedFor,
  seedToHand,
  type ToHand,
  waits,
  wholeId,
} from "./agreed";
import { asking } from "./asking";
import { gaps, planFirst, stranded } from "./board";
import { known, type Lock, lock as lockBy, send } from "./lock";
import { type Looks, readyToLock, readyToPickUp } from "./private/ready";
import { forPress, StopFault, seatIn as seatInOrder } from "./private/stop";
import { LOGGER, pressFault } from "./private/words";
import { ORDER_FILE, SEATS, SHIPMENT } from "./sample";
import { noting } from "./sent";
import { SOLO } from "./setup";
import { change, StoreFault, stored } from "./store";
import { useOfTurn, useTurn } from "./turn";
import {
  type Play,
  type Press,
  type Reading,
  type Seat,
  type ShipApi,
  ShipFault,
  type Stored,
} from "./types";
import { answerWords, clock, noLogger, wrongLogger, xlm } from "./words";

type Lie = "changeAnswer" | "swapReadings";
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
  /** The lock this browser signed for this waybill, as the guard keeps it for every screen (Noted in agreed.ts). */
  signed?: KeptTerms;
  called?: string;
  landed?: boolean;
  next?: string;
  /** The page played this trip, because the visitor asked. */
  byPage?: boolean;
  /** The visitor put this trip's cheat on the slip. */
  cheat?: boolean;
  /** The carrier chose to file no proof. Nothing is signed for that, and a proof can still come before its deadline. */
  unsaid?: boolean;
  /** The carrier's key signed the pickup here, so its logger is on until the stop signs, whether a page is open or not. */
  on?: boolean;
  /** Lies whose recording was sent and got no answer: the transaction of each. */
  lost?: { [press in Lie]?: string };
};
export type Secrets = Stored["shipments"][string] & {
  /** The shipment id this browser fixed before its first lock. Every nonce it signs comes from that id. */
  sealed?: string;
  /** How many stops the plan had when that id was fixed. */
  stops?: number;
};
export type { Slot };
/** What survives a reload. Only the store behind it touches the browser's storage. */
export type Kept = {
  shipment(id: string): Secrets | undefined;
  saveShipment(id: string, secrets: Secrets): void;
  /**
   * The simulated logger's seed for one try of a trip, if this browser holds it. carrier and logger are what the
   * ledger's waybill names. The browser that wrote the order works the seed out, and any other has it from a link.
   */
  seed(id: string, place: Place & { carrier: string; logger: string | null }): string | undefined;
  /** Keeps the seed that came with a trip's link, in place of an older one for that trip. */
  saveSeed(id: string, position: number, seed: string): void;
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
  /** What reads one company's half of a pickup, and what gives it back for the other company to send. */
  half: { read: typeof readHalf; held: typeof heldHalf };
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
  /** A company as it acts in an order. A world without it asks this browser's own book. */
  seatIn?(seat: Seat, id: string): Seat;
  /** What is looked at before a lock and a pickup. A world without it asks Stellar and its faucet. */
  looks?: Looks;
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
/** What a browser holds of a trip's logger key: the ledger's own, another one, or none. */
export type LoggerKey = "here" | "other" | "none";
/**
 * The next press. away: the companies it needs whose keys are not in this browser. No seat stands in for them. plan: the
 * lock names companies that are not in this browser, and only the plan shows their addresses, so it is pressed there.
 */
export type Next = NonNullable<Play["next"]> & { away?: Company[]; plan?: true };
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
  /** The trip whose cheat is on the slip. Null where the shipper is not a company of the demo. */
  cheat: number | null;
  /** Trips whose proof is on its way while the next trip goes ahead. */
  proving: number[];
  /** Delivered trips whose carrier chose to say nothing. The next trip does not wait for them. */
  unsaid: number[];
  /** The trip the page is playing by itself, because the visitor asked. */
  pagePlays: number | null;
  pagePlayed: number[];
  /** The contract said yes to a lie when asked. Nothing more is sent. */
  stopped: boolean;
  closeBox(position: number): void;
  /** Puts the cheat of this trip on the slip. */
  cheatOn(position: number): void;
  /** Leaves this trip without a proof and goes on. Sends and signs nothing. Answers the next press. */
  sayNothing(position: number): Next | null;
  /** The page signs this trip's steps with its companies' own keys. */
  playItself(position: number): Promise<void>;
  refresh(): Promise<void>;
  /** Puts on the slip what another screen of this play has just done, or why it did not. */
  told(words: string, wrong?: boolean): void;
  /** The key of each trip's simulated logger, which only the shipper's and the carrier's own browser need. */
  logger: {
    /** What this browser holds for each locked trip whose carrier it can sign as. */
    keys: { [position: number]: LoggerKey };
    /** The seed for a carrier on another device, and whose it is. Null where this browser has none to give. */
    hand(position: number): ToHand | null;
    /**
     * Keeps a seed that came with a link, if it makes the very key that is on the ledger. other: it is another
     * trip's, and nothing was kept. null: not known yet, because the trip is not locked or has to be read again.
     */
    keep(position: number, seed: string): "kept" | "unkept" | "other" | null;
  };
  /** One company's half of a pickup, for the other company to finish on its own device. */
  half: {
    /** Asks this company's key once and answers the part after "#", and when it ends (ms). */
    sign(position: number): Promise<Answer<{ hash: string; until: number }>>;
    /** What a link's hash is worth on this trip. Signs nothing. */
    read(position: number, hash: string): { from: Company; until: number } | "other" | "late" | null;
    finish(position: number, hash: string): Promise<Answer<null>>;
  };
};
type Own = {
  seats?: readonly { n: Seat["n"]; address: string }[];
  /** Trips whose proof is on its way. The next trip does not wait for them. */
  proving?: ReadonlySet<number>;
  /**
   * Trips left without a proof, and trips whose proof this browser cannot make. Nobody is asked for it here: until the
   * deadline nobody has to press anything.
   */
  unsaid?: ReadonlySet<number>;
  cheat?: { position: number; opened: boolean; lies: Run["refusals"] };
};

const ok = <T>(value: T) => ({ kind: "ok", value }) as const;
const failed = (why: Extract<Answer<never>, { kind: "failed" }>["why"]) =>
  ({ kind: "failed", why }) as const;
const closed = ["cold", "warm", "refunded"];
const NO_PROOF = "No valid proof came in time.";
const LATE_HALF = "The other company's half has run out. Ask it for a new link. Nothing was sent.";
const NOT_CARRIED = "Only the carrier's browser holds this trip's readings. Nothing was sent.";
const NOT_THIS_HALF = "This link does not fit this pickup. Nothing was sent.";
/** One company's half of a pickup, as the part of a link after "#". What follows "#" never reaches the server. */
const HALF_LINK = /^#?h1\.[\w-]{100,8000}$/;
const linkOf = (entry: string) =>
  `h1.${entry.replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "")}`;
function entryOf(link: string) {
  const text = link
    .replace(/^#?h1\./, "")
    .replaceAll("-", "+")
    .replaceAll("_", "/");
  return text.padEnd(Math.ceil(text.length / 4) * 4, "=");
}
const LIES: readonly Lie[] = ["changeAnswer", "swapReadings"];
/** Whether a box holds the whole signed record: all 16 readings, as the logger signed them. */
const hasRecord = (box: Box | undefined): box is Box => !!box && box.signed && box.slots.length === 16;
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
 * The next pickup waits for the delivery before it. It does not wait for a proof that is on its way, or that another
 * company's browser has to file: the box is at the stop, and the contract asks for no such order.
 * Money whose deadline has passed comes before everything else in the shipper's own browser, on whichever trip it is.
 * In any other one it waits until nothing else can be done there, and stays on its own trip's screen.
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
  const held = (company: Company | null) => own.seats?.some((s) => s.address === company?.address);
  /** A press that any one of these companies may send. The first that this browser holds does, and nobody is waited for. */
  const anyOf = (press: Press, position: number, usual: number, ...any: (Company | null)[]): Next => {
    const { press: p, position: at, seat } = by(press, position, usual, any.find(held) ?? null);
    return { press: p, position: at, seat };
  };
  /** The companies on a trip's waybill. The contract takes a late refund from anyone, and Steed only from these. */
  const onIt = (trip: Trip) => [shipment.shipper, trip.carrier, trip.giver, trip.receiver];
  /** A step of this trip came too late, and what its waybill still holds can go back. */
  const over = ({ status, terms, deliveredAt, position }: Trip) =>
    status === "open"
      ? now >= terms.pickupBy
      : status === "moving"
        ? now >= terms.deliverBy
        : status === "delivered" &&
          !own.proving?.has(position) &&
          now >= (deliveredAt ?? 0) + terms.proveSecs;
  const late = trips.find((trip) => over(trip) && (!own.seats || onIt(trip).some(held)));
  const refund = late ? anyOf("refund", late.position, 1, ...onIt(late)) : null;
  if (refund && (!own.seats || held(shipment.shipper))) return refund;
  const next = onward();
  // A pickup needs two companies. The one that is here can sign its half and send it to the other.
  const elsewhere = next?.away && !(next.press === "pickup" && next.away.length === 1);
  return refund && (!next || elsewhere) ? refund : next;

  /** The next step of the box itself, past the trips whose time is over. */
  function onward(): Next | null {
    // One press locks every trip that waits. None of them is locked past a trip that has to be planned again first.
    const unlocked = planFirst(trips)
      ? undefined
      : trips.find((trip) => trip.status === "planned" || trip.status === "waiting");
    // A plan whose pickup time has passed cannot be locked. The contract takes no such terms.
    const lock =
      unlocked && (isOffset(unlocked.terms.pickupBy) || now < unlocked.terms.pickupBy)
        ? by("lock", unlocked.position, 1, shipment.shipper)
        : null;
    if (lock && own.seats && !trips.every((t) => [t.carrier, t.giver, t.receiver].every(held)))
      lock.plan = true;
    // Where nobody can lock it now, the trips before it go on: another company's browser, or a carrier has not accepted.
    if (lock && !lock.away && !gaps(shipment, now).length) return lock;
    let proof: Next | null = null;
    for (const trip of trips) {
      const { position, status } = trip;
      // A box that was not picked up or signed for in time goes no further.
      if (over(trip) && status !== "delivered") break;
      if (status === "open") return by("pickup", position, position + 4, trip.giver, trip.carrier);
      if (status === "moving")
        return now < (trip.pickedAt ?? 0) + 15
          ? by("openBox", position, position + 1, trip.carrier)
          : by("deliver", position, position + 5, trip.receiver);
      if (status === "delivered") {
        if (own.proving?.has(position) || own.unsaid?.has(position) || over(trip)) continue;
        const cheat = own.cheat?.position === position ? own.cheat : null;
        // Only the carrier's browser has the logger's readings, so nobody else is asked for the proof.
        if (!cheat) {
          const next = by("prove", position, position + 1, trip.carrier);
          if (!next.away) return next;
          proof ??= next;
          continue;
        }
        const lied = (press: Press) => cheat.lies.some((lie) => lie.press === press);
        return anyOf(
          !lied("changeAnswer") ? "changeAnswer" : !lied("swapReadings") ? "swapReadings" : "prove",
          position,
          cheat.opened ? position + 1 : 1,
          ...(cheat.opened ? [] : [shipment.shipper]),
          trip.carrier,
        );
      }
      // The box goes no further than a trip that is not locked, or one that was refunded before the box arrived.
      if (status === "planned" || status === "waiting" || stranded(trip)) break;
    }
    return lock ?? proof;
  }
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
const noHalf: LivePlay["half"] = {
  sign: async () => failed("other"),
  read: () => null,
  finish: async () => failed("other"),
};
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
    unsaid: [],
    pagePlays: null,
    pagePlayed: [],
    stopped: false,
    closeBox: () => {},
    cheatOn: () => {},
    sayNothing: () => null,
    playItself: idle,
    refresh: idle,
    told: () => {},
    logger: { keys: {}, hand: () => null, keep: () => null },
    half: noHalf,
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
const faultLine = (error: unknown) => {
  if (error instanceof StopFault) return pressFault[error.kind].join(" ");
  if (error instanceof StoreFault) return `${error.message} Nothing was sent.`;
  return error instanceof ShipFault
    ? error.message || "Steed is not answering."
    : "Something broke on this page. Nothing was sent. Load it again.";
};

/** Plays one shipment in a world. solo plays the sample's first trip alone and calls no server. */
export function makePlay(world: PlayWorld, id: string, solo = false) {
  const { kept, logger, seatIn = seatInOrder } = world;
  const chain = noting(world.chain, world.waybillId);
  const heard = new Set<(play: LivePlay) => void>();
  const waybills = new Map<string, Waybill>();
  const lids = new Set<number>();
  const proving = new Set<number>();
  const pagePlayed = new Set<number>();
  /** Waybills left without a proof, also when the browser would not keep the note. */
  const unsaid = new Set<string>();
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
  let halfRead = false;
  let making = false;
  let offset = Number.NEGATIVE_INFINITY;
  let quiet = false;
  /** The half of a pickup that was signed here last, and what the slip says of it. */
  let half: { position: number; words: string } | null = null;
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
  /** The company that the server last answered. */
  let reader: Seat | undefined;
  /**
   * This browser's companies as they act in this order: a stop may have an address made for it. Looked up at each read
   * and each time the screens are told, because another tab may accept a place.
   */
  let seats: Seat[] = [];
  const seated = () => {
    seats = world.seats.map((seat) => seatIn(seat, id));
  };
  seated();

  const seatOf = (company: Company | null | undefined) =>
    seats.find((s) => s.signer.address === company?.address);
  /** The company of this browser that carries this waybill's box, as the ledger names it. Only its browser reads the box. */
  const carrierHere = (w: Waybill) => seats.find((s) => s.signer.address === w.terms.carrier);
  const shipperSeat = () => seatOf(base.shipper) ?? seats.find((s) => s.n === 1);
  const fresh = (): Run => ({ readings: [], salt: random(), refusals: [] });
  const liveTrips = () =>
    withLedger(base, [...waybills.values()], now, ledger)
      .filter((trip) => trip.live)
      .sort((a, b) => a.position - b.position);
  const ledgerMs = () => world.clock() + (Number.isFinite(offset) ? offset : 0);
  const secrets = () => kept.shipment(solo ? SOLO : id);
  /** The seed that this browser has for a trip's logger. w is the trip's waybill as the ledger has it. */
  const seedOf = ({ position, attempt }: Trip, { terms: { carrier, logger } }: Waybill) =>
    solo
      ? (() => {
          const box = secrets()?.box;
          return box ? loggerSeed(box, 1, 0) : undefined;
        })()
      : kept.seed(id, { position, attempt, carrier, logger });

  /** Whether this browser holds the key that is in a waybill's terms. */
  function keyOf(trip: Trip, w: Waybill): LoggerKey {
    const seed = seedOf(trip, w);
    // The browser that wrote the order can work out every key that its own locks name. Any other key is not its own.
    if (!seed) return !solo && secrets()?.order ? "other" : "none";
    return logger.key(seed) === w.terms.logger ? "here" : "other";
  }
  /** What a carrier is told about a key that is not here. */
  const keyWords = (trip: Trip, key: Exclude<LoggerKey, "here">) => {
    const shipper = base.shipper.name ?? "the shipper";
    // A private order has no link with the logger's key. The key stands in the carrier's own page.
    if (isRef(id))
      return key === "other"
        ? LOGGER.wrong(shipper)
        : LOGGER.none(xlm(BigInt(trip.terms.bonus)), shipper);
    return key === "other" ? wrongLogger(shipper) : noLogger(trip.terms.bonus, shipper);
  };
  /** The last seed that did not fit, and whether the server and the ledger were read since it was first tried. */
  let misfit: { seed: string; read: boolean } | undefined;
  function keepLogger(position: number, seed: string): ReturnType<LivePlay["logger"]["keep"]> {
    const t = ready && !solo ? liveTrips().find((x) => x.position === position) : undefined;
    const w = t?.waybillId ? waybills.get(t.waybillId) : undefined;
    if (!t || !w) return null;
    if (logger.key(seed) !== w.terms.logger) {
      // The shipper may have locked the trip again since this page last read it, so only a newer read can say no.
      const read = misfit?.seed === seed ? misfit.read : null;
      if (read) misfit = undefined;
      else if (read === null) {
        misfit = { seed, read: false };
        void sync(true);
      }
      return read ? "other" : null;
    }
    if (keyOf(t, w) !== "here")
      try {
        kept.saveSeed(id, position, seed);
      } catch {
        return "unkept";
      }
    emit();
    return "kept";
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
  /**
   * What only this browser can know of a trip's waybill: its nonce from the shipment's key, and the loggers it may name.
   * w is that waybill as the ledger has it. agreed() compares its carrier with the trip's by itself.
   */
  function ownOf(t: Trip, w: Waybill) {
    const held = secrets();
    // A carrier's own seed is compared by itself (keyOf), because a wrong one says nothing against the waybill.
    const seed = held && seedOf(t, w);
    // Only the shipper is shown the end stops. Where the shipper has signed out, the id counts that was fixed here at
    // the lock, and only for a waybill whose lock was signed here. The server's word for this company decides nothing.
    const terms = desk.signed.all().find((note) => note.id === t.waybillId)?.terms;
    const left = terms && !seats.some((seat) => seat.signer.address === terms.sponsor);
    // The order is this browser's own copy where it kept one. A server that leaves the order out changes nothing.
    const claimed = left
      ? held?.sealed
      : held && !solo
        ? wholeId({ ...base, orderFile: held.order || base.orderFile }, held.key, base.shipper.address)
        : null;
    // The shipper and the end stops in it are the server's word, so it has to be the id that was sealed here.
    const whole = held && ownId(held, claimed, !!terms);
    return {
      // A browser that holds the key and cannot work the nonce out agrees to no waybill.
      nonce: !held
        ? undefined
        : solo
          ? oneNonce(held.key)
          : whole
            ? tripNonce(held.key, whole, t.position, t.attempt)
            : "",
      loggers:
        held?.order && !solo
          ? loggersOf(held.box, t, w.terms.carrier)
          : seed
            ? [logger.key(seed)]
            : undefined,
    };
  }
  /** What the lock keeps in this browser: the notes of what it signed, and the sealed shipment id. */
  const desk = { chain, signed: notesOf(kept), sealed: sealedOf(kept) };
  /** What a lock's answer is called on the trip screen. An answer of Stellar's is shown as it is. */
  function lockStep(answer: Lock["answer"]): Step {
    const off = (said: string): Step => ({ answer: failed("other"), said });
    if (answer.kind === "partial") return off(NOT_ALL_READ);
    if (answer.kind === "pending") return off(NOT_THE_RECORD);
    if (answer.kind === "unkept") return off(NOT_KEPT);
    if (answer.kind === "unready") return off(answer.words.join(" "));
    if (answer.kind === "late") return off(LATE_PLAN);
    // This screen asks for no approval of its own, so nobody closes one.
    if (answer.kind === "elsewhere" || answer.kind === "closed") return { answer: failed("other") };
    if (answer.kind !== "unmatched") return { answer };
    const words = {
      ledger: NOT_THE_LEDGER,
      note: NOT_THE_RECORD,
      sealed: NOT_THE_SEALED,
      giver: NO_SUCH_GIVER,
      holder: NOT_THE_HOLDER,
    };
    return off(words[answer.with as keyof typeof words] ?? NOT_THE_PLAN);
  }
  /**
   * The single trip's waybill. This browser's own note says which it is. Without a note the shipper's waybills are
   * searched until one search is whole, and until then the page does not know whether the trip is locked. The search
   * is heavy on a node, so only a read that also asks the server makes it: the first, every fifth, and a lock's.
   */
  async function findOwn(search: boolean): Promise<Answer<unknown>> {
    const key = secrets()?.key;
    // Another tab may have written the note, or taken a spent one back, since the last read.
    const nonce = key ? oneNonce(key) : "";
    const notes = desk.signed.all().filter((note) => note.terms?.nonce === nonce);
    own = (notes.find((note) => waybills.has(note.id)) ?? notes[0])?.id ?? searchedOut;
    if (!key || own || searched) {
      halfRead = false;
      return ok(null);
    }
    if (!search) return { kind: "silent", why: "busy" };
    halfRead = false;
    const opened = await chain.opened(base.shipper.address);
    if (opened.kind !== "ok") return opened;
    if (!opened.value.complete) {
      halfRead = true;
      return { kind: "silent", why: "busy" };
    }
    const read = opened.value.ids.length ? await chain.read(opened.value.ids) : ok([]);
    if (read.kind !== "ok") return read;
    own = searchedOut = read.value.find((w) => w?.terms.nonce === nonce)?.id ?? null;
    searched = true;
    return ok(null);
  }

  /**
   * The simulated logger, on the ledger's clock while the box is out. One reading a second at the start of a trip and
   * while the box warms or cools. Later on it reads more seldom, and never less than 20 times in a slot of the record.
   */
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
    const wait = (second: number) => {
      const still = open ? centi >= 2200 : centi <= 500;
      return still ? Math.max(1, Math.floor((second - w.picked_at) / 300)) : 1;
    };
    const from = last ? Math.floor(last.at / 1000) : 0;
    let second = last ? from + wait(from) : w.picked_at;
    for (; second * 1000 <= end; second += wait(second)) {
      const at = second * 1000;
      const rest = 460 + (calm[(second - w.picked_at) % calm.length] ?? 0);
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
      // The logger travels with the carrier. Another company's browser would only make readings up.
      if (!w || !carrierHere(w)) continue;
      const run = kept.run(w.id);
      // A browser that read nothing while the box was out, and that did not turn the logger on, makes up no record.
      if (w.state === "Moving" || (w.state === "Delivered" && (run?.on || run?.readings.length)))
        sample(trip, w, ledgerMs(), opening === trip.position);
    }
  }
  function boxOf(trip: Trip): Box | undefined {
    const w = trip.waybillId ? waybills.get(trip.waybillId) : undefined;
    const run = w && carrierHere(w) ? kept.run(w.id) : undefined;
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

  /** Shows a server's answer. One with an amount that cannot be read throws, and the answer before it stays. */
  function take(answer: Shipment) {
    moneyOf(answer.trips);
    base = answer;
  }
  /**
   * The shipment as the server has it. A demo's company and a person's own one each have shipments that the other
   * cannot see, so every company of this browser may ask. The shipper's seat asks in the end when it is here, because
   * only the shipper is shown the whole of it.
   */
  async function fromServer(): Promise<Shipment> {
    const acting = world.seats.find((s) => s.n === stored().acting);
    let fault: unknown = new ShipFault(401, "NO_SESSION", signInTo());
    const shipper = shipperSeat();
    for (const seat of new Set([reader, shipper?.usual ?? shipper, acting, ...world.seats])) {
      if (!seat || !world.seats.includes(seat)) continue;
      try {
        const answer = await world.api(seat).get(id);
        reader = world.seats.find((s) => s.signer.address === answer.shipper.address) ?? seat;
        return reader === seat ? answer : await world.api(reader).get(id);
      } catch (error) {
        fault = error;
        if (!(error instanceof ShipFault && error.status === 404)) break;
      }
    }
    throw fault;
  }
  /** One read of the ledger, and of the server when asked. Nothing is sent. */
  async function look(server: boolean): Promise<Answer<unknown>> {
    const tried = misfit;
    let answered = false;
    seated();
    if (solo) {
      const found = await findOwn(server);
      if (found.kind !== "ok") return found;
      base = oneTrip(world.seats);
      base = { ...base, trips: base.trips.map((trip) => ({ ...trip, waybillId: own })) };
    } else if (server || !loaded) {
      try {
        take(await fromServer());
        loaded = answered = true;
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
    if (tried && answered) tried.read = true;
    return ok(null);
  }
  function emit() {
    seated();
    const trips = withLedger(base, [...waybills.values()], now, ledger);
    for (const trip of trips) if (closed.includes(trip.status)) proving.delete(trip.position);
    const shipment: Shipment = {
      ...base,
      trips,
      ledger: { stale: quiet, reason: quiet ? "down" : null, ledger, at: now || null },
    };
    const boxes: LivePlay["boxes"] = {};
    const lies: LivePlay["lies"] = {};
    const recording: LivePlay["recording"] = {};
    const keys: LivePlay["logger"]["keys"] = {};
    const silent = new Set<number>();
    /** Delivered trips of a carrier in this browser that has no whole record of them, so no proof can come from here. */
    const lost = new Set<number>();
    let chosen: number | null = null;
    for (const trip of trips.filter((t) => t.live)) {
      const box = boxOf(trip);
      if (box) boxes[trip.position] = box;
      const w = trip.waybillId ? waybills.get(trip.waybillId) : undefined;
      if (w && seatOf(trip.carrier)) keys[trip.position] = keyOf(trip, w);
      const run = trip.waybillId ? kept.run(trip.waybillId) : undefined;
      if (run?.refusals.length) lies[trip.position] = run.refusals;
      if (run?.byPage) pagePlayed.add(trip.position);
      if (run?.cheat) chosen = trip.position;
      if (trip.status === "delivered" && trip.waybillId && (run?.unsaid || unsaid.has(trip.waybillId)))
        silent.add(trip.position);
      if (trip.status === "delivered" && w && seatOf(trip.carrier) && !hasRecord(box))
        lost.add(trip.position);
      const going = LIES.filter((lie) => sending.has(`${trip.waybillId}/${lie}`));
      if (going.length) recording[trip.position] = going;
    }
    // Only the demo asks its visitor to lie. A real carrier is asked for its proof.
    const shipper = seatOf(base.shipper);
    const cheat =
      shipper && isDemo(shipper) ? (cheating ?? chosen ?? (pagePlayed.has(1) ? 2 : 1)) : null;
    // A lie needs the record. A browser that does not hold all 16 readings is offered none.
    const record = cheat === null ? undefined : boxes[cheat];
    const next =
      stopped || pagePlays !== null || !ready
        ? null
        : nextPress(base, [...waybills.values()], now, {
            seats: seats.map((s) => ({ n: s.n, address: s.signer.address })),
            proving,
            unsaid: new Set([...silent, ...lost]),
            cheat:
              cheat !== null && hasRecord(record)
                ? { position: cheat, opened: record.opened, lies: lies[cheat] ?? [] }
                : undefined,
          });
    // The company whose turn it is, if its key is here. If not, a company of this browser that the trip names, and
    // never a seat that only has the usual number.
    const at = trips.find((t) => t.live && t.position === next?.position);
    // A company of a trip that this browser holds, where the shipper is somebody else's.
    const named = loaded
      ? trips
          .flatMap((t) => [t.carrier, t.giver, t.receiver])
          .map(seatOf)
          .find(Boolean)
      : undefined;
    const me =
      (next && !next.away ? seats.find((s) => s.n === next.seat) : undefined) ??
      (next?.away ? [at?.carrier, at?.giver, at?.receiver].map(seatOf).find(Boolean) : undefined) ??
      seatOf(base.shipper) ??
      named ??
      (next?.away ? seats[0] : shipperSeat()) ??
      seats[0] ??
      sampleSeat(1);
    // Once the other company has finished the pickup, "nothing was sent" is not true any more.
    if (half && trips.find((t) => t.live && t.position === half?.position)?.status !== "open") {
      if (done === half.words) done = null;
      half = null;
    }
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
      unsaid: [...silent],
      pagePlays,
      pagePlayed: [...pagePlayed],
      stopped,
      closeBox,
      cheatOn,
      sayNothing,
      playItself,
      refresh,
      told,
      logger: {
        keys,
        hand: (position) => {
          const t = trips.find((x) => x.live && x.position === position);
          if (!t?.waybillId || solo || isRef(id)) return null;
          const { waybillId } = t;
          return seedToHand(t, waybills.get(waybillId), secrets(), seats, desk.signed.called(waybillId));
        },
        keep: keepLogger,
      },
      half: { sign: signHalf, read: readLink, finish: finishHalf },
    };
    for (const hear of heard) hear(play);
  }
  /** Reads, lets the logger catch up and tells the screens. One at a time, so an older read never lands on a newer one. */
  function sync(server = false): Promise<Answer<unknown>> {
    // A read that broke does not stop the ones after it.
    const mine = turn
      .catch(() => {})
      .then(async () => {
        const answer = await look(server).catch(
          (): Answer<unknown> => ({ kind: "silent", why: "down" }),
        );
        quiet = answer.kind !== "ok";
        if (!quiet) sampleAll();
        if (!quiet && server) await findLost();
        emit();
        resume();
        return answer;
      });
    turn = mine;
    return mine;
  }
  const refresh = async () => void (await sync(true));
  let resumed = false;
  /** A trip the page was playing when the tab went away is played to its end, from the first read that has the plan. */
  function resume() {
    if (resumed || !ready || busy) return;
    resumed = true;
    const asked = liveTrips().find(
      (t) => t.waybillId && kept.run(t.waybillId)?.byPage && !closed.includes(t.status),
    );
    if (asked) void playItself(asked.position);
  }
  function told(words: string, failed = false) {
    done = words;
    wrong = failed;
    emit();
  }
  const trip = (position: number) => play.shipment.trips.find((t) => t.live && t.position === position);

  /** The slip after a lock: what did lock, from the lock's own answer, and why the rest did not. */
  type Told = (lock: Lock) => Step;
  /** Locks the single trip, unless the ledger or this browser's own note already has its lock. */
  async function lockOne(payer: Signer, tell: Told): Promise<Step> {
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
    const found = await known(desk, base.shipper.address);
    if ("answer" in found) return lockStep(found.answer);
    const next = nextTry(0, (attempt) => (attempt ? "" : nonce), found.seen);
    if (next.kind === "stop")
      return lockStep({ kind: "unmatched", with: next.noted ? "note" : "ledger" });
    if (next.kind === "locked") {
      own = searchedOut = next.waybill.id;
      await sync();
      return tell({ answer: ok(null), locked: [], already: [1] });
    }
    const [pickupBy, deliverBy] = LADDER[0];
    // Terms that were sent and not seen to land are sent again as they were, so they cannot lock twice.
    const terms: WaybillTerms =
      next.kind === "again"
        ? next.signed.terms
        : {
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
    const sent = await send(desk, payer, terms, found.notes);
    await sync();
    if (sent === "locked") return tell({ answer: ok(null), locked: [1], already: [] });
    return sent === "already" ? tell({ answer: ok(null), locked: [], already: [1] }) : lockStep(sent);
  }
  /**
   * Locks every trip that waits, by the one way to a lock that the shipper's plan takes too. saw is the plan on the
   * screen when the shipper pressed. The trip screen adds only what it says: a plan whose times have passed is not
   * sent at all.
   */
  async function lock(saw: Shipment): Promise<Step> {
    const no = (why: "signature" | "other" = "other"): Step => ({ answer: failed(why) });
    // The shipper is the one the screen showed, whoever the server names now.
    const shipper = seatOf(saw.shipper) ?? shipperSeat();
    if (!shipper) return no("signature");
    // Loaded before anything is sent. office.ts loads this file, so it cannot be a plain import.
    const { lockedWords } = await import("./office");
    const tell: Told = (lock) => {
      const step = lockStep(lock.answer);
      const live = saw.trips.filter((t) => t.live);
      if (lock.locked.length || lock.already.length)
        return { ...step, said: lockedWords(lock, live.filter(waits), shipper.name, !quiet) };
      if (step.answer.kind !== "ok") return step;
      // Every trip on the screen was locked before this press, if the ledger that this page read holds a waybill of
      // each one's own. The server only names a waybill, so its terms have to be this trip's and this key's.
      const rows = base.trips.filter((t) => t.live);
      const own = (t: Trip) => {
        const row = rows.find((x) => x.position === t.position && x.attempt === t.attempt);
        const w = row?.waybillId ? waybills.get(row.waybillId) : undefined;
        if (!row || !w || agreed(row, base.shipper.address, w, world.waybillId, ownOf(row, w)))
          return null;
        // The companies and the money that the screen showed at the press, too.
        return agreed({ ...t, waybillId: w.id }, saw.shipper.address, w, world.waybillId) ? null : w.id;
      };
      const ids = new Set(live.map(own));
      if (ids.has(null) || ids.size !== live.length || rows.length !== live.length) return step;
      const already = live.map((t) => t.position);
      return { ...step, said: lockedWords({ ...lock, already }, live, shipper.name) };
    };
    if (solo)
      return own && waybills.has(own)
        ? tell({ answer: ok(null), locked: [], already: [1] })
        : lockOne(shipper.signer, tell);
    if (!loaded || fault) return { ...no(), said: fault ?? undefined };
    if (saw.shipper.address !== shipper.signer.address) return no("signature");
    const held = secrets();
    // Only the browser that wrote the order locks it, from this screen as from the plan.
    if (!held?.order) return { answer: failed("other"), said: NO_ORDER_HERE };
    if (!base.shipmentId) return no();
    // This screen shows names, and a server chooses them. It locks only while every company on every live trip is one
    // whose key this browser holds, whatever the server calls the trip's status. For any other the plan shows the
    // address.
    const live = saw.trips.filter((t) => t.live);
    if (live.some((t) => ![t.carrier, t.giver, t.receiver].every(seatOf)))
      return { answer: failed("other"), said: NO_SEAT_HERE };
    // A lock whose pickup time has passed is not sent. The contract would only answer Terms. The page's own read of
    // the ledger says which trips still wait, so a trip that is locked is not late while the server is behind.
    const late = (t: Trip) => waits(t) && !isOffset(t.terms.pickupBy) && now >= t.terms.pickupBy;
    if (live.some(late)) return { answer: failed("other"), said: LATE_PLAN };
    // The screen follows the lock: each answer of the server is the plan it shows, and each send is read back.
    const api = world.api(shipper);
    const shows =
      <A extends unknown[]>(ask: (...given: A) => Promise<Shipment>) =>
      async (...given: A) => {
        const answer = await ask(...given);
        try {
          take(answer);
        } catch {
          // It is not shown, and no lock goes on from an answer that this page cannot read.
          throw new ShipFault(502, "BAD_ANSWER", NOT_THE_PLAN);
        }
        return answer;
      };
    const sends: Chain["send"] = async (act, by) => {
      await sync();
      const sent = await chain.send(act, by);
      await sync();
      return sent;
    };
    const locked = await lockBy(
      {
        ...desk,
        me: shipper,
        chain: { ...chain, send: sends },
        ready: (trips, shipment) =>
          readyToLock(trips, shipment, { signer: shipper.signer, chain }, world.looks),
        api: {
          get: shows((...given) => api.get(...given)),
          seal: shows((...given) => api.seal(...given)),
          link: shows((...given) => api.link(...given)),
          saveTrip: shows((...given) => api.saveTrip(...given)),
        },
        held: () => held,
      },
      id,
      saw,
    );
    await sync();
    return tell(locked);
  }

  function traceOf(t: Trip, w: Waybill): Trace | null {
    const [run, seed] = [kept.run(w.id), seedOf(t, w)];
    if (!run?.readings.length || !seed || !w.delivered_at || keyOf(t, w) !== "here") return null;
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

  /** Why a pickup has to wait: the box is still on the trip before it. */
  function boxElsewhere(position: number): string | null {
    const before = liveTrips().find((x) => x.position === position - 1);
    return before && before.deliveredAt === null ? `The box is still on trip ${before.position}.` : null;
  }
  /** What a link's half is worth on this trip, by the page's last read of the ledger. Signs and sends nothing. */
  function readLink(position: number, link: string): ReturnType<LivePlay["half"]["read"]> {
    const t = liveTrips().find((x) => x.position === position);
    if (!ready || !HALF_LINK.test(link) || t?.status !== "open" || !t.waybillId || ledger === null)
      return null;
    const half = world.half.read(entryOf(link));
    const from = [t.carrier, t.giver].find((company) => company?.address === half?.address);
    // The company that signed on another device is never one whose key is here.
    if (half?.id !== t.waybillId || !from || seatOf(from)) return "other";
    return half.until > ledger ? { from, until: endOf(half.until) } : "late";
  }
  /** When a ledger closes (ms), counted from the last one this page read. */
  const endOf = (at: number) => (now + (at - (ledger ?? at)) * 5) * 1000;
  /**
   * Whether the screen at the press showed this very waybill: its companies and its money. A press reads the server
   * first, and what that answer changed is not what the person said yes to.
   */
  const shownAt = (saw: Shipment, position: number, w: Waybill) => {
    const shown = saw.trips.find((x) => x.live && x.position === position);
    return !!shown && agreed(shown, saw.shipper.address, w, world.waybillId) === null;
  };
  /**
   * Why the carrier in this browser does not take the box yet: an address made for this order does not check, or has
   * no test money. planned is the trip that agrees with its waybill on the ledger.
   */
  async function notReady(planned: Trip): Promise<string | null> {
    const found = await readyToPickUp(planned, base, world.looks);
    return found.kind === "ok" ? null : found.words.join(" ");
  }
  /** What signs one call. Asked after every check, because a passkey is asked here for an address made for this order. */
  async function keysFor(step: Act, signers: readonly Signer[]): Promise<Signer[]> {
    const keys: Signer[] = [];
    // One prompt after another. A device shows only one.
    for (const signer of signers) {
      asking.about(step);
      keys.push(await forPress(signer));
    }
    return keys;
  }
  /** Asks one company's key for its half of a pickup. Nothing is sent. */
  async function signHalf(position: number): Promise<Answer<{ hash: string; until: number }>> {
    if (busy || pagePlays !== null || stopped) return failed("other");
    const saw = play.shipment;
    busy = "pickup";
    emit();
    const says = <A extends Answer<unknown>>(answer: A, words: string) => {
      done = words;
      wrong = answer.kind !== "ok";
      return answer;
    };
    try {
      const read = await sync();
      if (read.kind !== "ok") return says(read, answerWords(read));
      const t = liveTrips().find((x) => x.position === position);
      const planned = base.trips.find((x) => x.live && x.position === position);
      const w = t?.waybillId ? waybills.get(t.waybillId) : undefined;
      const two = [seatOf(t?.carrier), seatOf(t?.giver)].filter((s) => s !== undefined);
      const me = two.find((s) => s.n === stored().acting) ?? two[0];
      if (!t || !planned || !w || !me || w.state !== "Open")
        return says(failed("other"), answerWords(failed("other")));
      const as = me.signer.address === w.terms.carrier ? "carrier" : "giver";
      const signs = { [as]: me.signer.address };
      if (agreed(planned, base.shipper.address, w, world.waybillId, { ...ownOf(planned, w), signs }))
        return says(failed("other"), NOT_THE_LEDGER);
      if (!shownAt(saw, position, w) || !sameNames(saw, base, position))
        return says(failed("other"), NOT_THE_PLAN);
      if (as === "carrier" && keyOf(planned, w) === "other")
        return says(failed("other"), `${keyWords(planned, "other")} Nothing was signed.`);
      const elsewhere = boxElsewhere(position);
      if (elsewhere) return says(failed("other"), elsewhere);
      const wait = as === "carrier" ? await notReady(planned) : null;
      if (wait) return says(failed("other"), wait);
      const step: Act = { kind: "pickup", id: w.id };
      const [signer = me.signer] = await keysFor(step, [me.signer]);
      const signed = await chain.half(step, signer);
      if (signed.kind !== "ok") return says(signed, answerWords(signed));
      // The other company may send it while this page is closed.
      if (as === "carrier") note(position, { on: true });
      const { entry, until } = signed.value;
      const words = `Done as ${me.name}: half of the pickup is signed. Nothing was sent.`;
      half = { position, words };
      return says(ok({ hash: linkOf(entry), until: endOf(until) }), words);
    } catch (error) {
      return says(failed("other"), faultLine(error));
    } finally {
      busy = null;
      emit();
    }
  }
  const finishHalf = (position: number, link: string): Promise<Answer<null>> =>
    pagePlays === null && !stopped ? run("pickup", position, link) : Promise.resolve(failed("other"));

  /** said: what the slip says, whatever the answer. after: what a refused lie still has to do once the slip is back. */
  type Step = { answer: Answer<unknown>; said?: string; after?: () => Promise<void> };
  /** One press, after a fresh read. release lets the slip move on while a send that needs no one is still on its way. */
  async function act(
    p: Press,
    position: number,
    release: (said?: string) => void,
    saw: Shipment,
    link?: string,
  ): Promise<Step> {
    const read = await sync(p === "lock");
    // Half an answer about the shipper's waybills is not silence, and it is no ground for a lock either.
    if (read.kind !== "ok")
      return halfRead ? { answer: failed("other"), said: NOT_ALL_READ } : { answer: read };
    const as = (who: (string | null | undefined)[], what: string) => `Done as ${and(who)}: ${what}`;
    if (p === "lock") {
      return lock(saw).catch((error): Step => {
        fault = faultLine(error);
        return { answer: failed("other"), said: fault };
      });
    }
    const t = liveTrips().find((x) => x.position === position);
    const w = t?.waybillId ? waybills.get(t.waybillId) : undefined;
    if (!t || !w) return { answer: failed("other") };
    const wid = w.id;
    const carrier = seatOf(t.carrier);
    const half = link === undefined ? null : readLink(position, link);
    if (link !== undefined && (half === null || typeof half === "string"))
      return { answer: failed("signature"), said: half === "late" ? LATE_HALF : NOT_THIS_HALF };
    const held = link === undefined ? null : world.half.held(entryOf(link));
    /** The key that signs for a company: one of this browser's, or the half that came with the link. */
    const signerOf = (company: Company | null) =>
      seatOf(company)?.signer ?? (held && held.address === company?.address ? held : undefined);
    const [gives, takes] = [signerOf(t.giver), signerOf(t.carrier)];
    // The server only says which waybill is this trip's. Before any key signs, the ledger's own terms must be this
    // trip: the same companies and money, the nonce of this browser's key, and the key that signs in its own role.
    const planned = base.trips.find((x) => x.live && x.position === position);
    const signs =
      p === "pickup"
        ? { carrier: takes?.address, giver: gives?.address }
        : p === "deliver"
          ? { receiver: seatOf(t.receiver)?.signer.address }
          : {};
    if (
      !planned ||
      agreed(planned, base.shipper.address, w, world.waybillId, { ...ownOf(planned, w), signs })
    )
      return { answer: failed("other"), said: NOT_THE_LEDGER };
    if (!shownAt(saw, position, w) || (p === "pickup" && !sameNames(saw, base, position)))
      return { answer: failed("other"), said: NOT_THE_PLAN };
    const name = short(seats, t.carrier);
    const fee = (...parts: bigint[]) => xlm(parts.reduce((a, b) => a + b, 0n));
    const { pickup_fee: pickup, delivery_fee: delivery, bonus } = w.terms;
    /** What this trip's carrier was paid for its other tries, added up as its money line adds it. */
    const others = () =>
      moneyOf(
        withLedger(base, [...waybills.values()], now, ledger).filter(
          (x) => x.waybillId !== wid && x.carrier?.address === w.terms.carrier,
        ),
      ).carriers;
    /**
     * A step the ledger already has is done, whoever sent it. A lost answer is looked up before anything is said.
     * Answers whether this press sent it, or may have.
     */
    const sendOnce = async (
      step: Act,
      by: { payer: Signer; signers: Signer[] },
      from: Waybill["state"],
      landed: (seen: Waybill) => boolean,
    ): Promise<Answer<boolean>> => {
      if (landed(w)) return ok(false);
      if (w.state !== from) return failed("other");
      const [payer = by.payer, ...signers] = await keysFor(step, [by.payer, ...by.signers]);
      const sent = await chain.send(step, { payer, signers });
      await sync();
      const after = waybills.get(wid);
      if (sent.kind === "ok") return ok(true);
      return after && landed(after) ? ok(sent.kind === "silent" && !!sent.hash) : sent;
    };

    if (p === "openBox") {
      if (w.state !== "Moving" || !carrierHere(w)) return { answer: failed("other") };
      sampleAll();
      lids.add(position);
      sampleAll(position);
      return { answer: ok(null), said: as([t.carrier?.name], "box opened. The seal is broken.") };
    }
    if (p === "pickup") {
      const elsewhere = w.state === "Open" ? boxElsewhere(position) : null;
      if (elsewhere) return { answer: failed("other"), said: elsewhere };
      if (!takes || !gives) return { answer: failed("signature") };
      if (w.state === "Open" && carrier && keyOf(planned, w) === "other")
        return {
          answer: failed("other"),
          said: `${keyWords(planned, "other")} Nothing was signed and nothing was sent.`,
        };
      const wait = w.state === "Open" && carrier ? await notReady(planned) : null;
      if (wait) return { answer: failed("other"), said: wait };
      // The carrier pays the fee, but for a carrier who signed on another device.
      const [payer, other] = takes === held ? [gives, takes] : [takes, gives];
      // Noted before the send, because the page may be closed before Stellar answers. Taken back if nothing was signed.
      const starts = w.state === "Open" && !!carrier && !kept.run(wid)?.on;
      if (starts) note(position, { on: true });
      const answer = await sendOnce(
        { kind: "pickup", id: wid },
        { payer, signers: [other] },
        "Open",
        (x) => x.picked_at > 0,
      ).catch((error) => {
        // The address did not open, so nothing was signed and nothing was sent.
        if (starts && error instanceof StopFault) note(position, { on: false });
        throw error;
      });
      if (starts && answer.kind !== "ok" && answer.kind !== "silent") note(position, { on: false });
      // The proof files are asked for now, so they are here before the box is.
      if (answer.kind === "ok") logger.warm?.();
      return {
        answer,
        said:
          answer.kind === "ok"
            ? as(
                [t.giver?.name, t.carrier?.name],
                `pickup signed. ${name} has ${fee(others(), pickup)}.`,
              )
            : undefined,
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
        said:
          answer.kind === "ok"
            ? as([t.receiver?.name], `box signed for. ${name} has ${fee(others(), pickup, delivery)}.`)
            : undefined,
      };
    }
    if (p === "refund" || p === "withdraw") {
      // After its time any company of the waybill may send the money back, so one that this browser holds pays for the
      // call. No other company of this browser does: the ledger would show it beside this trip.
      const payer = [base.shipper, t.carrier, t.giver, t.receiver].map(seatOf).find(Boolean);
      if (!payer) return { answer: failed("signature") };
      if (w.state === "Cold" || w.state === "Warm") return { answer: failed("other") };
      // Loaded before anything is sent. office.ts loads this file, so it cannot be a plain import.
      const { returnedWords } = await import("./office");
      const back =
        w.state === "Open" ? pickup + delivery + bonus : w.state === "Moving" ? delivery + bonus : bonus;
      const answer = await sendOnce(
        { kind: "refund", id: wid },
        { payer: payer.signer, signers: [] },
        w.state,
        (x) => x.state === "Refunded",
      );
      if (answer.kind !== "ok") return { answer };
      // Money that somebody else sent back is not this press's, and what this press read is not what came back.
      return {
        answer,
        said: answer.value
          ? as([payer.name], `${fee(back)} XLM went back to the shipper.`)
          : returnedWords({ answer: { kind: "over", state: "Refunded" }, money: 0n }, t, payer.name),
      };
    }

    // The proof and the two lies. All three need the logger's record, which only the carrier's browser holds.
    if (w.state !== "Delivered")
      return {
        answer: p === "prove" && (w.state === "Cold" || w.state === "Warm") ? ok(null) : failed("other"),
      };
    if (!carrierHere(w)) return { answer: failed("other"), said: NOT_CARRIED };
    // Past the proof window the contract takes no proof at all. Nothing is asked and nothing is sent, and its
    // answer Late is never shown as if the visitor had done something wrong.
    const over: Step = { answer: failed("other"), said: NO_PROOF };
    if (now >= w.delivered_at + w.terms.prove_secs)
      return { answer: failed("other"), said: `${NO_PROOF} Nothing was sent.` };
    const late = (answer: Answer<unknown>) => answer.kind === "refused" && answer.code === 305;
    const filed = hasRecord(boxOf(t)) ? filingOf(t, w) : null;
    if (!filed) {
      const key = hasRecord(boxOf(t)) ? keyOf(t, w) : "here";
      return {
        answer: failed("other"),
        said:
          key === "here"
            ? "This browser does not hold this trip's readings. Nothing was sent."
            : `${keyWords(t, key)} Nothing was sent.`,
      };
    }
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
    // The two lies are the demo's, whose shipper is in this browser. A real proof is the carrier's to send.
    const lies = play.cheat === position || p !== "prove";
    const liar = (lies && !opened ? seatOf(base.shipper) : undefined) ?? carrier;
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
      const sent = await proof.catch((error) => {
        proving.delete(position);
        throw error;
      });
      await sync();
      const state = waybills.get(wid)?.state;
      const settled = state === "Cold" || state === "Warm";
      // Until a read shows the trip as over, a proof that the ledger took is still on its way. Else the screen would
      // ask for it once more, and leave the trip that goes on.
      if (settled || sent.kind !== "ok") proving.delete(position);
      if (!settled && late(sent)) return over;
      if (!settled && sent.kind !== "ok") return { answer: sent };
      return {
        answer: ok(null),
        said: as(
          [liar.name],
          (settled ? state === "Cold" : filing.cold)
            ? `proof filed. ${name} has ${others() ? "" : "all "}${fee(others(), pickup, delivery, bonus)}.`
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

  /** link: the part after "#" of a link with the other company's half of this pickup. */
  async function run(p: Press, position: number, link?: string): Promise<Answer<null>> {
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
        act(p, position, release, saw, link),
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
      done = said || answerWords(answer, due, now);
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
  function note(position: number, choice: Pick<Run, "byPage" | "cheat" | "unsaid" | "on">) {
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
  function sayNothing(position: number): Next | null {
    const t = trip(position);
    if (busy || stopped || pagePlays !== null || t?.status !== "delivered" || !t.waybillId)
      return play.next;
    unsaid.add(t.waybillId);
    note(position, { unsaid: true });
    const due = (t.deliveredAt ?? 0) + t.terms.proveSecs;
    told(
      `Nothing was signed or sent. Trip ${position} has no proof. Its ${xlm(BigInt(t.terms.bonus))} XLM can go back to the shipper after ${clock(due, now)} UTC.`,
    );
    return play.next;
  }
  /** Whether a person has to say yes to a step of this trip: a company in a wallet or with a passkey is on it. */
  const needsAPerson = (position: number) => {
    const [own, t] = [stored().wallet?.address, trip(position)];
    const signs = (company: Company | null | undefined) => {
      const seat = seatOf(company);
      return (seat?.usual ?? seat)?.signer.address ?? company?.address;
    };
    return !!own && [t?.carrier, t?.giver, t?.receiver].some((company) => signs(company) === own);
  };
  async function playItself(position: number) {
    if (pagePlays !== null || busy || needsAPerson(position)) return;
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
    ready: sync(true).then(() => {}),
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
  seed(id, place) {
    const { shipments, loggers } = stored();
    const held = shipments[id];
    return held?.order
      ? seedFor(held.box, place, place.carrier, place.logger)
      : loggers[`${id}/${place.position}`];
  },
  saveSeed: (id, position, seed) =>
    void change((store) => {
      store.loggers[`${id}/${position}`] = seed;
    }),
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
    { heldHalf, keySigner, readHalf, waybillChain, waybillId },
    { shipApi },
    { signingSeats },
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
    half: { read: readHalf, held: heldHalf },
    // Companies can be made after the play starts, and one can sign in or out, so they are read again whenever the
    // store's list changes. Seat 9 is one session: the company that is signed in to it holds it.
    get seats() {
      const { companies, wallet } = stored();
      const of = JSON.stringify([companies, wallet, signInTurn.now()]);
      if (made?.of !== of) made = { of, seats: signingSeats(keySigner) };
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
  const turn = useTurn();
  const [play, setPlay] = useOfTurn<LivePlay>(turn);
  const [none] = useState(() => still(solo));
  useEffect(() => {
    let stop = () => {};
    let gone = false;
    const name = `${turn} ${solo ? SOLO : `shipment ${id}`}`;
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
    engine
      .then((found) => {
        if (!gone) stop = found.watch(setPlay);
      })
      .catch(() => {});
    return () => {
      gone = true;
      stop();
    };
  }, [id, solo, turn, setPlay]);
  return play ?? none;
}
