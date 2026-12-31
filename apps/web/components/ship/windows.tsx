"use client";

import type { Shipment, Trip } from "@steed/sdk/shipment-wire";
import type { WaybillTerms } from "@steed/sdk/waybill-types";
import { X } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import {
  carrierName,
  holderOf,
  isClock,
  lockedNow,
  shortAddress,
  span,
  tripTotal,
} from "../../lib/ship/board";
import type { Approval, Ask } from "../../lib/ship/lock";
import { beforePickup, signsHere } from "../../lib/ship/private/words";
import { day, hours, xlm } from "../../lib/ship/words";
import { nameOf } from "./ticket";
import { Whole } from "./whole";

/** A window over the page with something to read, and one button under it. It says when there is more to read. */
export function Window({
  title,
  children,
  foot,
  onClose,
}: {
  title: string;
  children: ReactNode;
  foot: ReactNode;
  onClose(): void;
}) {
  const id = useId();
  const box = useRef<HTMLDialogElement>(null);
  const read = useRef<HTMLDivElement>(null);
  const head = useRef<HTMLHeadingElement>(null);
  const [more, setMore] = useState(false);
  const look = useCallback(() => {
    const page = read.current;
    if (page) setMore(page.scrollHeight - page.scrollTop - page.clientHeight > 12);
  }, []);
  // It closes before it leaves the page: only then does the browser give the focus back to the button that opened it.
  useLayoutEffect(() => {
    const dialog = box.current;
    if (dialog && !dialog.open) dialog.showModal();
    return () => dialog?.close();
  }, []);
  // The next trip starts at its first line, and a screen reader starts at its name.
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new title is a new thing to read
  useEffect(() => {
    if (read.current) read.current.scrollTop = 0;
    head.current?.focus({ preventScroll: true });
  }, [title]);
  useEffect(() => {
    look();
    const seen = new ResizeObserver(look);
    for (const one of [read.current, read.current?.firstElementChild]) if (one) seen.observe(one);
    return () => seen.disconnect();
  }, [look]);
  return (
    <dialog
      ref={box}
      className="window wide"
      aria-labelledby={id}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
    >
      {/* biome-ignore lint/a11y/noNoninteractiveTabindex: what scrolls has to be reached with the keyboard */}
      <div className="read" ref={read} onScroll={look} tabIndex={more ? 0 : undefined}>
        <div>
          <h2 id={id} ref={head} tabIndex={-1}>
            {title}
          </h2>
          {children}
        </div>
      </div>
      <div className="foot">
        {more && <p className="more">More below</p>}
        {foot}
      </div>
      <button type="button" className="shut" aria-label="Close" onClick={onClose}>
        <X aria-hidden="true" />
      </button>
    </dialog>
  );
}

const when = (secs: number) => `${day(secs)}, ${hours(secs)} UTC`;

/**
 * Every line that a lock signs for one trip. terms: what is about to be signed, when it is made already. By then the
 * lock has checked whose each address made for the order is.
 */
export function TermLines({
  trip,
  shipper,
  terms,
}: {
  trip: Trip;
  shipper: Shipment["shipper"];
  terms?: WaybillTerms;
}) {
  const { pickupFee, deliveryFee, bonus, pickupBy, deliverBy, proveSecs } = trip.terms;
  const party = (label: string, company: Trip["carrier"]) => (
    <div>
      <dt>{label}</dt>
      <dd>
        {company ? (
          <>
            <b>{nameOf(company)}</b>
            <Whole address={company.address} />
            {company.usual && (
              <p className="fine">
                {terms
                  ? beforePickup.ok(shortAddress(company.usual), company.name)
                  : signsHere(shortAddress(company.address))}
              </p>
            )}
          </>
        ) : (
          "Nobody yet"
        )}
      </dd>
    </div>
  );
  return (
    <dl className="lines">
      {party("Carrier", trip.carrier)}
      <div>
        <dt>Prices</dt>
        <dd>
          <p>
            <b>{xlm(BigInt(pickupFee))} XLM</b> at pickup
          </p>
          <p>
            <b>{xlm(BigInt(deliveryFee))} XLM</b> at delivery
          </p>
          <p>
            <b>{xlm(BigInt(bonus))} XLM</b> if proven sealed and cold
          </p>
        </dd>
      </div>
      <div>
        <dt>Deadlines</dt>
        <dd>
          <p>
            Pick up {isClock(pickupBy) ? "by" : "within"}{" "}
            <b>{isClock(pickupBy) ? when(pickupBy) : `${span(pickupBy)} of the lock`}</b>
          </p>
          <p>
            Deliver {isClock(deliverBy) ? "by" : "within"}{" "}
            <b>{isClock(deliverBy) ? when(deliverBy) : `${span(deliverBy)} of the lock`}</b>
          </p>
          <p>
            Prove within <b>{span(proveSecs)}</b> of the delivery
          </p>
        </dd>
      </div>
      {party("Hands it over", trip.giver)}
      {party("Signs for it", trip.receiver)}
      <div>
        <dt>Logger</dt>
        <dd>
          <p>
            <b>The key that may prove this trip.</b> The logger is simulated.
          </p>
          {terms && <Whole address={terms.logger} />}
        </dd>
      </div>
      {party("You pay", shipper)}
    </dl>
  );
}
/** What no signature has to say, because the contract does. */
export const CONTRACT_KEEPS =
  "Not in the signature, but fixed in the contract: money that is not earned can only go back to you. The contract is not audited.";

/** Said of the backup before the first lock. Money that comes back is no use to a company that nobody can open. */
export function BackupWindow({
  money,
  onAdd,
  onSkip,
  onClose,
}: {
  /** What this press would lock, in XLM. */
  money: string;
  onAdd(): void;
  onSkip(): void;
  onClose(): void;
}) {
  return (
    <Window
      title="Add a backup first?"
      onClose={onClose}
      foot={
        <>
          <button type="button" className="press main" onClick={onAdd}>
            Add a passkey on another device
          </button>
          <button type="button" className="link" onClick={onSkip}>
            Lock without a backup
          </button>
          <p className="fine">Steed asks this once. You can add one later in your company's window.</p>
        </>
      }
    >
      <p className="lead">
        <b>If you lose this passkey, nobody can open the company again, not even Steed.</b>
      </p>
      <p className="lead">
        You are about to lock {money} XLM. Whatever comes back of it goes to this company, where nobody
        could reach it.
      </p>
      <p className="lead">
        A passkey on another phone, another computer or a security key opens the company too. Your
        devices ask five times. It moves no money.
      </p>
    </Window>
  );
}

/** passkey: the device asks. wallet: the wallet's own window does. */
type With = "passkey" | "wallet";
/** One trip and all that is signed for it, before the device asks. going: the person said yes. */
export function ApprovalWindow({
  approval: { trip, terms, locked },
  of,
  shipper,
  how,
  going,
  asks,
  onAnswer,
}: {
  approval: Approval;
  /** How many trips the shipment has. */
  of: number;
  shipper: Shipment["shipper"];
  how: With;
  going: boolean;
  /** What the lock waits for after the yes: the ledger, or the person. */
  asks?: string | null;
  onAnswer(yes: boolean): void;
}) {
  const amount = `${xlm(tripTotal(trip))} XLM`;
  const done = locked.length === 1 ? `Trip ${locked[0]} is` : `Trips ${locked.join(" and ")} are`;
  return (
    <Window
      title={`${of > 1 ? `Trip ${trip.position} of ${of}. ` : ""}Lock ${amount}?`}
      onClose={() => onAnswer(false)}
      foot={
        <>
          <button
            type="button"
            className="press main"
            aria-busy={going || undefined}
            onClick={() => !going && onAnswer(true)}
          >
            {going && <span className="wait" />}
            {going
              ? how === "passkey"
                ? "Use your passkey"
                : "Look at your wallet"
              : `Approve ${amount}`}
          </button>
          <p className="fine" role="status">
            {going
              ? (asks ?? "Steed reads the plan and the ledger once more. Then you are asked.")
              : locked.length
                ? `${done} locked. Closing this leaves ${locked.length === 1 ? "it" : "them"} locked and signs nothing more.`
                : "Until the pickup you can take it back."}
          </p>
        </>
      }
    >
      <p className="lead">
        {how === "passkey"
          ? "Your device does not show the amount. It is here: "
          : "Check it here before you sign: "}
        <b>
          {amount} for {carrierName(trip)}
        </b>
        {of > 1 && ", and no other trip"}.
      </p>
      <TermLines trip={trip} shipper={shipper} terms={terms} />
      <p className="fine">{CONTRACT_KEEPS}</p>
    </Window>
  );
}

type Asked = { approval: Approval; answer: ((yes: boolean) => void) | null };
/**
 * Shows the approvals of one press, one after another. A page that goes away answers no, so a lock never waits for a
 * window that nobody can see.
 */
export function useApprovals() {
  const [asked, setAsked] = useState<Asked | null>(null);
  const waiting = useRef<Asked["answer"]>(null);
  const reply = useCallback((yes: boolean) => {
    const answer = waiting.current;
    waiting.current = null;
    // A yes keeps the window while the device asks. With nothing left to answer the window only goes away.
    setAsked((last) => (yes && last ? { ...last, answer: null } : null));
    answer?.(yes);
  }, []);
  useEffect(
    () => () => {
      waiting.current?.(false);
      waiting.current = null;
    },
    [],
  );
  const ask: Ask = useCallback(
    (approval) =>
      new Promise<boolean>((done) => {
        waiting.current = done;
        setAsked({ approval, answer: done });
      }),
    [],
  );
  const done = useCallback(() => setAsked(null), []);
  return { asked, ask, reply, done };
}

/** The money of one trip on its way back to the shipper: how much, from which trip, and what it ends. */
export function TakeBackWindow({
  trip,
  trips,
  now,
  busy,
  only,
  passkey,
  onPress,
  onClose,
}: {
  trip: Trip;
  trips: readonly Trip[];
  now: number;
  /** Something else is on its way, or there is no connection. */
  busy: boolean;
  /** Nothing is planned after it from this browser. */
  only?: boolean;
  /** The device asks, and does not say how much. */
  passkey: boolean;
  onPress(): void;
  onClose(): void;
}) {
  const money = `${xlm(lockedNow(trip))} XLM`;
  const holder = holderOf(trips, trip);
  return (
    <Window
      title={`Take back ${money}?`}
      onClose={onClose}
      foot={
        <>
          <button
            type="button"
            className="press main"
            aria-disabled={busy || undefined}
            onClick={() => !busy && onPress()}
          >
            Take back {money}
          </button>
          <p className="fine">
            {passkey
              ? `Your device does not show the amount. It is here: ${money}, back to you.`
              : "All of it goes back to you, and to nobody else."}
          </p>
        </>
      }
    >
      <p className="lead">
        Trip {trip.position} is locked for <b>{carrierName(trip)}</b>. Nobody has picked up the box yet,
        so you can still take the money back.
      </p>
      {!only && (
        <p className="lead">
          Take the money back first, then plan the trip again. The other way round, two carriers would
          have your money waiting for the same trip.
        </p>
      )}
      <dl className="lines">
        <div>
          <dt>Carrier</dt>
          <dd>
            <b>{carrierName(trip)}</b>
            {trip.carrier && <Whole address={trip.carrier.address} />}
          </dd>
        </div>
        <div>
          <dt>You get</dt>
          <dd>
            <b>{money}</b>
          </dd>
        </div>
        {isClock(trip.terms.pickupBy) && (
          <div>
            <dt>Until</dt>
            <dd>
              The pickup, or <b>{when(trip.terms.pickupBy)}</b>. After that anybody can send it back to
              you.
            </dd>
          </div>
        )}
        {holder && (
          <div>
            <dt>The box</dt>
            <dd>{holder.name ?? shortAddress(holder.address)} still has it.</dd>
          </div>
        )}
      </dl>
    </Window>
  );
}
