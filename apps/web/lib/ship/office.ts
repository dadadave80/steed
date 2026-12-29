"use client";

// How the shipper's screens reach the server and the ledger: one company in the seat, its shipments, and its presses.
import { TESTNET } from "@steed/accounts/protocol";
import { loggerSeed } from "@steed/sdk/shipment";
import type { Ledger, Shipment, Trip } from "@steed/sdk/shipment-wire";
import type { Answer, Chain, Landed } from "@steed/sdk/waybill-types";
import { useCallback, useEffect, useRef, useState } from "react";
import { plural, tripTotal } from "./board";
import { shipApi, signedIn, signIn } from "./client";
import { SEATS } from "./sample";
import { change, stored } from "./store";
import { type Seat, type ShipApi, ShipFault } from "./types";
import { answerWords, clock, xlm } from "./words";

export type Spare = {
  name: string;
  /** Null until the company is made. */
  address: string | null;
  /** Makes the company when it is not there yet: its key, its account and its session. */
  ready(): Promise<Seat>;
};
export type Office = {
  me: Seat;
  /** Every company this browser holds. */
  seats: Seat[];
  api: ShipApi;
  chain: Pick<Chain, "read" | "send">;
  /** A ninth company this browser can play when a trip gets a new carrier. */
  spare: Spare | null;
  /** The secrets this browser keeps for a shipment. The simulated loggers come from box. */
  secrets(shipment: Shipment): { key: string; box: string };
};

const random = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, "0")).join(
    "",
  );
/** Keeps the first secrets made for a shipment, so an invitation and the lock use the same ones. */
export function keep(shipment: Pick<Shipment, "id" | "key" | "orderFile">) {
  const held = stored().shipments[shipment.id];
  if (held) return held;
  const made = { key: shipment.key ?? random(), box: random(), order: shipment.orderFile ?? "" };
  change((store) => {
    store.shipments[shipment.id] ??= made;
  });
  return stored().shipments[shipment.id] ?? made;
}

/** The seat the address bar asks for. The shipper holds seat 1. */
const seated = (seats: Seat[]) => {
  const asked = Number(new URLSearchParams(location.search).get("seat"));
  return seats.find((s) => s.n === asked) ?? seats.find((s) => s.n === 1) ?? seats[0];
};
async function fakeOffice(): Promise<Office> {
  const world = await (await import("./fake")).pageWorld();
  const me = seated(world.seats) as Seat;
  const spare = world.seats.find((s) => s.n === SPARE);
  return {
    me,
    seats: world.seats,
    api: shipApi(me),
    chain: world.chain,
    spare: spare ? { name: spare.name, address: spare.signer.address, ready: async () => spare } : null,
    secrets: (shipment) => (shipment.id === world.id ? world : keep(shipment)),
  };
}

const SPARE = 9;
/** What the ninth company starts with for its own network fees, like the eight before it. */
const EACH = 50n * 10_000_000n;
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
  return { me, seats, api: shipApi(me), chain, spare: me.n === 1 ? spare : null, secrets: keep };
}

/** undefined while it loads, null when no company is signed in. */
export function useOffice(): Office | null | undefined {
  const [office, setOffice] = useState<Office | null>();
  useEffect(() => {
    // Only a fake build loads the fake. The test is written out here so every other build drops the import.
    const load = process.env.NEXT_PUBLIC_STEED_SHIP_FAKE === "1" ? fakeOffice : browserOffice;
    load().then(setOffice, () => setOffice(null));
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

export type Returned = Answer<Landed> | { kind: "over" };
/**
 * Sends a waybill's money back to the shipper: a withdrawal before pickup, or a refund after a deadline. It reads the
 * waybill first, so a call that landed unheard is never sent a second time. early is when the money can come back,
 * read again after the contract said it was too soon.
 */
export async function takeBack(
  chain: Office["chain"],
  payer: Seat["signer"],
  id: string,
): Promise<{ answer: Returned; early?: number }> {
  const read = await chain.read([id]);
  if (read.kind !== "ok") return { answer: read };
  const state = read.value[0]?.state;
  if (state === "Refunded" || state === "Cold" || state === "Warm") return { answer: { kind: "over" } };
  const answer = await chain.send({ kind: "refund", id }, { payer, signers: [] });
  if (answer.kind !== "refused" || answer.code !== 306) return { answer };
  const again = await chain.read([id]);
  const now = again.kind === "ok" ? again.value[0] : null;
  if (now?.state === "Moving") return { answer, early: Number(now.terms.deliver_by) };
  if (now?.state === "Delivered") return { answer, early: now.delivered_at + now.terms.prove_secs };
  return { answer };
}
/** What to say after takeBack. trip is the trip as the page showed it when the button was pressed. */
export function returnedWords(
  { answer, early }: Awaited<ReturnType<typeof takeBack>>,
  trip: Trip,
  who: string,
  money: bigint,
): string {
  if (answer.kind === "ok")
    return `Done as ${who}: ${xlm(money)} XLM is back from trip ${trip.position}.`;
  if (answer.kind === "over") return "Somebody already returned it.";
  if (answer.kind === "refused" && answer.code === 304) return "Somebody already returned it.";
  if (answer.kind === "refused" && answer.code === 306) {
    if (trip.status === "open")
      return `Too late to replace. The pickup landed first, so trip ${trip.position} has started.`;
    return early
      ? `${answerWords(answer, early)} Nothing moved.`
      : "The contract answered Early. Nothing moved.";
  }
  return answerWords(answer);
}

/** What to say after a lock. trips are the ones the press was for, and left are those still not locked. */
export function lockedWords(
  answer: Answer<unknown>,
  trips: readonly Trip[],
  left: readonly Trip[],
  who: string,
): string {
  if (answer.kind === "ok" && left.length === 0) {
    const money = xlm(trips.reduce((sum, t) => sum + tripTotal(t), 0n));
    return `Done as ${who}: ${money} XLM locked in ${plural(trips.length, "waybill")}.`;
  }
  const first = left[0] ?? trips[0];
  if (answer.kind === "refused" && answer.code === 302)
    return `Trip ${first?.position} was already locked.`;
  if (answer.kind === "refused" && answer.code === 301)
    return `The contract did not accept these terms. This is our mistake, not yours. Nothing was locked for trip ${first?.position}.`;
  if (answer.kind === "ok")
    return `Trip ${first?.position} is not on the ledger yet. Sending the same terms again is safe.`;
  return answerWords(answer);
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
/** Plans a trip again: a new try when the last one was refunded, or new terms for one that was never locked. */
export async function planAgain(office: Office, shipment: Shipment, trip: Trip, to: Again) {
  const { carrier, ...terms } = to;
  // A company that cannot be made must not leave the trip without a carrier.
  if (carrier === "spare") await office.spare?.ready();
  await office.api.saveTrip(shipment.id, trip.position, {
    attempt: trip.status === "refunded" ? trip.attempt + 1 : trip.attempt,
    terms,
    newCarrier: carrier !== "same",
    giver: "stop",
  });
  if (carrier === "spare") await seatSpare(office, shipment.id, trip.position);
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
