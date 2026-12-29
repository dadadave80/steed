"use client";

import type { Shipment, Trip } from "@steed/sdk/shipment-wire";
import { useId, useState } from "react";
import { carrierName, isClock, lockedNow, refundWaiting, tries, unlocked } from "../../lib/ship/board";
import type { Again, Spare } from "../../lib/ship/office";
import { xlm } from "../../lib/ship/words";
import { Field, TripForm, type TripTerms } from "./trip-form";

/** A lock that was sent can still land for a while. Until then its terms stay as they are. */
const LANDS_WITHIN = 120;

/** The terms a new try starts from: the same prices, and what is left of the old deadlines, counted from the lock. */
export function termsAgain({ terms }: Pick<Trip, "terms">, now: number): TripTerms {
  if (!isClock(terms.pickupBy)) return terms;
  const minutes = (secs: number) => Math.ceil(secs / 60) * 60;
  const pickupBy = Math.max(600, minutes(terms.pickupBy - now));
  return {
    ...terms,
    pickupBy,
    deliverBy: pickupBy + Math.max(60, minutes(terms.deliverBy - terms.pickupBy)),
  };
}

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
  onTakeBack(trip: Trip): void;
  /** Whether it was saved. */
  onAgain(trip: Trip, to: Again): Promise<boolean>;
  onSpare(trip: Trip): void;
};

/** Take a trip's money back before the pickup, then plan the trip again. In that order, and the page says why. */
export function Replace(props: ReplaceProps) {
  const { shipment, trip, now, spare, busy, returning, said, onTakeBack, onAgain, onSpare } = props;
  const [open, setOpen] = useState(false);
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

  if (trip.status === "open") {
    const late = refundWaiting(trip, now);
    const money = `${xlm(lockedNow(trip))} XLM`;
    if (!late && !open)
      return (
        <>
          {words}
          <button type="button" className="link" onClick={() => setOpen(true)}>
            Replace this trip
          </button>
        </>
      );
    return (
      <div className="again">
        {!late && (
          <p>
            Withdraw first. If the new waybill were opened first, two carriers would hold a funded offer
            for one trip.
          </p>
        )}
        <button
          type="button"
          className="btn main"
          aria-disabled={busy || returning}
          onClick={busy || returning ? undefined : () => onTakeBack(trip)}
        >
          {returning
            ? `${late ? "Returning" : "Taking back"} ${money}`
            : `${late ? "Return" : "Take back"} ${money}`}
        </button>
        {words}
      </div>
    );
  }

  const never = trip.status === "refunded" && trip.pickedAt === null;
  const stuck =
    trip.status === "planned" || (trip.status === "waiting" && now - shipment.updatedAt >= LANDS_WITHIN);
  if (!never && !stuck) return words || null;
  // The server keeps five tries of one trip.
  if (never && trip.attempt >= 4)
    return <p className="quiet">This trip has had five tries, and that is the most.</p>;
  if (unlocked(trip) && !open)
    return (
      <>
        {words}
        {!trip.carrier && spare && trip.attempt > 0 && (
          <button
            type="button"
            className="btn"
            aria-disabled={busy}
            onClick={() => !busy && onSpare(trip)}
          >
            Let this browser play {spare.name}
          </button>
        )}
        <button type="button" className="link" onClick={() => setOpen(true)}>
          Change this trip
        </button>
      </>
    );
  const choices: [typeof who, string][] = [];
  if (trip.carrier) choices.push(["same", `${carrierName(trip)} again`]);
  if (spare && (!spare.address || spare.address !== trip.carrier?.address))
    choices.push(["spare", `${spare.name}. This browser plays it.`]);
  choices.push(["other", "Another company, by invitation"]);
  const chosen = choices.some(([key]) => key === who) ? who : (choices[0]?.[0] ?? "other");
  return (
    <div className="again">
      {words}
      {never && <h3>{`Plan trip ${position}, ${tries(trip.attempt + 1)} try`}</h3>}
      <TripForm
        terms={termsAgain(trip, now)}
        save={`Save trip ${position}`}
        busy={busy}
        onCancel={never ? undefined : () => setOpen(false)}
        onSave={async (terms) => {
          const carrier =
            chosen === "other" ? { label: label.trim() } : chosen === "spare" ? "spare" : "same";
          if (chosen === "other" && !label.trim()) return setMissing(true);
          if (await onAgain(trip, { ...terms, carrier })) setOpen(false);
        }}
      >
        <fieldset className="pick">
          <legend>Carrier</legend>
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
        </fieldset>
        {chosen === "other" && (
          <Field
            label="Company"
            value={label}
            onChange={setLabel}
            max={60}
            fault={missing && !label.trim() ? "Say which company you invite." : undefined}
          />
        )}
      </TripForm>
    </div>
  );
}
