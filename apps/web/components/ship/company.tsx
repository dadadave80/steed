"use client";

import type { Company, Ledger, Shipment, Terms } from "@steed/sdk/shipment-wire";
import type { Chain } from "@steed/sdk/waybill-types";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { type Seat, type ShipApi, ShipFault } from "../../lib/ship/types";
import { clock } from "../../lib/ship/words";

/** What the carrier's and the stop's screens need from the browser: the companies it holds and how each one asks. */
export type Session = {
  seats: Seat[];
  /** The company in the seat. */
  me: Seat | null;
  api(seat: Seat): ShipApi;
  time: Chain["time"];
  /** What an invitation says. It needs no company. */
  preview: ShipApi["preview"];
  /** A company to accept an invitation with. */
  join(how: "wallet" | "key"): Promise<Seat>;
};

async function fakeSession(
  { fakePlay, fakeSigner, pageWorld }: typeof import("../../lib/ship/fake"),
  kind: "carrier" | "stop",
): Promise<Session> {
  const world = await pageWorld();
  // The browser run and the screenshots move the fake ledger on from here.
  Object.assign(window, { steedShip: { ...world, play: () => fakePlay(world, world.id) } });
  const asked = Number(new URLSearchParams(location.search).get("seat"));
  const n = asked || (kind === "carrier" ? 2 : 6);
  return {
    seats: world.seats,
    me: world.seats.find((seat) => seat.n === n) ?? null,
    api: (seat) => world.api.as(seat.signer.address),
    time: () => world.chain.time(),
    preview: (token) => world.api.as("").preview(token),
    async join() {
      const seed = Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) =>
        b.toString(16).padStart(2, "0"),
      ).join("");
      return {
        n: 9,
        name: "New company",
        short: "New company",
        what: "Company",
        signer: fakeSigner(seed),
      };
    },
  };
}

type Role = "receiver" | "giver";

/** A report is signed by one side of a trip, and a report cannot be taken back. So the link names the side. */
export const reportHref = (id: string, position: number, as: Role, refused = false) =>
  `/shipments/${id}/trips/${position}/report?${refused ? "refused&" : ""}as=${as}`;

/** A link that names no side leaves it to the company in the seat. */
export function reportQuery(search: string): { roles: Role[]; refused: boolean } {
  const query = new URLSearchParams(search);
  const as = query.get("as");
  return {
    roles: as === "receiver" || as === "giver" ? [as] : ["receiver", "giver"],
    refused: query.has("refused"),
  };
}

/** undefined while it loads, null when no company is signed in. */
export function useSession(kind: "carrier" | "stop" = "stop") {
  const [session, setSession] = useState<Session | null>();
  useEffect(() => {
    // Only a fake build loads the fake. The test is written out here so every other build drops the import.
    if (process.env.NEXT_PUBLIC_STEED_SHIP_FAKE === "1")
      import("../../lib/ship/fake").then((fake) => fakeSession(fake, kind)).then(setSession);
    else setSession(null);
  }, [kind]);
  return session;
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
  return Promise.all(shipments.map(({ id }) => api.get(id)));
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
) {
  const seats = session.me
    ? [session.me, ...session.seats.filter((seat) => seat !== session.me)]
    : session.seats;
  for (const seat of seats) {
    const shipment = await session
      .api(seat)
      .get(id)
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
  const read = useCallback(
    () => tripFor(session!, id, position, which!.split(",") as Role[]),
    [session, id, position, which],
  );
  const { data, fault, reload } = useRead(session && which ? read : null, 5000);
  return { session, data, fault, reload };
}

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

/** The slip's two lines for who is acting, and the carrier's short name where this browser knows it. */
export const whoYouAre = (seat: Seat) => `You are ${seat.name}, the ${seat.what.toLowerCase()}.`;
export const shortName = (session: Session, carrier: Company | null) =>
  session.seats.find((seat) => seat.signer.address === carrier?.address)?.short ??
  carrier?.name ??
  "the carrier";
