"use client";

// How the shipper's screens reach the server and the ledger: one company in the seat, its shipments, and its presses.
import { TESTNET } from "@steed/accounts/protocol";
import { tripNonce } from "@steed/sdk/shipment";
import type { Ledger, Shipment, Trip } from "@steed/sdk/shipment-wire";
import { waybillId } from "@steed/sdk/waybill";
import type { Answer, Chain, Landed, Waybill } from "@steed/sdk/waybill-types";
import { useCallback, useEffect, useRef, useState } from "react";
import { actingNow, askedSeat, isDemo, SIGN_IN_ENDED, seatedNow, signInTo, wayBack } from "./acting";
import {
  agreed,
  ELSEWHERE,
  type Held,
  loggersOf,
  NO_ORDER_HERE,
  NO_SUCH_GIVER,
  NOT_THE_HOLDER,
  NOT_THE_SEALED,
  type Notes,
  notesOf,
  ownId,
  running,
  type Sealed,
  sealedOf,
  seedToHand,
  type ToHand,
  wholeId,
} from "./agreed";
import { asking } from "./asking";
import {
  carrierName,
  deadline,
  holderOf,
  inPlace,
  listed,
  placeName,
  plural,
  refundWaiting,
  shortAddress,
  tripTotal,
} from "./board";
import { faultWords, shipApi, signedIn, signIn } from "./client";
import type { Lock } from "./lock";
import { storeKept } from "./play";
import { type Ready, readyToLock } from "./private/ready";
import { forPress, StopFault, seatIn } from "./private/stop";
import { pressFault } from "./private/words";
import { SEATS } from "./sample";
import { noting } from "./sent";
import { SIGN_IN } from "./sign-in-types";
import { change, StoreFault, stored } from "./store";
import { useOfTurn, useTurn } from "./turn";
import { type Seat, type ShipApi, ShipFault } from "./types";
import { madeHere } from "./wallet";
import { answerWords, clock, hours, STATE_WORDS, xlm } from "./words";

export type Spare = {
  name: string;
  /** Null until the company is made. */
  address: string | null;
  /** The company that is signed in here, if any. Both would need seat 9, so the spare is not offered beside it. */
  taken?: string | null;
  /** Makes the company when it is not there yet: its key, its account and its session. */
  ready(): Promise<Seat>;
};
/** The name of the person's own company that holds seat 9, or null. Seating another one there would sign it out. */
export function seatTaken(): string | null {
  const own = stored().wallet;
  return own && (own.name ?? shortAddress(own.address));
}
export const takenWords = (own: string, spare: string) =>
  `${own} is signed in here. To let this browser play ${spare}, sign out of ${own} first.`;
/** Thrown before anything is signed, when an answer is not about the shipment this browser asked for or sealed. */
export class Astray extends Error {}
export const NOT_THE_SHIPMENT =
  "The server answered about another shipment. Nothing was signed and nothing was sent. Load the page again.";
const NOT_THE_WHOLE_LEDGER =
  "Stellar did not give the whole answer. Nothing was signed and nothing was sent. Try again in a minute.";
export type Office = {
  me: Seat;
  /** Every company this browser holds. */
  seats: Seat[];
  api: ShipApi;
  chain: Pick<Chain, "read" | "send" | "time" | "opened">;
  /** A ninth company this browser can play when a trip gets a new carrier. */
  spare: Spare | null;
  /**
   * The secrets this browser keeps for a shipment, made now if there are none. The simulated loggers come from box.
   * id is the shipment the page asked for, never the id inside an answer. order: the order's text as typed here, kept
   * if none is.
   */
  secrets(id: string, shipment: Pick<Shipment, "key">, order?: string): Held;
  /** The same secrets, only if this browser holds them already. */
  held(id: string): Held | undefined;
  /** The locks this browser signed and the new tries its shipper asked for. A lock reads them beside the ledger. */
  signed: Notes;
  /** The shipment id this browser fixed for each shipment. */
  sealed: Sealed;
  /** Whether the stops of these trips can sign with the addresses made for them. A lock asks before it signs. */
  ready?(trips: Trip[], shipment: Shipment): Promise<Ready>;
};

const random = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, "0")).join(
    "",
  );
/**
 * Keeps the first secrets made for a shipment, so an invitation and the lock use the same ones. id is the shipment the
 * page asked for: an answer under another id never gets a key of its own. order is this browser's own copy of the
 * order: the text typed here. It is written once, with the first secrets and never beside ones that are there
 * already. What a server returns or a page shows is never kept as the order, and a browser without one locks nothing.
 */
export function keep(id: string, shipment: Pick<Shipment, "key">, order = "") {
  const held = stored().shipments[id];
  if (held) return held;
  const made = { key: shipment.key ?? random(), box: random(), order };
  change((store) => {
    store.shipments[id] ??= made;
  });
  return stored().shipments[id] ?? made;
}
/** The notes and the sealed ids of this browser, in the one store that the trip screen keeps its own in. */
export const storeNotes = notesOf(storeKept);
export const storeSealed = sealedOf(storeKept);

/** The company that acts now: the same one on every screen. A seat in the address wins and is remembered. */
const seated = (seats: Seat[]) => actingNow(seats, askedSeat(location.search));
async function fakeOffice({ pageWorld, pageKept }: typeof import("./fake")): Promise<Office> {
  const world = await pageWorld();
  const me = seated(world.seats) as Seat;
  const spare = world.seats.find((s) => s.n === SPARE);
  const chain = noting(world.chain, waybillId);
  return {
    me,
    seats: world.seats,
    api: shipApi(me),
    chain,
    spare: spare ? { name: spare.name, address: spare.signer.address, ready: async () => spare } : null,
    secrets: keep,
    held: (id) => stored().shipments[id],
    signed: notesOf(pageKept),
    sealed: storeSealed,
    ready: (trips, shipment) => readyToLock(trips, shipment, { signer: me.signer, chain }),
  };
}

let nobody: unknown;
/**
 * Why the page's office has nobody in it: Steed did not say who is signed in, or the wallet that acted last or that
 * the address asks for is signed in no longer. undefined: nobody is signed in here.
 */
export const noOffice = () => nobody;
/**
 * The company in the office of a page that has just loaded, among the ones this browser can act as. asked: the seat in
 * the address. fault: why Steed could not say who is signed in. With nobody, the reason is kept for the page to say.
 */
export function officeSeat(seats: Seat[], asked: number, fault?: unknown): Seat | null {
  const here = seatedNow(seats, asked, fault);
  nobody = here.me ? undefined : here.fault;
  return here.me;
}

const SPARE = 9;
/** What the ninth company starts with for its own network fees, like the eight before it. */
export const EACH = 50n * 10_000_000n;
/** The companies this browser made, on Stellar Testnet. Null when it made none. */
async function browserOffice(): Promise<Office | null> {
  const [{ mySeats, onTestnet }, { waybillChain }, { seatsHere }] = await Promise.all([
    import("./setup"),
    import("@steed/sdk/waybill"),
    import("./session"),
  ]);
  // A wallet that is signed in holds seat 9, and its company has a board of its own.
  const { seats, fault } = await seatsHere();
  const me = officeSeat(seats, askedSeat(location.search), fault);
  if (!me) return null;
  const enter = async (seat: Seat) => {
    if (!(await signedIn(seat))) await signIn(seat);
  };
  // A server that does not answer now is told by the page's own read. A wallet is never asked to sign by a page load.
  if (madeHere(me)) await enter(me).catch(() => {});
  const chain = noting(waybillChain(TESTNET.rpcUrl), waybillId);
  const made = (await mySeats()).find((s) => s.n === SPARE);
  const spare: Spare = {
    name: made?.name ?? (SEATS[SPARE - 1]?.name as string),
    address: made?.signer.address ?? null,
    taken: seatTaken(),
    async ready() {
      // The key is kept before its account is paid for, so a closed tab loses nothing.
      change((store) => {
        if (!store.companies.some((c) => c.seat === SPARE))
          store.companies.push({ seat: SPARE, secret: random() });
      });
      const seat = (await mySeats()).find((s) => s.n === SPARE) as Seat;
      const { address } = seat.signer;
      if (!(await onTestnet(address))) {
        await chain.createAccounts(me.signer, [address], EACH);
        // The ledger says whether it is there, not the answer.
        if (!(await onTestnet(address))) throw new ShipFault(503, "PENDING_CHAIN", "", true);
      }
      await enter(seat);
      await shipApi(seat).nameCompany(seat.name);
      return seat;
    },
  };
  return {
    me,
    seats,
    api: shipApi(me),
    chain,
    spare: me.n === 1 ? spare : null,
    secrets: keep,
    held: (id) => stored().shipments[id],
    signed: storeNotes,
    sealed: storeSealed,
    ready: (trips, shipment) => readyToLock(trips, shipment, { signer: me.signer, chain }),
  };
}

/** undefined while it loads, also after a sign-in or a sign-out over the page. null when no company is signed in. */
export function useOffice(): Office | null | undefined {
  const [office, setOffice] = useOfTurn<Office | null>(useTurn());
  useEffect(() => {
    let gone = false;
    const show = (found: Office | null) => {
      if (!gone) setOffice(found);
    };
    // Only a fake build loads the fake. The test is written out here so every other build drops the import.
    const load =
      process.env.NEXT_PUBLIC_STEED_SHIP_FAKE === "1"
        ? import("./fake").then(fakeOffice)
        : browserOffice();
    load.then(show, () => show(null));
    return () => {
      gone = true;
    };
  }, [setOffice]);
  return office;
}

/** Whether the browser says it has a connection. */
export function useOnline(): boolean {
  const [online, setOnline] = useState(true);
  useEffect(() => {
    const look = () => setOnline(navigator.onLine);
    look();
    addEventListener("online", look);
    addEventListener("offline", look);
    return () => {
      removeEventListener("online", look);
      removeEventListener("offline", look);
    };
  }, []);
  return online;
}

/** How long to wait before asking again. A trip on the road is worth a look every 4 seconds. */
export const pause = (trips: readonly Trip[], now = 0) =>
  trips.some((trip) => {
    if (trip.status === "moving" || trip.status === "waiting") return true;
    // From half a minute before a deadline until the money can go back, so that the page offers it in time.
    const due = deadline(trip);
    return due !== null && now >= due - 30 && !refundWaiting(trip, now);
  })
    ? 4000
    : 30_000;

/**
 * Reads now and again, and never from a hidden tab. A failed read keeps what was already there. An answer that is
 * older than the last question is dropped.
 */
export function usePolled<T>(read: (() => Promise<T>) | null, every: (data: T | undefined) => number) {
  const [data, setData] = useState<T>();
  const [fault, setFault] = useState<unknown>();
  const asked = useRef(0);
  const wait = useRef(every);
  wait.current = every;
  const last = useRef<T>(undefined);
  const reload = useCallback(async () => {
    if (!read) return;
    const turn = ++asked.current;
    try {
      const next = await read();
      if (turn !== asked.current) return;
      last.current = next;
      setData(next);
      setFault(undefined);
    } catch (error) {
      if (turn === asked.current) setFault(error);
    }
  }, [read]);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    let gone = false;
    const again = async () => {
      clearTimeout(timer);
      if (!document.hidden) await reload();
      if (!gone) timer = setTimeout(again, wait.current(last.current));
    };
    const shown = () => {
      if (!document.hidden) again();
    };
    again();
    document.addEventListener("visibilitychange", shown);
    return () => {
      gone = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", shown);
    };
  }, [reload]);
  return { data, fault, reload };
}

export type Books = { shipments: Shipment[]; ledger: Ledger; carries: number; next: string | null };
/**
 * The shipments this company pays for. The list carries trips but no goods, stops or reports, so each shipment is read
 * whole once, and again when it changed or a minute has passed. The trips always come from the list.
 */
export async function readBooks(
  api: ShipApi,
  me: string,
  known: Map<string, { whole: Shipment; read: number }>,
  pages = 1,
): Promise<Books> {
  let page = await api.list();
  const all = [...page.shipments];
  for (let n = 1; n < pages && page.next; n++) {
    page = await api.list(page.next);
    all.push(...page.shipments);
  }
  const mine = all.filter((s) => s.role === "shipper");
  const shipments = await Promise.all(
    mine.map(async (row) => {
      const held = known.get(row.id);
      if (held?.whole.updatedAt === row.updatedAt && Date.now() - held.read < 60_000)
        return { ...held.whole, trips: row.trips };
      const whole = await api.get(row.id);
      known.set(row.id, { whole, read: Date.now() });
      return whole;
    }),
  );
  const carries = all.flatMap((s) => s.trips).filter((t) => t.live && t.carrier?.address === me).length;
  return { shipments, ledger: page.ledger, carries, next: page.next };
}

type Ended = Extract<Waybill["state"], "Cold" | "Warm" | "Refunded">;
const ended = (state: Waybill["state"]): state is Ended =>
  state === "Cold" || state === "Warm" || state === "Refunded";
export type Returned = {
  /** over: the waybill had already ended. unmatched: the waybill is not the trip on the page, and nothing was signed. */
  answer: Answer<Landed> | { kind: "over"; state: Ended } | { kind: "unmatched" };
  /** What the waybill held when it was read, just before the call. */
  money: bigint;
  /** When the money can come back, read again after the contract said it was too soon. */
  early?: number;
};
/**
 * Whether a waybill read from the ledger is the trip on the page. signer is who is about to sign. kept is what this
 * browser keeps for the shipment, if anything: then the nonce and the logger must be this trip's too. signedHere:
 * this browser signed the waybill's lock.
 */
function isThisTrip(
  w: Waybill,
  shipment: Shipment,
  trip: Trip,
  signer: string,
  kept: Held | undefined,
  signedHere: boolean,
): boolean {
  try {
    // The id that was sealed here counts also where the order beside it is lost.
    if (kept?.sealed && kept.sealed !== shipment.shipmentId) return false;
    // Secrets with no order beside them are not the ones this shipment was locked with.
    const held = kept?.order ? kept : undefined;
    const shipper = shipment.role === "shipper";
    // A member's view lacks the order and most stops, so only the shipper can work the id out again.
    const id =
      shipper && held ? wholeId(shipment, held.key, shipment.shipper.address) : shipment.shipmentId;
    if (held && id !== shipment.shipmentId) return false;
    const mine = held && ownId(held, id, signedHere);
    if (held && !mine) return false;
    const own = held && {
      nonce: tripNonce(held.key, mine as string, trip.position, trip.attempt),
      loggers: loggersOf(held.box, trip, w.terms.carrier),
    };
    return (
      w.id === trip.waybillId &&
      Number(w.terms.pickup_by) === trip.terms.pickupBy &&
      Number(w.terms.deliver_by) === trip.terms.deliverBy &&
      // After a deadline anyone may send the money back, and the contract pays only the shipper.
      !agreed(trip, shipment.shipper.address, w, waybillId, {
        ...own,
        signs: shipper ? { sponsor: signer } : {},
      })
    );
  } catch {
    // A field that cannot be read does not match.
    return false;
  }
}
/**
 * Sends a waybill's money back to the shipper: a withdrawal before pickup, or a refund after a deadline. It reads the
 * waybill first, so a call that landed unheard is never sent a second time, and signs only for the trip on the page.
 */
export async function takeBack(
  { chain, me, held, signed }: Pick<Office, "chain" | "me" | "held" | "signed">,
  route: string,
  shipment: Shipment,
  trip: Trip,
): Promise<Returned> {
  // The keys are those of the shipment the page asked for. An answer under another id is not compared with any.
  if (shipment.id !== route) return { answer: { kind: "unmatched" }, money: 0n };
  const { signer } = seatIn(me, route);
  const id = trip.waybillId ?? "";
  const read = await chain.read([id]);
  if (read.kind !== "ok") return { answer: read, money: 0n };
  const w = read.value[0];
  const signedHere = signed.all().some((note) => note.id === id && note.terms);
  if (!w || !isThisTrip(w, shipment, trip, signer.address, held(route), signedHere))
    return { answer: { kind: "unmatched" }, money: 0n };
  if (ended(w.state)) return { answer: { kind: "over", state: w.state }, money: 0n };
  const { pickup_fee, delivery_fee, bonus } = w.terms;
  const money =
    bonus + (w.state === "Delivered" ? 0n : delivery_fee) + (w.state === "Open" ? pickup_fee : 0n);
  asking.about({ kind: "refund", id });
  const payer = await forPress(signer);
  const answer = await chain.send({ kind: "refund", id }, { payer, signers: [] });
  if (answer.kind !== "refused" || (answer.code !== 304 && answer.code !== 306))
    return { answer, money };
  const again = await chain.read([id]);
  const now = again.kind === "ok" ? again.value[0] : null;
  if (now && ended(now.state)) return { answer: { kind: "over", state: now.state }, money: 0n };
  if (now?.state === "Moving") return { answer, money, early: Number(now.terms.deliver_by) };
  if (now?.state === "Delivered")
    return { answer, money, early: now.delivered_at + now.terms.prove_secs };
  return { answer, money };
}
const NOT_THE_LEDGER =
  "The server's answer does not match the ledger. Nothing was signed and nothing was sent. Load the page again.";
/** What to say after takeBack. trip is the trip as the page showed it when the button was pressed. */
export function returnedWords({ answer, money, early }: Returned, trip: Trip, who: string): string {
  const { position } = trip;
  const bonus = `${xlm(BigInt(trip.terms.bonus))} XLM`;
  if (answer.kind === "unmatched") return NOT_THE_LEDGER;
  if (answer.kind === "ok") return `Done as ${who}: ${xlm(money)} XLM is back from trip ${position}.`;
  if (answer.kind === "over") {
    if (answer.state === "Refunded") return "Somebody already returned it.";
    return answer.state === "Cold"
      ? `Trip ${position}: ${STATE_WORDS.cold}. The proof landed first, so ${carrierName(trip)} was paid the last ${bonus}. Nothing came back.`
      : `Trip ${position}: ${STATE_WORDS.warm}. The proof landed first, and it already sent the last ${bonus} back.`;
  }
  if (answer.kind === "refused" && answer.code === 304)
    return `Trip ${position} had already ended. This press moved nothing.`;
  if (answer.kind === "refused" && answer.code === 306) {
    if (trip.status === "open")
      return `Too late to replace. The pickup landed first, so trip ${position} has started.`;
    return early
      ? `${answerWords(answer, early, trip.seenAt ?? 0)} Nothing moved.`
      : "The contract answered Early. Nothing moved.";
  }
  return answerWords(answer);
}

/** back: the money is with the shipper. over: the waybill has ended, so its button is gone. */
export type Said = { words: string; back: boolean; over: boolean };
const returning = new Set<string>();
/** One press of a return button. Null when this page is already returning that money: one press sends once. */
export function giveBack(
  office: Pick<Office, "chain" | "me" | "held" | "signed">,
  route: string,
  shipment: Shipment,
  trip: Trip,
): Promise<Said> | null {
  const id = trip.waybillId;
  if (!id || returning.has(id)) return null;
  returning.add(id);
  return takeBack(office, route, shipment, trip)
    .catch((error: unknown): Returned | Said =>
      error instanceof StopFault
        ? { words: pressFault[error.kind].join(" "), back: false, over: false }
        : { answer: { kind: "failed", why: "other" }, money: 0n },
    )
    .then((back) => {
      if ("words" in back) return back;
      const { answer } = back;
      const over = answer.kind === "ok" || answer.kind === "over";
      return {
        words: returnedWords(back, trip, office.me.name),
        over,
        back: over && !(answer.kind === "over" && answer.state === "Cold"),
      };
    })
    .finally(() => returning.delete(id));
}

/**
 * What to say after a lock. trips are the ones the press was for. read: the page has seen the result since. What did
 * lock always comes before why the next trip did not.
 */
export function lockedWords(lock: Lock, trips: readonly Trip[], who: string, read = true): string {
  const { answer, locked, already } = lock;
  // Most reasons to stop are found before the first signature, and say so. After a lock of this same press that is
  // no longer true.
  if (
    locked.length &&
    ["unmatched", "partial", "pending", "elsewhere", "unkept", "unready"].includes(answer.kind)
  ) {
    const now = trips.filter((t) => locked.includes(t.position));
    const money = xlm(now.reduce((sum, t) => sum + tripTotal(t), 0n));
    const why = lockedWords({ answer, locked: [], already: [] }, trips, who, read);
    return `${money} XLM is locked in ${plural(now.length, "waybill")}. ${why
      .replace("Nothing was signed and nothing was sent.", "Nothing more was signed.")
      .replace("so nothing was signed and nothing was sent.", "so nothing more was signed.")
      .replace("Nothing was signed.", "Nothing more was signed.")}`;
  }
  if (answer.kind === "unready") return answer.words.join(" ");
  if (answer.kind === "unmatched") {
    if (answer.with === "ledger" || answer.with === "note") return NOT_THE_LEDGER;
    if (answer.with === "shipment") return NOT_THE_SHIPMENT;
    if (answer.with === "sealed") return NOT_THE_SEALED;
    if (answer.with === "giver") return NO_SUCH_GIVER;
    if (answer.with === "holder") return NOT_THE_HOLDER;
    if (answer.with === "order") return NO_ORDER_HERE;
    return "The server's answer does not match the plan on this page. Nothing was signed and nothing was sent. Load the page again.";
  }
  if (answer.kind === "partial") return NOT_THE_WHOLE_LEDGER;
  if (answer.kind === "pending") {
    // The form counts a trip's deadlines from the lock, so the first ones cannot be put back. They can only run out.
    const free = Math.ceil(answer.until / 60) * 60;
    return `This browser already signed trip ${answer.position} with other terms, and that lock may still land. Nothing was signed and nothing was sent. Trip ${answer.position} can be locked with new terms from ${clock(free, answer.now)}, when the first pickup time has passed.`;
  }
  if (answer.kind === "elsewhere")
    return "Another tab is locking this shipment. Nothing was sent from this one.";
  const name = (positions: number[], words: [string, string]) =>
    `Trip${positions.length === 1 ? "" : "s"} ${listed(positions)} ${words[positions.length === 1 ? 0 : 1]}`;
  const now = trips.filter((t) => locked.includes(t.position));
  const left = trips
    .map((t) => t.position)
    .filter((position) => !locked.includes(position) && !already.includes(position));
  const parts: string[] = [];
  if (now.length) {
    const money = xlm(now.reduce((sum, t) => sum + tripTotal(t), 0n));
    const waybills = plural(now.length, "waybill");
    parts.push(
      left.length
        ? `${money} XLM is locked in ${waybills}.`
        : `Done as ${who}: ${money} XLM locked in ${waybills}.`,
    );
  }
  if (already.length) parts.push(name(already, ["was already locked.", "were already locked."]));
  if (answer.kind === "unkept")
    parts.push(
      "This browser did not keep a note of the lock, so nothing was signed and nothing was sent.",
    );
  else if (left.length && answer.kind !== "ok") {
    const not = name(left, ["was not locked.", "were not locked."]);
    const why =
      answer.kind === "closed"
        ? "You closed the approval. Nothing was signed."
        : answer.kind === "late"
          ? "The pickup time you were shown has passed. Nothing was signed."
          : answerWords(answer);
    if (answer.kind === "refused" && answer.code === 301)
      parts.push(
        `The contract did not accept these terms. This is our mistake, not yours. Nothing was locked for trip ${left[0]}.`,
      );
    else
      parts.push(
        parts.length
          ? why.replace(/(Nothing (moved|was signed|was sent)|Your company's money did not move)\./, not)
          : why,
      );
  }
  if (!read && now.length)
    parts.push("The result could not be read again, so this page may still show the trips from before.");
  return parts.join(" ");
}

export type Again = Pick<
  Trip["terms"],
  "pickupFee" | "deliveryFee" | "bonus" | "pickupBy" | "deliverBy"
> & {
  proveSecs: number;
  /**
   * same keeps the carrier. holder is the carrier that still has the box from an earlier try. spare is this browser's
   * ninth company. Anything else is a name to invite.
   */
  carrier: "same" | "holder" | "spare" | { label: string };
};
/**
 * What the server is asked for when a trip is planned again. While the carrier of an earlier try still has the box it
 * either goes on, and the shipper hands over, or it hands the box to another carrier itself. newCarrier: the place is
 * emptied, also for the same company when another one has taken it since.
 */
export function handover(
  shipment: Pick<Shipment, "trips">,
  trip: Trip,
  carrier: Again["carrier"],
): { newCarrier: boolean; giver: "stop" | "shipper" | "carrier" } {
  const holder = holderOf(shipment.trips, trip);
  const keeps = carrier === "same" || carrier === "holder";
  if (!holder) return { newCarrier: !keeps, giver: "stop" };
  const goesOn = carrier === "holder" || (keeps && trip.carrier?.address === holder.address);
  return {
    newCarrier: carrier === "holder" ? trip.carrier?.address !== holder.address : !keeps,
    giver: goesOn ? "shipper" : "carrier",
  };
}
/** Readies the ninth company, unless the person has signed in since this page was loaded, here or in another tab. */
async function readySpare({ spare }: Pick<Office, "spare">) {
  const own = seatTaken();
  if (spare && own)
    throw new ShipFault(409, "SEAT_TAKEN", `${takenWords(own, spare.name)} Nothing was sent.`);
  return spare?.ready();
}
/** Seats this browser's ninth company as a trip's carrier, with an invitation like anyone else's. */
export async function seatSpare(office: Pick<Office, "api" | "spare">, id: string, position: number) {
  const seat = await readySpare(office);
  if (!seat) return;
  const [invite] = await office.api.invite(id, [{ slot: `carrier:${position}`, label: seat.name }]);
  if (invite) await shipApi(seat).accept(invite.token);
}
/** The shipper is this stop itself: its own invitation, accepted as itself with the same press. */
export async function takeStop({ api, me }: Pick<Office, "api" | "me">, id: string, position: number) {
  const [invite] = await api.invite(id, [{ slot: `stop:${position}`, label: me.name }]);
  if (invite) await api.accept(invite.token);
}
/**
 * Plans a trip again: a new try when the last one was refunded, or new terms for one that was never locked. route is
 * the shipment the page asked for. Throws Astray, with nothing noted or saved, when the answer on the page is about
 * another shipment or not the one this browser sealed.
 */
export async function planAgain(
  office: Office,
  route: string,
  shipment: Shipment,
  trip: Trip,
  to: Again,
) {
  if (shipment.id !== route) throw new Astray(NOT_THE_SHIPMENT);
  const { carrier, ...terms } = to;
  const attempt = trip.status === "refunded" ? trip.attempt + 1 : trip.attempt;
  const { position } = trip;
  const before = shipment.trips.find((t) => t.position === position && t.attempt === attempt - 1);
  const key = office.held(route)?.key;
  const id = key ? wholeId(shipment, key, shipment.shipper.address) : null;
  // A note under another shipment id would open a try that the first id's waybills do not hold back.
  const fixed = office.sealed.of(route);
  if (fixed && fixed !== id) throw new Astray(NOT_THE_SEALED);
  // This press asks for a try after the first. It is noted in this browser before anything else is done, because a
  // lock signs a new try only where it finds that note beside a refund on the ledger.
  if (key && id && before?.waybillId)
    office.signed.keep({ id: before.waybillId, next: tripNonce(key, id, position, attempt) });
  // A company that cannot be made must not leave the trip without a carrier.
  if (carrier === "spare") await readySpare(office);
  await office.api.saveTrip(route, trip.position, {
    attempt,
    terms,
    ...handover(shipment, trip, carrier),
  });
  if (carrier === "spare") await seatSpare(office, route, trip.position);
  // Another carrier took its place on the plan since, so the one that has the box is invited again.
  const holder = carrier === "holder" && holderOf(shipment.trips, trip);
  return holder && holder.address !== trip.carrier?.address
    ? { label: holder.name ?? "The carrier that has the box" }
    : carrier;
}

/**
 * An invitation's link. It carries no logger's key, because an invited company can be taken off the plan again until the
 * lock. The carrier that is on the ledger gets its key with tripLink.
 */
export const inviteLink = (origin: string, token: string) => `${origin}/invite#${token}`;
/**
 * A trip's address, for one of its companies. hand: its logger's seed stands after the "#", which never reaches the
 * server, and the link is for the trip's carrier alone.
 */
export const tripLink = (origin: string, route: string, position: number, hand?: Pick<ToHand, "seed">) =>
  `${origin}/shipments/${encodeURIComponent(route)}/trips/${position}${hand ? `#l1.${hand.seed}` : ""}`;
/**
 * The waybills of the trips whose carriers may still need their logger's key, by id, as the ledger has them. Only the
 * browser that wrote the order has a key to give, so no other one asks. Null where Stellar does not answer.
 */
export async function waybillsOf(
  { chain, held }: Pick<Office, "chain" | "held">,
  route: string,
  trips: readonly Trip[],
): Promise<Map<string, Waybill> | null> {
  const ids = trips.flatMap((trip) => (running(trip) && trip.waybillId ? trip.waybillId : []));
  if (!ids.length || !held(route)?.order) return new Map();
  const found = await chain.read(ids).catch(() => null);
  if (found?.kind !== "ok") return null;
  return new Map(found.value.flatMap((w) => (w ? [[w.id, w] as const] : [])));
}
/**
 * Asks until there is an answer: after a silence once more, pause milliseconds later. Null is a silence. Gives the way
 * to stop. What comes after that is still kept, for what a waybill's lock says never changes.
 */
export function untilRead<T>(
  ask: () => Promise<T | null>,
  { keep, silent }: { keep(found: T): void; silent(is: boolean): void },
  pause = 5000,
): () => void {
  let gone = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const turn = () =>
    void ask().then((found) => {
      if (found) keep(found);
      if (gone) return;
      silent(!found);
      if (!found) timer = setTimeout(turn, pause);
    });
  turn();
  return () => {
    gone = true;
    clearTimeout(timer);
  };
}
/** Whether a trip's link is missing only because its waybill was not read yet. The plan says so then. */
export const handWaits = (
  { held, seats }: Pick<Office, "held" | "seats">,
  route: string,
  trip: Trip,
  waybills: ReadonlyMap<string, Waybill>,
): boolean =>
  running(trip) &&
  !!trip.waybillId &&
  !waybills.has(trip.waybillId) &&
  !!held(route)?.order &&
  !seats.some((seat) => isDemo(seat) && seat.signer.address === trip.carrier?.address);
/** The link that gives a locked trip's carrier the key of its logger, and who may have it. waybills: see waybillsOf. */
export function handTo(
  { held, seats, signed }: Pick<Office, "held" | "seats" | "signed">,
  origin: string,
  route: string,
  trip: Trip,
  waybills: ReadonlyMap<string, Waybill>,
): (ToHand & { link: string }) | null {
  const { waybillId, position } = trip;
  if (!waybillId) return null;
  const called = signed.called(waybillId);
  const hand = seedToHand(trip, waybills.get(waybillId), held(route), seats, called);
  return hand && { ...hand, link: tripLink(origin, route, position, hand) };
}
/** The seed in the part of an address after the "#", if it is a logger link's. */
export const loggerIn = (hash: string) => /^#?l1\.([0-9a-f]{64})$/.exec(hash)?.[1] ?? null;
/** Makes a place's invitation, and its link. A browser without the order makes neither: it cannot lock what it invites to. */
export async function inviteTo(
  { api, held }: Pick<Office, "api" | "held">,
  origin: string,
  route: string,
  slot: string,
  label: string,
): Promise<Record<string, string>> {
  if (!held(route)?.order) throw new Astray(ELSEWHERE);
  const made = await api.invite(route, [{ slot, label }]);
  return Object.fromEntries(made.map((one) => [one.slot, inviteLink(origin, one.token)]));
}

/**
 * Takes a company, or an invitation nobody has answered, off a place of the plan, and answers with what the page says.
 * The server decides whether it is too late, because a lock may have been sent since the page was read.
 */
export async function takeOff(
  { api }: Pick<Office, "api">,
  route: string,
  shipment: Shipment,
  slot: string,
): Promise<string> {
  const company = inPlace(shipment, slot);
  const label = shipment.invites?.find((invite) => invite.slot === slot)?.label ?? "this company";
  const name = company ? (company.name ?? shortAddress(company.address)) : label;
  try {
    await api.removeInvite(route, slot);
  } catch (fault) {
    if (fault instanceof ShipFault && fault.code === "ALREADY_APPLIED")
      throw new Astray(
        `It is too late to remove ${name}. Its trip is locked, or its lock is on its way. Nothing changed.`,
      );
    throw fault;
  }
  return company
    ? `${name} is off this plan. Invite a company for ${placeName(slot)}.`
    : `The invitation for ${name} is cancelled. Its link opens nothing now.`;
}

/** Deletes a plan that was never sealed. The server refuses any other, because its waybills may be on the ledger. */
export async function deleteDraft({ api }: Pick<Office, "api">, route: string): Promise<void> {
  try {
    await api.remove(route);
  } catch (fault) {
    if (fault instanceof ShipFault && fault.code === "ALREADY_APPLIED")
      throw new Astray("This plan is sealed now, so it is no draft any more. Nothing was deleted.");
    throw fault;
  }
}

export type Sorry = { head: string; line: string; go?: [string, string] };
const sorry = (head: string, line = "", go?: [string, string]): Sorry => ({ head, line, go });
/** What a screen says when the server gave no shipment. None of it is a refusal by the contract. */
export function sorryWords(fault: unknown, who: string, online = true): Sorry {
  if (!online) return sorry("You are offline.", "Nothing is sent while you are.");
  if (fault instanceof StoreFault) return sorry(fault.message, "Nothing was sent.");
  if (fault instanceof Astray) return sorry(fault.message);
  if (!(fault instanceof ShipFault))
    return sorry("Something broke on this page.", "Nothing was sent. Load it again.");
  const { code, message, status } = fault;
  if (code === "NO_SESSION") return sorry(signInTo(), "", ["Sign in", SIGN_IN]);
  if (code === SIGN_IN_ENDED) return sorry(message, "", ["Sign in", SIGN_IN]);
  if (status === 403 || code === "NOT_AUTHORIZED") {
    // The client knows which of the causes it was: this page's web address, or a sign-in that another tab replaced.
    const [head, line] = faultWords(fault);
    return sorry(head, line, ["Sign in", SIGN_IN]);
  }
  if (code === "NOT_FOUND")
    return sorry(
      `There is no shipment here for ${who}.`,
      "It may belong to another company, or it may not exist. Steed gives the same answer for both.",
      wayBack(),
    );
  if (code === "LIMIT_EXCEEDED")
    return /today|daily|a day/i.test(message)
      ? sorry(
          "That is today's limit for one company: 10 new shipments.",
          "It opens again at midnight UTC.",
        )
      : sorry(
          "Steed is full right now.",
          "New shipments are paused for everyone. Shared links, money and the earlier demos still work.",
        );
  if (code === "BUSY") return sorry("Busy. Try again in a minute.");
  if (code === "SPONSOR_PAUSED")
    return sorry("Steed is read-only right now.", "Nobody can sign in. Shared links still check.");
  if (code === "PENDING_CHAIN") return sorry("Stellar did not answer, so nothing was changed.");
  if (code === "STALE_REVISION") return sorry("This plan changed somewhere else. Load it again.");
  if (code === "SOURCE_MISMATCH")
    return sorry("The shipment's id did not match. Nothing was sealed. Load the page again.");
  if (code === "OTHER_COMPANY") return sorry("This answer was for another company. Nothing is shown.");
  if (status === 0 || status >= 500)
    return sorry(
      "Steed is not answering.",
      "Money and proofs are on Stellar and are not affected. A shared link still checks.",
    );
  return sorry(message || "Steed could not do this.");
}
export const staleWords = (ledger: Ledger) =>
  ledger.at === null
    ? "Stellar is slow to answer."
    : `Stellar is slow to answer. This is what we saw at ${hours(ledger.at)}.`;
