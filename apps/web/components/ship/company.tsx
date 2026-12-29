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
import { about } from "../../lib/ship/asked";
import type { Kind, Session } from "../../lib/ship/session";
import { forget } from "../../lib/ship/store";
import { type Seat, type ShipApi, ShipFault } from "../../lib/ship/types";
import { clock } from "../../lib/ship/words";
import { useShipHeader } from "./frame";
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

/** undefined while it loads, null when the page could not load it. */
export function useSession(kind: Kind = "stop") {
  const [session, setSession] = useState<Session | null>();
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
  }, [kind]);
  return session;
}

/** The screen a company starts on when it is chosen in the seat menu. */
export const screenOf = (n: Seat["n"]) =>
  `${n === 1 ? "/board" : n >= 5 && n <= 8 ? "/arrivals" : "/work"}?seat=${n}`;

const EVERY_SEAT: Seat["n"][] = [1, 2, 3, 4, 5, 6, 7, 8, 9];
/**
 * Closes the page's client, signs all nine seats out, and deletes the keys once all of them are. The page's own list
 * of companies can be old, so it only gives the names. Answers the ones that may still be signed in, and then nothing
 * is deleted.
 */
export async function leave({
  seats,
  close,
  signOut,
}: Pick<Session, "seats" | "close" | "signOut">): Promise<string[]> {
  close();
  const seatName = (n: Seat["n"]) =>
    seats.find((seat) => seat.n === n)?.name ??
    (n === 9 ? "seat 9, if a wallet is signed in" : `seat ${n}`);
  const still = await Promise.all(
    EVERY_SEAT.map((n) =>
      signOut(n).then(
        () => [],
        () => [seatName(n)],
      ),
    ),
  );
  const left = still.flat();
  if (!left.length) forget();
  return left;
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
  left: string[] | undefined;
  onRetry(): void;
  onDelete(): void;
  onKeep(): void;
}) {
  return (
    <div className="notice" aria-busy={!left}>
      <div role="status">
        {left ? (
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
          <button type="button" className="go" onClick={onRetry}>
            Try again
          </button>
          <button type="button" className="go quiet" onClick={onDelete}>
            Delete the keys anyway
          </button>
          <button type="button" className="go quiet" onClick={onKeep}>
            Keep them
          </button>
        </div>
      )}
    </div>
  );
}

function Forgetting({ session }: { session: Session }) {
  const [left, setLeft] = useState<string[]>();
  const home = () => location.assign("/");
  const run = useCallback(async () => {
    setLeft(undefined);
    const still = await leave(session);
    if (still.length) setLeft(still);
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
        forget();
        home();
      }}
      // A fresh page signs the companies in again by itself.
      onKeep={() => location.reload()}
    />
  );
}

const Forget = createContext<(session: Session) => void>(() => {});
/** A page whose seat menu can forget the companies. The page goes away first, so none of its reads signs one in again. */
export function forgettable<P extends object>(Page: FunctionComponent<P>) {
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
    seat: seat ?? null,
    seats: session?.seats,
    shipment,
    silent: silent ?? shipment?.ledger.stale,
    // Another seat reads everything again, so nothing of the last company stays on the page.
    onLook: (n) => location.assign(screenOf(n)),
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

/** Reads from the Steed server now and then again and again. A failed read keeps what was already there. */
export function useRead<T>(
  read: (() => Promise<T>) | null,
  every: number | ((data: T | undefined) => number),
) {
  const [data, setData] = useState<T>();
  const [fault, setFault] = useState<unknown>();
  const [reads] = useState(newestOnly);
  const reload = useCallback(async () => {
    if (!read) return;
    const latest = reads.ask();
    try {
      const value = await read();
      if (!latest()) return;
      setData(value);
      setFault(undefined);
    } catch (error) {
      if (latest()) setFault(error);
    }
  }, [read, reads]);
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
  const status = fault instanceof ShipFault ? fault.status : 0;
  if (status === 401) return ["Sign in to see this.", "", ["Sign in", "/start"]];
  if (status === 403)
    return [
      "This account cannot act as a company.",
      "A company is a Stellar address that starts with G. Connect a wallet, or start without one.",
      ["Start without a wallet", "/start"],
    ];
  if (status === 404)
    return [
      `There is no shipment here for ${name}.`,
      "It may belong to another company, or it may not exist. Steed gives the same answer for both.",
      ["Go to your work", "/work"],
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
        <Link className="go" href={link[1]}>
          {link[0]}
        </Link>
      ) : (
        onRetry && (
          <button type="button" className="go" onClick={onRetry}>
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
export function deadlines({ pickupBy, deliverBy }: Terms) {
  return pickupBy < 1_000_000_000
    ? `Pick up within ${pickupBy / 60} minutes of the lock. Deliver within ${deliverBy / 60} minutes.`
    : `Pick up by ${clock(pickupBy)}. Deliver by ${clock(deliverBy)}.`;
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
  const seats = first ? [first, ...session.seats.filter((seat) => seat !== first)] : session.seats;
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
    if (shipment && trip && roles.some((role) => trip[role]?.address === seat.signer.address))
      return { seat, shipment, trip };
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
  const at = ledger.at === null ? null : clock(ledger.at);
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
export const whoYouAre = (seat: Seat) => `You are ${seat.name}, the ${seat.what.toLowerCase()}.`;
export const shortName = (session: Session, carrier: Company | null) =>
  session.seats.find((seat) => seat.signer.address === carrier?.address)?.short ??
  called(carrier, "the carrier");
