"use client";

import type { Shipment } from "@steed/sdk/shipment-wire";
import Link from "next/link";
// The pieces the shipper's four screens share.
import { type ReactNode, useEffect, useState } from "react";
import { screenOf } from "../../lib/ship/acting";
import { noOffice, type Office, type Sorry, sorryWords } from "../../lib/ship/office";
import { CLOSED } from "../../lib/ship/private/words";
import { SIGN_IN } from "../../lib/ship/sign-in-types";
import { ShipFault } from "../../lib/ship/types";
import { KeptOrders } from "./forget";
import { useShipHeader } from "./frame";
import { WayOut } from "./sign-in";
import "./calm.css";

/** Puts the company in the seat, and the shipment on screen, in the header. */
export function useHeader(
  office: Office | null | undefined,
  shipment: Shipment | null,
  silent?: boolean,
) {
  useShipHeader({
    // The header and its menu are about the company, never about an address made for one order.
    seat: office?.me.usual ?? office?.me ?? null,
    seats: office?.seats,
    shipment,
    silent,
    // Another seat reads everything again, so nothing of the last company stays on the page. From the board the
    // company goes to the list that is its own. A shipment stays on screen, as that company sees it.
    onLook: (n) => {
      const next = office?.seats.find((s) => s.n === n);
      const to = location.pathname === "/board" && next ? screenOf(next) : location.pathname;
      location.assign(`${to}?seat=${n}`);
    },
  });
}

/** The layout drawn at once, with grey bars where words will be. */
export function Loading() {
  const [late, setLate] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setLate(true), 4000);
    return () => clearTimeout(timer);
  }, []);
  return (
    <div className="calm" aria-busy="true">
      <div className="words">
        <p className="bone head" />
        <p className="bone" />
        <p className="bone press-bone" />
        <p className="bone row" />
        <p className="bone row" />
        <p role="status" className="fine">
          {late && "Still loading."}
        </p>
      </div>
    </div>
  );
}

export function SorryPage({ fault, who, online, onRetry, children }: SorryProps) {
  const { head, line, go }: Sorry = sorryWords(fault, who, online);
  const other = fault instanceof ShipFault && fault.code === "OTHER_COMPANY";
  return (
    <div className="calm">
      <div className="words alone">
        <h1>{head}</h1>
        {line && <p className="lead">{line}</p>}
        <div className="act">
          {go ? (
            <WayOut className="press main" to={go[1]}>
              {go[0]}
            </WayOut>
          ) : (
            <button type="button" className="press main" onClick={onRetry}>
              {other ? `Load it again as ${who}` : "Try again"}
            </button>
          )}
        </div>
        {children}
      </div>
    </div>
  );
}
type SorryProps = {
  fault: unknown;
  who: string;
  online: boolean;
  onRetry(): void;
  children?: ReactNode;
};

/** What went wrong with a press, in one line of the page. Where only a sign-in helps, its button stands beside. */
export function SorryLine({ fault, who, online }: Omit<SorryProps, "onRetry" | "children">) {
  const { head, line, go } = sorryWords(fault, who, online);
  return (
    <>
      {`${head} ${line}`.trim()}
      {go?.[1] === SIGN_IN && (
        <>
          {" "}
          <WayOut className="link" to={SIGN_IN}>
            {go[0]}
          </WayOut>
        </>
      )}
    </>
  );
}

/** Nobody acts on this page: nobody is signed in, a sign-in ran out, or Steed did not say who is. */
export const SignedOut = () => (
  <SorryPage
    fault={noOffice() ?? new ShipFault(401, "NO_SESSION", "")}
    who=""
    online
    onRetry={() => location.reload()}
  >
    <KeptOrders className="note" />
  </SorryPage>
);

/** A line over what the page already had, when the server or Stellar did not answer the last question. */
export function Stale({ children }: { children: ReactNode }) {
  return (
    <p className="stale" role="status">
      {children}
    </p>
  );
}

/**
 * What the plan, a trip, a handover and a report show of an order that this browser cannot open. The order's own page
 * has its trips and their money.
 */
export const ClosedHere = ({ shipment, seat }: { shipment: Shipment; seat?: number }) => (
  <div className="calm">
    <div className="words alone">
      <h1>{CLOSED.head}</h1>
      <p className="lead">{shipment.role === "shipper" ? CLOSED.shipper : CLOSED.member}</p>
      <div className="act">
        <Link className="press main" href={`/shipments/${shipment.id}${seat ? `?seat=${seat}` : ""}`}>
          {CLOSED.open}
        </Link>
      </div>
    </div>
  </div>
);
