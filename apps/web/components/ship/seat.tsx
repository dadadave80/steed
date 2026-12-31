"use client";

import { moneyOf } from "@steed/sdk/shipment";
import type { Shipment } from "@steed/sdk/shipment-wire";
import { ChevronDown } from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { isDemo } from "../../lib/ship/acting";
import { browserShelf } from "../../lib/ship/private/book";
import { seatIn } from "../../lib/ship/private/stop";
import { FORGETS } from "../../lib/ship/private/words";
import { RELEASE } from "../../lib/ship/release";
import type { Seat } from "../../lib/ship/types";
import { TEST_MONEY, xlm } from "../../lib/ship/words";
import { Balance, useBalance, useOwn, useSignIn } from "./sign-in";
import type { Opening } from "./sign-in-flow";
import { ThemeChoice } from "./theme-choice";
import { LEAST_SECS, nameOf } from "./ticket";

export type Role = "shipper" | "carrier" | "stop";
export type Part = { role?: Role; part: string; can: string };
const idle = ["Nothing to do yet", "Nothing left to do", "Not in this shipment"];

/** What a company is in this shipment, and what it can do now. Every deadline is judged by the ledger's time. */
export function partOf(shipment: Shipment, seat: Seat): Part {
  // A stop of a private order can be on it with an address made for it.
  const me = seatIn(seat, shipment.id).signer.address;
  const live = shipment.trips.filter((t) => t.live);
  const mine = live.filter((t) => t.carrier?.address === me);
  const stop = shipment.stops.find((s) => s.company?.address === me);
  const role: Role | undefined =
    shipment.shipper.address === me ? "shipper" : mine.length ? "carrier" : stop && "stop";
  const part =
    role === "shipper"
      ? "Shipper"
      : role === "carrier"
        ? `Carrier of ${mine.length > 1 ? "trips" : "trip"} ${mine.map((t) => t.position).join(" and ")}`
        : seat.what || (stop ? `Stop ${stop.position + 1}` : "");
  if (!role) return { part, can: "Not in this shipment" };

  let late = 0n;
  let can = "";
  for (const t of live) {
    const now = t.seenAt ?? 0;
    const is = (company: { address: string } | null) => company?.address === me;
    const before = live.find((x) => x.position === t.position - 1);
    if (t.status === "open") {
      if (now >= t.terms.pickupBy) late += moneyOf([t]).locked;
      else if ((!before || before.deliveredAt !== null) && (is(t.carrier) || is(t.giver)))
        can ||= "Can sign the pickup";
    } else if (t.status === "moving") {
      const left = LEAST_SECS - (now - (t.pickedAt ?? now));
      if (now >= t.terms.deliverBy) late += moneyOf([t]).locked;
      else if (is(t.carrier)) can ||= "Has the box";
      else if (is(t.receiver)) can ||= `Can sign for the box${left > 0 ? ` in ${left} s` : ""}`;
    } else if (t.status === "delivered") {
      if (now >= (t.deliveredAt ?? 0) + t.terms.proveSecs) late += moneyOf([t]).locked;
      else if (is(t.carrier)) can ||= "Can file the proof";
    }
  }
  if (role === "shipper")
    can =
      late > 0n
        ? `Can return ${xlm(late)} XLM`
        : live.some((t) => t.status === "planned")
          ? "Can lock the money"
          : "Can watch the shipment";
  const over = live.every((t) => ["cold", "warm", "refunded"].includes(t.status));
  return { role, part, can: can || (over ? "Nothing left to do" : "Nothing to do yet") };
}

/** The part of a company the answer speaks for. A member's answer leaves the other companies out, so it says nothing of them. */
const partIn = (shipment: Shipment | null | undefined, seat: Seat): Part | null =>
  shipment && (shipment.role === "shipper" || shipment.me === seatIn(seat, shipment.id).signer.address)
    ? partOf(shipment, seat)
    : null;

/** Whether this browser keeps a private order that this company wrote, or a place it holds in one. */
export function keptHere(address: string, book = browserShelf.book()) {
  return (
    Object.values(book.written).some((order) => order.company === address) ||
    Object.values(book.taken).some((places) => places.some((place) => place.company === address))
  );
}

/** Up, Down and Escape in the seat menu. Enter is the row's own click. */
export function seatKeys(
  event: { key: string; preventDefault(): void },
  rows: readonly { focus(): void }[],
  on: number,
  close: () => void,
) {
  const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
  if (step)
    rows[on < 0 && step < 0 ? rows.length - 1 : (on + step + rows.length) % rows.length]?.focus();
  else if (event.key === "Escape") close();
  else return;
  event.preventDefault();
}

/** The menu opens on the company you are now, and a question asked before is gone. */
export function seatsToggled(
  event: { newState?: string },
  rows: readonly { focus(options?: FocusOptions): void; hasAttribute(name: string): boolean }[],
  clear: () => void,
) {
  clear();
  if (event.newState !== "open") return;
  (rows.find((row) => row.hasAttribute("aria-current")) ?? rows[0])?.focus({ preventScroll: true });
}

type MenuProps = {
  seat: Seat;
  seats: Seat[];
  /** Shows that company's own screen. It changes who is looking and sends nothing. */
  onLook(n: Seat["n"]): void;
  /** The other rows say what they can do only from the shipper's view. */
  shipment?: Shipment | null;
  /** Deletes the companies' keys from this browser. */
  onForget?(): void;
};
const counts = ["No", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine"];

export function SeatMenu({ seat, seats, onLook, shipment, close }: MenuProps & { close(): void }) {
  // The demo's companies and a person's own company are two groups. Each is there only when it exists.
  const demo = seats.filter(isDemo);
  const own = seats.filter((s) => !isDemo(s));
  /** The ninth only waits for a place that somebody else leaves empty. */
  const eight = demo.filter((s) => s.n !== 9).length;
  const rows = (some: Seat[]) => (
    <ul>
      {some.map((s) => {
        const here = s.n === seat.n;
        const { part, can } = partIn(shipment, s) ?? { part: s.what, can: "" };
        return (
          <li key={s.n}>
            <button
              type="button"
              data-seat={s.n}
              data-idle={idle.includes(can) || undefined}
              aria-current={here || undefined}
              onClick={() => {
                close();
                onLook(s.n);
              }}
            >
              <b>{s.name || nameOf({ address: s.signer.address, name: null })}</b>
              <span>{here ? "You are here" : can}</span>
              <small>{part}</small>
            </button>
          </li>
        );
      })}
    </ul>
  );
  return (
    <>
      {own.length > 0 && (
        <>
          <h2>{own.some((s) => s.what === "Connected wallet") ? "Your wallet" : "Your company"}</h2>
          {rows(own)}
        </>
      )}
      {demo.length > 0 && (
        <>
          <h2>
            The demo:{" "}
            {eight === 1 ? "one company" : `${(counts[eight] ?? String(eight)).toLowerCase()} companies`}
            {eight < demo.length && " and one spare"}, one browser
          </h2>
          {rows(demo)}
        </>
      )}
    </>
  );
}

/** Who you are, on every screen, and the menu that lets you look around as another company. */
export function SeatChip(props: MenuProps) {
  const { seat, seats, shipment, onForget } = props;
  const id = useId();
  const menu = useRef<HTMLDivElement>(null);
  const [sure, setSure] = useState(false);
  const signIn = useSignIn();
  const balance = useBalance();
  const own = useOwn();
  /** The person's own company, when it signed in and was not made in this browser. */
  const held = own && seats.some((s) => !isDemo(s) && s.signer.address === own.address) ? own : null;
  // The balance is read when the menu is opened, not on every page.
  const [open, setOpen] = useState(false);
  const close = () => menu.current?.hidePopover();
  /** The menu goes first, so that the focus comes back to the chip when the dialog closes. */
  const goes = (at: Opening) => () => {
    close();
    void signIn(at);
  };
  const rows = useCallback(
    () => [...(menu.current?.querySelectorAll<HTMLElement>("[data-seat]") ?? [])],
    [],
  );
  useEffect(() => {
    // React does not pass on a popover's own toggle event.
    const box = menu.current;
    const toggled = (event: Event) => {
      setOpen((event as ToggleEvent).newState === "open");
      seatsToggled(event as ToggleEvent, rows(), () => setSure(false));
    };
    box?.addEventListener("toggle", toggled);
    return () => box?.removeEventListener("toggle", toggled);
  }, [rows]);
  const mine = isDemo(seat);
  // A demo company is one this browser plays. Any other is a person's own: a wallet's name, or its short address.
  const how = mine ? "Demo" : "Signed in";
  const address = nameOf({ address: seat.signer.address, name: null });
  const name = seat.name || address;
  const part = partIn(shipment, seat)?.part ?? (mine ? seat.what : address === name ? "" : address);
  const label = `${how}, ${name}${part && `, ${mine ? part.charAt(0).toLowerCase() + part.slice(1) : part}`}`;
  return (
    <>
      <button type="button" className="seat" popoverTarget={id} aria-label={`${label}. Change company.`}>
        {/* On a phone a company of the person's own needs the room for its name. */}
        <span className={mine ? undefined : "lg own"}>{how}</span>
        <b>
          <span className="lg">{name}</span>
          <span className="sh">{seat.short || address}</span>
        </b>
        <ChevronDown aria-hidden="true" />
      </button>
      {/* A popover closes on Escape or on a press outside, and gives the focus back to the chip. */}
      <div
        id={id}
        ref={menu}
        popover="auto"
        className="pop seats"
        role="dialog"
        aria-label="Change company"
        onKeyDown={(event) => {
          const all = rows();
          seatKeys(event, all, all.indexOf(document.activeElement as HTMLElement), close);
        }}
      >
        {/* A list of one company says nothing the words over it have not said. */}
        <p className="me">
          <b>{name}</b>
          {part && part !== address && <span>{part}</span>}
          {address !== name && <span>{address}</span>}
        </p>
        <ThemeChoice />
        {seats.length > 1 && <SeatMenu {...props} close={close} />}
        {held?.passkey && open && (
          <p className="note">
            Your company holds <Balance read={balance} />
          </p>
        )}
        {mine && (
          <p className="note">
            Each company has its own key, made in this browser. Each one signs in the way a real company
            does.
          </p>
        )}
        <p className="note">{TEST_MONEY}</p>
        {sure ? (
          <p className="note" role="alert">
            This deletes their keys. Money still locked can come back to the shipper's address after its
            deadline. {FORGETS}
          </p>
        ) : null}
        <p className="links">
          {sure ? (
            <>
              <button
                type="button"
                onClick={() => {
                  close();
                  onForget?.();
                }}
              >
                Forget them now
              </button>
              <button type="button" onClick={() => setSure(false)}>
                Keep them
              </button>
            </>
          ) : (
            <>
              {held ? (
                <>
                  <button type="button" onClick={goes("mine")}>
                    {held.passkey ? "Address and balance" : "Address"}
                  </button>
                  {/* A company with an order kept here reads what a sign-out leaves behind, before it does it. */}
                  <button type="button" onClick={() => goes(keptHere(held.address) ? "mine" : "out")()}>
                    Sign out
                  </button>
                </>
              ) : (
                !seats.some((s) => !isDemo(s)) &&
                RELEASE === "shipments" && (
                  <button type="button" onClick={goes("ways")}>
                    Sign in as your company
                  </button>
                )
              )}
              {onForget && (
                <button type="button" onClick={() => setSure(true)}>
                  Forget these companies
                </button>
              )}
              <button type="button" onClick={close}>
                Close
              </button>
            </>
          )}
        </p>
      </div>
    </>
  );
}
