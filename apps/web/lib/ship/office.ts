"use client";

// How the shipper's screens reach the server and the ledger: one company in the seat, its shipments, and its presses.
import { TESTNET } from "@steed/accounts/protocol";
import { loggerSeed, tripNonce } from "@steed/sdk/shipment";
import type { Ledger, Shipment, Trip } from "@steed/sdk/shipment-wire";
import type { Answer, Chain, Landed, Waybill, WaybillTerms } from "@steed/sdk/waybill-types";
import { useCallback, useEffect, useRef, useState } from "react";
import { carrierName, day, listed, plural, tripTotal } from "./board";
import { shipApi, signedIn, signIn } from "./client";
import type { Lock } from "./lock";
import { isThisTrip, sealedId } from "./matches";
import { SEATS } from "./sample";
import { change, type Store, StoreFault, stored } from "./store";
import { NOT_THE_WHOLE_LEDGER } from "./tries";
import { type Seat, type ShipApi, ShipFault } from "./types";
import { answerWords, clock, STATE_WORDS, xlm } from "./words";

export type Spare = {
  name: string;
  /** Null until the company is made. */
  address: string | null;
  /** Makes the company when it is not there yet: its key, its account and its session. */
  ready(): Promise<Seat>;
};
/**
 * What this browser notes about a waybill: the terms of a lock it signed, whether the ledger ever showed that lock, and
 * the nonce of the try asked for after it.
 */
export type Note = { id: string; terms?: WaybillTerms; landed?: boolean; next?: string };
export type Notes = {
  all(): Note[];
  /** Adds to what is noted about a waybill. Throws StoreFault when the browser did not keep it. */
  keep(note: Note): void;
  /** Forgets the terms of a lock that certainly did not land. */
  drop(id: string): void;
};
/** The shipment id this browser fixed at its first lock of a shipment. Every nonce it signs comes from that id. */
export type Sealed = {
  /** id is the shipment the page asked for. */
  of(id: string): string | undefined;
  /** Throws StoreFault when the browser did not keep it. */
  keep(id: string, shipmentId: string): void;
};
/** Thrown before anything is signed, when an answer is not about the shipment this browser asked for or sealed. */
export class Astray extends Error {}
export const NOT_THE_SHIPMENT =
  "The server answered about another shipment. Nothing was signed and nothing was sent. Load the page again.";
export const NOT_WHAT_WAS_SEALED =
  "This shipment does not match the one this browser sealed. Nothing was signed and nothing was sent.";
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
   * id is the shipment the page asked for, never the id inside an answer.
   */
  secrets(id: string, shipment: Pick<Shipment, "key" | "orderFile">): { key: string; box: string };
  /** The same secrets, only if this browser holds them already. */
  held(id: string): { key: string; box: string } | undefined;
  /** The locks this browser signed and the new tries its shipper asked for. A lock reads them beside the ledger. */
  signed: Notes;
  sealed: Sealed;
};

const random = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, "0")).join(
    "",
  );
/**
 * Keeps the first secrets made for a shipment, so an invitation and the lock use the same ones. id is the shipment the
 * page asked for: an answer under another id never gets a key of its own.
 */
export function keep(id: string, shipment: Pick<Shipment, "key" | "orderFile">) {
  const held = stored().shipments[id];
  if (held) return held;
  const made = { key: shipment.key ?? random(), box: random(), order: shipment.orderFile ?? "" };
  change((store) => {
    store.shipments[id] ??= made;
  });
  return stored().shipments[id] ?? made;
}
type Held = Store["shipments"][string] & { sealed?: unknown };
/** The sealed ids of this browser, each beside its shipment's key in the one store. */
export const storeSealed: Sealed = {
  of(id) {
    const held: Held | undefined = stored().shipments[id];
    return typeof held?.sealed === "string" ? held.sealed : undefined;
  },
  keep: (id, shipmentId) =>
    void change((store) => {
      const held: Held | undefined = store.shipments[id];
      if (!held) throw new StoreFault();
      held.sealed = shipmentId;
    }),
};

type Runs = Store["runs"];
// The trip screen keeps its own locks under signed, in the same form, so each lock path reads the other's notes.
type Run = Runs[string] & { signed?: unknown; landed?: unknown; next?: unknown };
function termsOf(signed: unknown): WaybillTerms | undefined {
  try {
    const kept = signed as { [name in keyof WaybillTerms]: string };
    return {
      ...kept,
      pickup_fee: BigInt(kept.pickup_fee),
      delivery_fee: BigInt(kept.delivery_fee),
      bonus: BigInt(kept.bonus),
      pickup_by: BigInt(kept.pickup_by),
      deliver_by: BigInt(kept.deliver_by),
      prove_secs: Number(kept.prove_secs),
    };
  } catch {
    return undefined;
  }
}
/**
 * The notes kept with a browser's runs, under each waybill's id. A waybill gets its run here when its lock is signed,
 * with the salt its logger's record will use. edit changes the runs where they live.
 */
export const notesOf = (runs: () => Runs, edit: (work: (runs: Runs) => void) => void): Notes => ({
  all: () =>
    Object.entries(runs()).map(([id, run]: [string, Run]) => ({
      id,
      terms: run.signed ? termsOf(run.signed) : undefined,
      landed: run.landed === true,
      next: typeof run.next === "string" ? run.next : undefined,
    })),
  keep: ({ id, terms, landed, next }) =>
    edit((kept) => {
      const run: Run = kept[id] ?? { readings: [], salt: random(), refusals: [] };
      // JSON holds no bigint, so stroops and times are kept as text.
      if (terms)
        run.signed = JSON.parse(
          JSON.stringify(terms, (_, value) => (typeof value === "bigint" ? String(value) : value)),
        );
      if (landed) run.landed = true;
      if (next) run.next = next;
      kept[id] = run;
    }),
  drop(id) {
    try {
      edit((kept) => {
        const run: Run | undefined = kept[id];
        if (run) run.signed = undefined;
      });
    } catch {
      // A note that stays only makes the next lock more careful.
    }
  },
});
/** The notes of this browser, in its one store. */
export const storeNotes = notesOf(
  () => stored().runs,
  (work) => void change((store) => work(store.runs)),
);

/** The seat the address bar asks for. The shipper holds seat 1. */
const seated = (seats: Seat[]) => {
  const asked = Number(new URLSearchParams(location.search).get("seat"));
  return seats.find((s) => s.n === asked) ?? seats.find((s) => s.n === 1) ?? seats[0];
};
// The fake ledger lasts as long as the tab. The notes about it are kept there too, so that they end with it.
const FAKE_NOTES = "steed.ship.fake.notes.2";
type Tab = { runs: Runs; sealed: { [id: string]: string } };
function tab(): Tab {
  try {
    const kept = JSON.parse(sessionStorage.getItem(FAKE_NOTES) ?? "{}");
    return { runs: kept?.runs ?? {}, sealed: kept?.sealed ?? {} };
  } catch {
    return { runs: {}, sealed: {} };
  }
}
function tabChange(work: (kept: Tab) => void) {
  const kept = tab();
  work(kept);
  try {
    sessionStorage.setItem(FAKE_NOTES, JSON.stringify(kept));
  } catch {
    throw new StoreFault();
  }
}
const tabNotes = notesOf(
  () => tab().runs,
  (work) => tabChange((kept) => work(kept.runs)),
);
const tabSealed: Sealed = {
  of: (id) => tab().sealed[id],
  keep: (id, shipmentId) =>
    tabChange((kept) => {
      kept.sealed[id] = shipmentId;
    }),
};
async function fakeOffice({ pageWorld }: typeof import("./fake")): Promise<Office> {
  const world = await pageWorld();
  const me = seated(world.seats) as Seat;
  const spare = world.seats.find((s) => s.n === SPARE);
  return {
    me,
    seats: world.seats,
    api: shipApi(me),
    chain: world.chain,
    spare: spare ? { name: spare.name, address: spare.signer.address, ready: async () => spare } : null,
    secrets: (id, shipment) => (id === world.id ? world : keep(id, shipment)),
    held: (id) => (id === world.id ? world : stored().shipments[id]),
    signed: tabNotes,
    sealed: tabSealed,
  };
}

const SPARE = 9;
/** What the ninth company starts with for its own network fees, like the eight before it. */
export const EACH = 50n * 10_000_000n;
/** The companies this browser made, on Stellar Testnet. Null when it made none. */
async function browserOffice(): Promise<Office | null> {
  const [{ mySeats, onTestnet }, { waybillChain }] = await Promise.all([
    import("./setup"),
    import("@steed/sdk/waybill"),
  ]);
  const seats = await mySeats();
  const me = seated(seats);
  if (!me) return null;
  const enter = async (seat: Seat) => {
    if (!(await signedIn(seat))) await signIn(seat);
  };
  // A server that does not answer now is told by the page's own read.
  await enter(me).catch(() => {});
  const chain = waybillChain(TESTNET.rpcUrl);
  const made = seats.find((s) => s.n === SPARE);
  const spare: Spare = {
    name: made?.name ?? (SEATS[SPARE - 1]?.name as string),
    address: made?.signer.address ?? null,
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
  };
}

/** undefined while it loads, null when no company is signed in. */
export function useOffice(): Office | null | undefined {
  const [office, setOffice] = useState<Office | null>();
  useEffect(() => {
    // Only a fake build loads the fake. The test is written out here so every other build drops the import.
    const load =
      process.env.NEXT_PUBLIC_STEED_SHIP_FAKE === "1"
        ? import("./fake").then(fakeOffice)
        : browserOffice();
    load.then(setOffice, () => setOffice(null));
  }, []);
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
export const pause = (trips: readonly Trip[]) =>
  trips.some((trip) => trip.status === "moving" || trip.status === "waiting") ? 4000 : 30_000;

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
 * Sends a waybill's money back to the shipper: a withdrawal before pickup, or a refund after a deadline. It reads the
 * waybill first, so a call that landed unheard is never sent a second time, and signs only for the trip on the page.
 */
export async function takeBack(
  { chain, me, held }: Pick<Office, "chain" | "me" | "held">,
  route: string,
  shipment: Shipment,
  trip: Trip,
): Promise<Returned> {
  // The keys are those of the shipment the page asked for. An answer under another id is not compared with any.
  if (shipment.id !== route) return { answer: { kind: "unmatched" }, money: 0n };
  const id = trip.waybillId ?? "";
  const read = await chain.read([id]);
  if (read.kind !== "ok") return { answer: read, money: 0n };
  const w = read.value[0];
  if (!w || !isThisTrip(w, shipment, trip, me.signer.address, held(route)))
    return { answer: { kind: "unmatched" }, money: 0n };
  if (ended(w.state)) return { answer: { kind: "over", state: w.state }, money: 0n };
  const { pickup_fee, delivery_fee, bonus } = w.terms;
  const money =
    bonus + (w.state === "Delivered" ? 0n : delivery_fee) + (w.state === "Open" ? pickup_fee : 0n);
  const answer = await chain.send({ kind: "refund", id }, { payer: me.signer, signers: [] });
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
      ? `${answerWords(answer, early)} Nothing moved.`
      : "The contract answered Early. Nothing moved.";
  }
  return answerWords(answer);
}

/** back: the money is with the shipper. over: the waybill has ended, so its button is gone. */
export type Said = { words: string; back: boolean; over: boolean };
const returning = new Set<string>();
/** One press of a return button. Null when this page is already returning that money: one press sends once. */
export function giveBack(
  office: Pick<Office, "chain" | "me" | "held">,
  route: string,
  shipment: Shipment,
  trip: Trip,
): Promise<Said> | null {
  const id = trip.waybillId;
  if (!id || returning.has(id)) return null;
  returning.add(id);
  return takeBack(office, route, shipment, trip)
    .catch((): Returned => ({ answer: { kind: "failed", why: "other" }, money: 0n }))
    .then((back) => {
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
export function lockedWords(
  { answer, locked, already }: Lock,
  trips: readonly Trip[],
  who: string,
  read = true,
): string {
  if (answer.kind === "unmatched") {
    if (answer.with === "ledger") return NOT_THE_LEDGER;
    if (answer.with === "shipment") return NOT_THE_SHIPMENT;
    if (answer.with === "sealed") return NOT_WHAT_WAS_SEALED;
    return "The server's answer does not match the plan on this page. Nothing was signed and nothing was sent. Load the page again.";
  }
  if (answer.kind === "partial") return NOT_THE_WHOLE_LEDGER;
  if (answer.kind === "pending") {
    // The form counts a trip's deadlines from the lock, so the first ones cannot be put back. They can only run out.
    // An hour alone comes round again before a pickup time on a later day has passed.
    const free = Math.ceil(answer.until / 60) * 60;
    const from = day(free) === day(answer.now) ? clock(free) : `${clock(free)} on ${day(free)}`;
    return `This browser already signed trip ${answer.position} with other terms, and that lock may still land. Nothing was signed and nothing was sent. Trip ${answer.position} can be locked with new terms from ${from}, when the first pickup time has passed.`;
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
    const why = answerWords(answer);
    if (answer.kind === "refused" && answer.code === 301)
      parts.push(
        `The contract did not accept these terms. This is our mistake, not yours. Nothing was locked for trip ${left[0]}.`,
      );
    else parts.push(parts.length ? why.replace(/Nothing (moved|was signed|was sent)\./, not) : why);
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
  /** same keeps the carrier. spare is this browser's ninth company. Anything else is a name to invite. */
  carrier: "same" | "spare" | { label: string };
};
/** Seats this browser's ninth company as a trip's carrier, with an invitation like anyone else's. */
export async function seatSpare(office: Pick<Office, "api" | "spare">, id: string, position: number) {
  const seat = await office.spare?.ready();
  if (!seat) return;
  const [invite] = await office.api.invite(id, [{ slot: `carrier:${position}`, label: seat.name }]);
  if (invite) await shipApi(seat).accept(invite.token);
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
  const id = key ? sealedId(shipment, key) : null;
  // A note under another shipment id would open a try that the first id's waybills do not hold back.
  const fixed = office.sealed.of(route);
  if (fixed && fixed !== id) throw new Astray(NOT_WHAT_WAS_SEALED);
  // This press asks for a try after the first. It is noted in this browser before anything else is done, because a
  // lock signs a new try only where it finds that note beside a refund on the ledger.
  if (key && id && before?.waybillId)
    office.signed.keep({ id: before.waybillId, next: tripNonce(key, id, position, attempt) });
  // A company that cannot be made must not leave the trip without a carrier.
  if (carrier === "spare") await office.spare?.ready();
  await office.api.saveTrip(route, trip.position, {
    attempt,
    terms,
    newCarrier: carrier !== "same",
    giver: "stop",
  });
  if (carrier === "spare") await seatSpare(office, route, trip.position);
  return carrier;
}

/** An invitation's link. A carrier's link also carries the seed of its trip's simulated logger, after a dot. */
export function inviteLink(
  origin: string,
  token: string,
  slot: string,
  shipment: Shipment,
  box: string,
) {
  const [kind, position] = slot.split(":");
  const trip = shipment.trips.find((t) => t.live && t.position === Number(position));
  const seed = kind === "carrier" && trip ? `.${loggerSeed(box, trip.position, trip.attempt)}` : "";
  return `${origin}/invite#${token}${seed}`;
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
  if (code === "NO_SESSION") return sorry("Sign in to see this.", "", ["Sign in", "/start"]);
  if (code === "NOT_AUTHORIZED")
    return sorry(
      "This account cannot act as a company.",
      "A company is a Stellar address that starts with G. Connect a wallet, or start without one.",
      ["Start without a wallet", "/start"],
    );
  if (code === "NOT_FOUND")
    return sorry(
      `There is no shipment here for ${who}.`,
      "It may belong to another company, or it may not exist. Steed gives the same answer for both.",
      ["Go to your work", "/work"],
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
    : `Stellar is slow to answer. This is what we saw at ${clock(ledger.at)}.`;
