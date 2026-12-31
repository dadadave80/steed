"use client";

import type { Company, Ledger, Shipment, Terms, Trip } from "@steed/sdk/shipment-wire";
import Link from "next/link";
import {
  createContext,
  type FunctionComponent,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { isDemo, SIGN_IN_ENDED, screenOf as screenFor, signInTo, wayBack } from "../../lib/ship/acting";
import { about } from "../../lib/ship/asked";
import { span } from "../../lib/ship/board";
import { faultWords as clientWords, shipApi } from "../../lib/ship/client";
import { owes, type Step, stepOf } from "../../lib/ship/next";
import { seatIn } from "../../lib/ship/private/stop";
import { type Vouched, vouch } from "../../lib/ship/private/vouch";
import { NOT_DELETED } from "../../lib/ship/private/words";
import type { Kind, Session } from "../../lib/ship/session";
import { SIGN_IN } from "../../lib/ship/sign-in-types";
import { forget, StoreFault } from "../../lib/ship/store";
import { eachTurn, useOfTurn, useTurn } from "../../lib/ship/turn";
import { type Seat, type ShipApi, ShipFault } from "../../lib/ship/types";
import { clock, hours } from "../../lib/ship/words";
import { useShipHeader } from "./frame";
import { WayOut } from "./sign-in";
import { nameOf } from "./ticket";

export type { Session };

type Role = "receiver" | "giver";

/** A report is signed by one side of a trip, and a report cannot be taken back. So the link names the side. */
export const reportHref = (id: string, position: number, as: Role, refused = false, seat?: number) =>
  `/shipments/${id}/trips/${position}/report?${refused ? "refused&" : ""}as=${as}${seat ? `&seat=${seat}` : ""}`;

/** A link that names no side leaves it to the company in the seat. */
export function reportQuery(search: string): { roles: Role[]; refused: boolean } {
  const query = new URLSearchParams(search);
  const as = query.get("as");
  return {
    roles: as === "receiver" || as === "giver" ? [as] : ["receiver", "giver"],
    refused: query.has("refused"),
  };
}

/** undefined while it loads, also after a sign-in or a sign-out over the page. null when the page could not load it. */
export function useSession(kind: Kind = "stop") {
  const [session, setSession] = useOfTurn<Session | null>(useTurn());
  useEffect(() => {
    let gone = false;
    const asked = Number(new URLSearchParams(location.search).get("seat"));
    const show = (opened: Session | null) => {
      if (!gone) setSession(opened);
    };
    const lost = () => show(null);
    const file = import("../../lib/ship/session");
    // Only a fake build loads the fake. The test is written out here so every other build drops the import.
    if (process.env.NEXT_PUBLIC_STEED_SHIP_FAKE === "1")
      import("../../lib/ship/fake")
        .then(async (fake) => (await file).fakeSession(fake, kind, asked))
        .then(show, lost);
    else file.then(({ browserSession }) => browserSession(kind, asked)).then(show, lost);
    return () => {
      gone = true;
    };
  }, [kind, setSession]);
  return session;
}

/**
 * The screen a company starts on when it is chosen in the seat menu. The seat in the address makes it the acting
 * company, and from then on every plain link shows it.
 */
export const screenOf = (seat: Pick<Seat, "n" | "name">) => `${screenFor(seat)}?seat=${seat.n}`;

/** Who is next and the one button, over a list or in place of an empty one. */
export function NextLine({ step, button = "press main" }: { step: Step; button?: string }) {
  return (
    <div className="nextstep" role="status">
      <p>{step.line}</p>
      {step.press && (
        <Link className={button} href={step.press.href}>
          {step.press.label}
        </Link>
      )}
    </div>
  );
}
/** The link a stranger reads, as a path on this site. Its code is loaded only when a shipment has ended. */
export async function sharedPath(shipment: Shipment): Promise<string | null> {
  const { shareLink } = await import("./shipment");
  return shareLink(shipment, "");
}
/**
 * What is next in the demo, for a company that has nothing to do itself. This browser holds the demo's shipper, and
 * only the shipper's answer has every trip. A person's own company gets no step here: a carrier's or a stop's answer
 * holds its own trips only, and a step read from that would be a guess.
 */
export function useStep(seats: Seat[] | undefined, me: Seat | null | undefined): Step | null {
  const shipper = me && isDemo(me) ? seats?.find((s) => s.n === 1 && isDemo(s)) : undefined;
  const read = useCallback(async () => {
    const api = shipApi(shipper!);
    const { shipments, ledger } = await api.list();
    const [newest, ...older] = shipments.filter((s) => s.role === "shipper");
    // The pages of an order that cannot be opened here have no step to be sent to.
    if (!newest || newest.privacy === "closed") return null;
    // The same choice as the board's: the newest shipment, and an older one only when it has money to return. The
    // list's own trips say that, so no other shipment is read whole.
    const owing = older.find((s) => owes(s.trips, ledger.at ?? 0));
    const whole = await Promise.all(
      [newest, ...(owing ? [owing] : [])].map(async ({ id }) => about(id, await api.get(id))),
    );
    const now = whole[0]?.ledger.at ?? ledger.at ?? 0;
    const end = stepOf(whole, now, "", []);
    const shared = end && !end.next.who ? await sharedPath(end.shipment).catch(() => null) : null;
    return stepOf(whole, now, me!.signer.address, seats!, () => shared);
  }, [seats, shipper, me]);
  const { data } = useRead(shipper ? read : null, 10_000);
  if (!data?.next || !me) return null;
  return { line: data.line, press: data.press, mine: data.mine };
}

const EVERY_SEAT: Seat["n"][] = [1, 2, 3, 4, 5, 6, 7, 8, 9];
/**
 * Closes the page's client, signs all nine seats out, and deletes the keys once all of them are. The page's own list
 * of companies can be old, so it only gives the names, and one last item stands for any seat it does not know. Answers
 * the ones that may still be signed in, and then nothing is deleted. "kept": every one is signed out, and the browser
 * would not let something go, so nothing may be called deleted.
 */
export async function leave(
  { seats, close, signOut }: Pick<Session, "seats" | "close" | "signOut">,
  wipe: () => boolean = forget,
): Promise<string[] | "kept"> {
  close();
  const open = new Set<Seat["n"]>();
  await Promise.all(EVERY_SEAT.map((n) => signOut(n).catch(() => open.add(n))));
  const left = seats.flatMap((seat) => (open.delete(seat.n) ? [seat.name] : []));
  if (open.size) left.push("any other company signed in here");
  return !left.length && !wipe() ? "kept" : left;
}

/** The client of this page is closed, so a link has to load its page anew and not only show it. */
export function afresh(press: MouseEvent, go: (href: string) => void) {
  const link = (press.target as Element | null)?.closest<HTMLAnchorElement>("a[href]");
  const elsewhere = press.button || press.metaKey || press.ctrlKey || press.shiftKey || press.altKey;
  if (!link || link.target || elsewhere) return;
  press.preventDefault();
  go(link.href);
}

/** left: undefined while the server is being asked. */
export function ForgetView({
  left,
  onRetry,
  onDelete,
  onKeep,
}: {
  left: string[] | "kept" | undefined;
  onRetry(): void;
  onDelete(): void;
  onKeep(): void;
}) {
  return (
    <div className="notice" aria-busy={!left}>
      <div role="status">
        {left === "kept" ? (
          <>
            <h1>{NOT_DELETED[0]}</h1>
            <p>{NOT_DELETED[1]}</p>
          </>
        ) : left ? (
          <>
            <h1>Not every company is signed out.</h1>
            <p>
              Steed did not confirm it for {left.join(", ")}. Nothing was deleted. The keys are still in
              this browser.
            </p>
            <p>If you delete the keys now, a sign-in that is still open ends within an hour.</p>
          </>
        ) : (
          <h1>Signing your companies out.</h1>
        )}
      </div>
      {left && (
        <div className="ways">
          {/* After a refused removal everyone is signed out, or was not asked to be. Only the deleting is left. */}
          <button type="button" className="press main" onClick={left === "kept" ? onDelete : onRetry}>
            Try again
          </button>
          {left !== "kept" && (
            <>
              <button type="button" className="press" onClick={onDelete}>
                Delete the keys anyway
              </button>
              <button type="button" className="press" onClick={onKeep}>
                Keep them
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}

function Forgetting({ session }: { session: Session }) {
  const [left, setLeft] = useState<string[] | "kept">();
  const home = () => location.assign("/");
  const run = useCallback(async () => {
    setLeft(undefined);
    const still = await leave(session);
    if (still === "kept" || still.length) setLeft(still);
    else location.assign("/");
  }, [session]);
  useEffect(() => {
    run();
  }, [run]);
  useEffect(() => {
    const here = location.href;
    const press = (event: MouseEvent) => afresh(event, (href) => location.assign(href));
    addEventListener("click", press, true);
    return () => {
      removeEventListener("click", press, true);
      // The back button showed another page in this same document.
      if (location.href !== here) location.reload();
    };
  }, []);
  return (
    <ForgetView
      left={left}
      onRetry={run}
      onDelete={() => {
        if (forget()) home();
        else setLeft("kept");
      }}
      // A fresh page signs the companies in again by itself.
      onKeep={() => location.reload()}
    />
  );
}

const Forget = createContext<(session: Session) => void>(() => {});
/**
 * A page whose seat menu can forget the companies. The page goes away first, so none of its reads signs one in again.
 * It starts anew after each sign-in and sign-out, unless it keeps by itself what is not the company's.
 */
export function forgettable<P extends object>(Screen: FunctionComponent<P>, keeps = false) {
  const Page = keeps ? Screen : eachTurn(Screen);
  return function Forgettable(props: P) {
    const [session, setSession] = useState<Session>();
    return session ? (
      <Forgetting session={session} />
    ) : (
      <Forget value={setSession}>
        <Page {...props} />
      </Forget>
    );
  };
}

/** Puts the company that acts, and the shipment on screen, in the header. */
export function useSeatHeader(
  session: Session | null | undefined,
  seat: Seat | null | undefined,
  shipment?: Shipment,
  silent?: boolean,
) {
  const start = useContext(Forget);
  useShipHeader({
    // The header and its menu are about the company, never about an address made for one order.
    seat: seat?.usual ?? seat ?? null,
    seats: session?.seats,
    shipment,
    silent: silent ?? shipment?.ledger.stale,
    // Another seat reads everything again, so nothing of the last company stays on the page.
    onLook: (n) => {
      const next = session?.seats.find((s) => s.n === n);
      if (next) location.assign(screenOf(next));
    },
    onForget: () => {
      if (session) start(session);
    },
  });
}

/** What a page shows when there is no company to act as. */
export function NoCompany({ session }: { session: Session | null }) {
  return session && !session.fault ? (
    <SignedOut />
  ) : (
    <Fault fault={session?.fault} name="" onRetry={() => location.reload()} />
  );
}

/** Says of each read, when it ends, whether it may be shown: not if one asked after it already was, or was dropped. */
export function newestOnly() {
  let asked = 0;
  let shown = 0;
  return {
    ask() {
      const mine = ++asked;
      return () => {
        if (mine <= shown) return false;
        shown = mine;
        return true;
      };
    },
    drop() {
      shown = asked;
    },
  };
}

/**
 * How often a list is read again. Each shipment on it is one request, so a long list waits longer: about one request a
 * second, and never more often than every 10 seconds.
 */
export const pace = (shipments: unknown[] | undefined) =>
  Math.max(10_000, (shipments?.length ?? 0) * 1000);

/**
 * Reads from the Steed server now and then again and again. A failed read keeps what was already there. Another read,
 * for another company or another trip, starts with nothing: what the last one found belongs to it alone.
 */
export function useRead<T>(
  read: (() => Promise<T>) | null,
  every: number | ((data: T | undefined) => number),
) {
  const [found, setFound] = useState<{ read: unknown; data?: T; fault?: unknown }>();
  const [reads] = useState(newestOnly);
  const reload = useCallback(async () => {
    if (!read) return;
    const latest = reads.ask();
    try {
      const data = await read();
      if (latest()) setFound({ read, data });
    } catch (fault) {
      if (latest()) setFound((last) => (last?.read === read ? { ...last, fault } : { read, fault }));
    }
  }, [read, reads]);
  const { data, fault } = found && found.read === read ? found : { data: undefined, fault: undefined };
  const wait = typeof every === "function" ? every(data) : every;
  useEffect(() => {
    reload();
    // What was asked for before belongs to another question.
    return reads.drop;
  }, [reload, reads]);
  useEffect(() => {
    const timer = setInterval(reload, wait);
    return () => clearInterval(timer);
  }, [reload, wait]);
  return { data, fault, reload };
}

/** Every shipment this company is part of, each as it may see it. */
export async function allShipments(api: ShipApi): Promise<Shipment[]> {
  const { shipments } = await api.list();
  return Promise.all(shipments.map(async ({ id }) => about(id, await api.get(id))));
}

export function Loading() {
  const [late, setLate] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setLate(true), 4000);
    return () => clearTimeout(timer);
  }, []);
  return (
    <div className="notice" aria-busy="true">
      <i />
      <i />
      <i />
      <p role="status">{late ? "Still loading." : <span className="heard">Loading</span>}</p>
    </div>
  );
}

function faultWords(fault: unknown, name: string): [string, string, [string, string]?] {
  if (fault instanceof StoreFault) return [fault.message, "Nothing was sent."];
  const status = fault instanceof ShipFault ? fault.status : 0;
  if (status === 401)
    return [
      fault instanceof ShipFault && fault.code === SIGN_IN_ENDED ? fault.message : signInTo(),
      "",
      ["Sign in", SIGN_IN],
    ];
  if (status === 403) {
    // The client knows which of the causes it was: this page's web address, or a sign-in that another tab replaced.
    const [head, line] = clientWords(fault);
    return [head, line, ["Sign in", SIGN_IN]];
  }
  if (status === 404)
    return [
      `There is no shipment here for ${name}.`,
      "It may belong to another company, or it may not exist. Steed gives the same answer for both.",
      wayBack(),
    ];
  if (fault instanceof ShipFault && fault.code === "PENDING_CHAIN")
    return ["Stellar did not answer, so nothing was changed.", ""];
  if (fault instanceof ShipFault && ["OTHER_SHIPMENT", "OTHER_COMPANY"].includes(fault.code))
    return [fault.message, ""];
  return [
    "Steed is not answering.",
    "Money and proofs are on Stellar and are not affected. A shared link still checks.",
  ];
}

export function Fault({ fault, name, onRetry }: { fault: unknown; name: string; onRetry?(): void }) {
  const [head, line, link] = faultWords(fault, name);
  return (
    <div className="notice">
      <h1>{head}</h1>
      {line && <p>{line}</p>}
      {link ? (
        <WayOut className="press main" to={link[1]}>
          {link[0]}
        </WayOut>
      ) : (
        onRetry && (
          <button type="button" className="press main" onClick={onRetry}>
            Try again
          </button>
        )
      )}
    </div>
  );
}

export const SignedOut = () => <Fault fault={new ShipFault(401, "NO_SESSION", "")} name="" />;

/** The goods of an order on one line: "400 doses". With more than one line the numbers are added up. */
export function counted({ goods }: Pick<Shipment, "goods">) {
  const total = goods.reduce((sum, line) => sum + line.quantity, 0);
  return { total, unit: goods[0]?.unit ?? "" };
}

/** A plan's deadlines are seconds after the lock. A locked trip's are ledger times. */
export function deadlines({ pickupBy, deliverBy }: Terms, now: number) {
  return pickupBy < 1_000_000_000
    ? `Pick up within ${span(pickupBy)} of the lock. Deliver within ${span(deliverBy)}.`
    : `Pick up by ${clock(pickupBy, now)}. Deliver by ${clock(deliverBy, now)}.`;
}

/**
 * The trip as one of its stops sees it. The company in the seat is asked first, then the others this browser holds.
 * A company that is not one of the two is told what a stranger is told.
 */
export async function tripFor(
  session: Session,
  id: string,
  position: number,
  roles: readonly ("receiver" | "giver")[],
  first = session.me,
) {
  // A seat found in an earlier round can be a company as it signs in this order. That company is not asked twice.
  const seats = first
    ? [first, ...session.seats.filter((seat) => seat !== (first.usual ?? first))]
    : session.seats;
  if (!seats.length) throw session.fault ?? new ShipFault(401, "NO_SESSION", "");
  for (const seat of seats) {
    const shipment = await session
      .api(seat)
      .get(id)
      .then((answer) => about(id, answer))
      .catch((error: unknown) => {
        if (error instanceof ShipFault && error.status === 404) return null;
        throw error;
      });
    const trip = shipment?.trips.find((t) => t.live && t.position === position);
    // A stop of a private order can sign with an address made for it. What signs is what the trip names.
    const acting = seatIn(seat, id);
    // A device that cannot open the order cannot know that address. The server says it, and that page signs nothing.
    const me = shipment?.privacy === "closed" ? shipment.me : acting.signer.address;
    if (shipment && trip && roles.some((role) => trip[role]?.address === me))
      return { seat: acting, shipment, trip };
  }
  throw new ShipFault(404, "NOT_FOUND", "There is no shipment here for this company.");
}

/** roles: undefined while the page does not know them yet. Nothing is read until it does. */
export function useTrip(id: string, position: number, roles: readonly Role[] | undefined) {
  const session = useSession("stop");
  const which = roles?.join();
  const read = useMemo(() => {
    // The company that was on this trip is asked first the next time, so the others are not asked every five seconds.
    let found: Seat | undefined;
    return async () => {
      const answer = await tripFor(session!, id, position, which!.split(",") as Role[], found);
      found = answer.seat;
      return answer;
    };
  }, [session, id, position, which]);
  const { data, fault, reload } = useRead(session && which ? read : null, 5000);
  return { session, data, fault, reload };
}

type Place = { slot: string; company: Company };
/** An answer about a made address is an answer about every value that was checked, and about no other. */
export const vouchedAs = (slot: string, { address, usual, name, statement }: Company) =>
  JSON.stringify([slot, address, usual, name, statement]);
/** What the check says about each made address. places: new after each read, and vouch remembers a yes for a minute. */
export function useVouched(ref: string, places: readonly Place[]) {
  const [said, setSaid] = useState<ReadonlyMap<string, Vouched["kind"]>>(() => new Map());
  const check = useRef<ReturnType<typeof checker> | null>(null);
  check.current ??= checker((as, kind) =>
    setSaid((last) => {
      if (last.get(as) === kind) return last;
      const next = new Map(last);
      if (kind) next.set(as, kind);
      else next.delete(as);
      return next;
    }),
  );
  useEffect(() => check.current?.look(ref, places), [ref, places]);
  return [said, () => check.current?.again(ref, places)] as const;
}

/** A silent Stellar is asked again after this long (ms). */
const QUIET_MS = 15_000;
/**
 * Asks about each made address once, however often the page reads the same company again. Silence alone is asked again:
 * after a while, or at once when the person says so. told with no answer means that it is being asked once more.
 */
export function checker(told: (as: string, kind?: Vouched["kind"]) => void) {
  const due = new Map<string, number>();
  const keyOf = (ref: string, { slot, company }: Place) => {
    const as = vouchedAs(slot, company);
    return [as, `${ref} ${as}`] as const;
  };
  function look(ref: string, places: readonly Place[], now = Date.now()) {
    for (const place of places) {
      const [as, key] = keyOf(ref, place);
      if (now < (due.get(key) ?? 0)) continue;
      due.set(key, Number.POSITIVE_INFINITY);
      const heard = (kind: Vouched["kind"]) => {
        if (kind === "silent") due.set(key, now + QUIET_MS);
        told(as, kind);
      };
      void vouch(ref, [place]).then(
        ({ kind }) => heard(kind),
        // A check that broke is no answer.
        () => heard("silent"),
      );
    }
  }
  return {
    look,
    again(ref: string, places: readonly Place[], now = Date.now()) {
      for (const place of places) {
        const [as, key] = keyOf(ref, place);
        // Only what Stellar did not answer has a time to be asked again.
        if (!Number.isFinite(due.get(key) ?? Number.NaN)) continue;
        due.delete(key);
        told(as);
      }
      look(ref, places, now);
    },
  };
}

/**
 * The trips for the desk. The play holds every trip this browser may see, but it reads the ledger in its own time. So
 * what this page has just read stands in for the trips it shows, and for all of them until the play has loaded.
 */
export const tripsNow = (play: Shipment, page: Shipment): Trip[] =>
  play.id !== page.id
    ? page.trips
    : play.trips.map(
        (t) => page.trips.find((p) => p.position === t.position && p.attempt === t.attempt) ?? t,
      );

/** Two presses can arrive before the next render. Only this stops the second one. */
export function single() {
  let busy = false;
  return async (send: () => Promise<void>) => {
    if (busy) return;
    busy = true;
    try {
      await send();
    } finally {
      busy = false;
    }
  };
}

/** Why nothing was sent stands above the form. On a phone the button is far below it, so the page goes to the words. */
export function useSeen(words: string) {
  const line = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (words) line.current?.scrollIntoView({ block: "nearest" });
  }, [words]);
  return line;
}

/** What a page with a send button says when what it shows may be old. */
export function Standing({ online, ledger }: { online: boolean; ledger: Ledger }) {
  if (online && !ledger.stale) return null;
  // No ledger time: Stellar has said nothing yet, so there is no time to name.
  const at = ledger.at === null ? null : hours(ledger.at);
  return (
    <p className="stale">
      {online
        ? `Stellar is slow to answer.${at ? ` This is what we saw at ${at}.` : ""}`
        : `You are offline. Nothing is sent while you are.${at ? ` This is what the page had at ${at}.` : ""}`}
    </p>
  );
}

export function useOnline() {
  const [online, setOnline] = useState(true);
  useEffect(() => {
    const see = () => setOnline(navigator.onLine);
    see();
    addEventListener("online", see);
    addEventListener("offline", see);
    return () => {
      removeEventListener("online", see);
      removeEventListener("offline", see);
    };
  }, []);
  return online;
}

/** A company's own name, or its short address when it gave none. nobody: what to say when the place is empty. */
export const called = (company: Company | null, nobody: string) => (company ? nameOf(company) : nobody);

/** The slip's two lines for who is acting, and the carrier's short name where this browser knows it. */
export function whoYouAre(seat: Seat, trip: Pick<Trip, "receiver" | "giver">) {
  const is = (company: Company | null) => company?.address === seat.signer.address;
  // The demo's companies have a trade that says it. A person's own company is told its part in this trip.
  const part =
    isDemo(seat) || !(is(trip.receiver) || is(trip.giver))
      ? seat.what.toLowerCase()
      : is(trip.receiver)
        ? "receiver"
        : "stop that hands the box on";
  return `You are ${seat.name}, the ${part}.`;
}
export const shortName = (session: Session, carrier: Company | null) =>
  session.seats.find((seat) => seat.signer.address === carrier?.address)?.short ??
  called(carrier, "the carrier");
