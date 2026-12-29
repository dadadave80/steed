"use client";

import type { Shipment, Terms } from "@steed/sdk/shipment-wire";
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

/** Reads from the Steed server now and every 10 seconds. A failed read keeps what was already there. */
export function useRead<T>(read: (() => Promise<T>) | null) {
  const [data, setData] = useState<T>();
  const [fault, setFault] = useState<unknown>();
  const reload = useCallback(async () => {
    if (!read) return;
    try {
      setData(await read());
      setFault(undefined);
    } catch (error) {
      setFault(error);
    }
  }, [read]);
  useEffect(() => {
    reload();
    const timer = setInterval(reload, 10_000);
    return () => clearInterval(timer);
  }, [reload]);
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
