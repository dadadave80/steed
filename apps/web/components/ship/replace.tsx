"use client";

import type { Shipment, Trip } from "@steed/sdk/shipment-wire";
import Link from "next/link";
import { type ReactNode, useId, useState } from "react";
import {
  carrierName,
  holderOf,
  isClock,
  lockedNow,
  noMoreTries,
  refundWaiting,
  shortAddress,
  stranded,
  tries,
  UNITS,
  unlocked,
} from "../../lib/ship/board";
import { type Again, EACH, type Spare } from "../../lib/ship/office";
import { clock, xlm } from "../../lib/ship/words";
import { Field, TripForm, type TripTerms } from "./trip-form";

/** A lock that was sent can still land for a while. Until then its terms stay as they are. */
const LANDS_WITHIN = 120;

/** The terms a new try starts from: the same prices, and what is left of the old deadlines, counted from the lock. */
export function termsAgain({ terms }: Pick<Trip, "terms">, now: number): TripTerms {
  if (!isClock(terms.pickupBy)) return terms;
  // A trip with a day or more on the road gets a day to be picked up again, and whole hours.
  const [unit, least] =
    terms.deliverBy - terms.pickupBy >= UNITS.days ? [UNITS.hours, UNITS.days] : [UNITS.minutes, 600];
  const whole = (secs: number) => Math.ceil(secs / unit) * unit;
  const pickupBy = Math.max(least, whole(terms.pickupBy - now));
  return {
    ...terms,
    pickupBy,
    deliverBy: pickupBy + Math.max(60, whole(terms.deliverBy - terms.pickupBy)),
  };
}

/** Who pays for the ninth company. The shipper's own key signs that payment, so the page says it first. */
export const spareCost = ({ name, address }: Pick<Spare, "name" | "address">) =>
  address
    ? `If ${name} has no account on Stellar yet, this browser pays it ${xlm(EACH)} XLM of your money for its fees.`
    : `This browser makes ${name} when you choose it, and pays it ${xlm(EACH)} XLM of your money for its fees.`;

/** What the plan says about the one thing that no next try can tell. */
export const WENT_BACK = "Steed cannot record a box that went back. Write a new order for it.";
/** Opens a new order that starts as a copy of this one. It carries over no company, no key and no money. */
export const CopyOrder = ({ id }: { id: string }) => (
  <Link className="link copy-order" href={`/orders/new?copy=${encodeURIComponent(id)}`}>
    Copy into a new order
  </Link>
);

export type ReplaceProps = {
  shipment: Shipment;
  trip: Trip;
  now: number;
  spare: Spare | null;
  busy: boolean;
  /** The money of this trip is on its way back. */
  returning: boolean;
  /** Why the last press on this trip moved nothing. */
  said?: string;
  /** This browser did not write the order, so only the money can come back here. */
  elsewhere?: boolean;
  onTakeBack(trip: Trip): void;
  /** Whether it was saved. */
  onAgain(trip: Trip, to: Again): Promise<boolean>;
  onSpare(trip: Trip): void;
};

/** The first of the two presses: the old offer's money comes back before a new one is made. */
export function TakeBack(props: {
  late: boolean;
  money: string;
  busy: boolean;
  returning: boolean;
  /** Nothing is planned after it from this browser. */
  only?: boolean;
  words?: ReactNode;
  onPress(): void;
}) {
  const { late, money, busy, returning, only, words, onPress } = props;
  return (
    <div className="again">
      {!late && !only && (
        <p>
          Withdraw first. If the new waybill were opened first, two carriers would hold a funded offer
          for one trip.
        </p>
      )}
      <button
        type="button"
        className="btn main"
        aria-disabled={busy || returning}
        onClick={busy || returning ? undefined : onPress}
      >
        {returning
          ? `${late ? "Returning" : "Taking back"} ${money}`
          : `${late ? "Return" : "Take back"} ${money}`}
      </button>
      {words}
    </div>
  );
}

/** Take a trip's money back, then plan the trip again. In that order, and the page says why. */
export function Replace(props: ReplaceProps) {
  const { shipment, trip, now, spare, busy, returning, said, elsewhere } = props;
  const { onTakeBack, onAgain, onSpare } = props;
  // The carrier that still has the box after a delivery that nobody signed for.
  const holder = holderOf(shipment.trips, trip);
  const keeper = holder ? (holder.name ?? shortAddress(holder.address)) : "";
  const [open, setOpen] = useState(false);
  const [box, setBox] = useState<"keeps" | "hands">(
    unlocked(trip) && trip.giver?.address === holder?.address ? "hands" : "keeps",
  );
  const [who, setWho] = useState<"same" | "spare" | "other">("same");
  const [label, setLabel] = useState("");
  const [missing, setMissing] = useState(false);
  const name = useId();
  const { position } = trip;
  const words = said && (
    <p className="said" role="status">
      {said}
    </p>
  );

  const late = refundWaiting(trip, now);
  if (trip.status === "open" || late) {
    const money = `${xlm(lockedNow(trip))} XLM`;
    if (!late && !open)
      return (
        <>
          {words}
          <button type="button" className="link" onClick={() => setOpen(true)}>
            {elsewhere ? "Take this trip's money back" : "Replace this trip"}
          </button>
        </>
      );
    return (
      <TakeBack
        {...{ late, money, busy, returning, words, only: elsewhere }}
        onPress={() => onTakeBack(trip)}
      />
    );
  }

  const gone = stranded(trip);
  const stuck =
    trip.status === "planned" || (trip.status === "waiting" && now - shipment.updatedAt >= LANDS_WITHIN);
  if (elsewhere || (!gone && !stuck)) return words || null;
  const full = gone ? noMoreTries(shipment, trip) : null;
  if (full)
    return (
      <p className="quiet">
        {full} <CopyOrder id={shipment.id} />
      </p>
    );
  if (unlocked(trip) && !open)
    return (
      <>
        {words}
        {!trip.carrier && spare && trip.attempt > 0 && spare.address !== holder?.address && (
          <button
            type="button"
            className="btn"
            aria-disabled={busy}
            onClick={() => !busy && onSpare(trip)}
          >
            Let this browser play {spare.name}
          </button>
        )}
        {!trip.carrier && spare && trip.attempt > 0 && spare.address !== holder?.address && (
          <small className="hint">{spareCost(spare)}</small>
        )}
        <button type="button" className="link" onClick={() => setOpen(true)}>
          Change this trip
        </button>
      </>
    );
  // A carrier that has the box is asked about by itself, so it is none of the others.
  const is = (address?: string | null) => !!address && address === holder?.address;
  const choices: [typeof who, string][] = [];
  if (trip.carrier && !is(trip.carrier.address)) choices.push(["same", `${carrierName(trip)} again`]);
  if (spare && !is(spare.address) && (!spare.address || spare.address !== trip.carrier?.address))
    choices.push(["spare", `${spare.name}. This browser plays it.`]);
  choices.push(["other", "Another company, by invitation"]);
  const chosen = choices.some(([key]) => key === who) ? who : (choices[0]?.[0] ?? "other");
  const keeps = !!holder && box === "keeps";
  const terms = termsAgain(trip, now);
  // A trip that stays locked keeps its own deadlines, whatever this one is given now.
  const tight = shipment.trips.find(
    (t) =>
      t.live && t.status === "open" && t.position > position && t.terms.pickupBy < now + terms.deliverBy,
  );
  return (
    <div className="again">
      {words}
      {gone && <h3>{`Plan trip ${position}, ${tries(trip.attempt + 1)} try`}</h3>}
      <TripForm
        terms={terms}
        now={now}
        save={`Save trip ${position}`}
        busy={busy}
        onCancel={gone ? undefined : () => setOpen(false)}
        onSave={async (terms) => {
          const other = !keeps && chosen === "other";
          if (other && !label.trim()) return setMissing(true);
          const carrier = keeps ? "holder" : other ? { label: label.trim() } : chosen;
          if (await onAgain(trip, { ...terms, carrier: carrier as Again["carrier"] })) setOpen(false);
        }}
      >
        {holder && (
          <fieldset className="pick box">
            <legend>Who has the box now?</legend>
            {(
              [
                ["keeps", `${keeper} keeps it and tries again`],
                ["hands", `Another carrier takes it from ${keeper}`],
              ] as const
            ).map(([key, text]) => (
              <label key={key}>
                <input
                  type="radio"
                  name={`${name}-box`}
                  value={key}
                  checked={box === key}
                  onChange={() => setBox(key)}
                />
                {text}
              </label>
            ))}
            <small className="hint">
              {box === "keeps"
                ? `You hand it over this time, so you and ${keeper} sign the pickup.`
                : `${keeper} must sign the pickup too, because it hands the box over.`}
            </small>
            <small className="hint">
              Is neither true? {WENT_BACK} <CopyOrder id={shipment.id} />
            </small>
          </fieldset>
        )}
        {!keeps && (
          <fieldset className="pick">
            <legend>{holder ? "The new carrier" : "Carrier"}</legend>
            {choices.map(([key, text]) => (
              <label key={key}>
                <input
                  type="radio"
                  name={name}
                  value={key}
                  checked={chosen === key}
                  onChange={() => setWho(key)}
                />
                {text}
              </label>
            ))}
            {spare && choices.some(([key]) => key === "spare") && (
              <small className="hint">{spareCost(spare)}</small>
            )}
          </fieldset>
        )}
        {!keeps && chosen === "other" && (
          <Field
            label="Company"
            value={label}
            onChange={setLabel}
            max={60}
            fault={missing && !label.trim() ? "Say which company you invite." : undefined}
          />
        )}
        {tight && (
          <p className="hint">
            {`Trip ${tight.position} stays locked and has to be picked up by ${clock(tight.terms.pickupBy, now)}. If this try takes longer, take its money back too and plan it again.`}
          </p>
        )}
      </TripForm>
    </div>
  );
}
