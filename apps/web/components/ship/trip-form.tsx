"use client";

import type { Mode, Trip } from "@steed/sdk/shipment-wire";
import { plainText } from "@steed/sdk/stop-address";
import { type FormEvent, type ReactNode, useId, useState } from "react";
import { lockedNowWords, MODES, stroops, UNITS, type Unit, unitOf } from "../../lib/ship/board";
import { xlm } from "../../lib/ship/words";

export type TripTerms = Trip["terms"];
type Typed = Record<"pickupFee" | "deliveryFee" | "bonus" | "pickup" | "deliver" | "prove", string>;

/** In a field a price has no comma: what stands there is read back as it is. */
const money = (amount: string) => xlm(BigInt(amount)).replaceAll(",", "");
/** The unit each deadline is typed in. */
type Units = Record<"pickup" | "deliver" | "prove", Unit>;
const MINUTES: Units = { pickup: "minutes", deliver: "minutes", prove: "minutes" };
const unitsOf = (terms: TripTerms): Units => ({
  pickup: unitOf(terms.pickupBy),
  deliver: unitOf(terms.deliverBy),
  prove: unitOf(terms.proveSecs),
});
const inUnit = (secs: number) => String(Math.round(secs / UNITS[unitOf(secs)]));
const typedOf = (terms: TripTerms): Typed => ({
  pickupFee: money(terms.pickupFee),
  deliveryFee: money(terms.deliveryFee),
  bonus: money(terms.bonus),
  pickup: inUnit(terms.pickupBy),
  deliver: inUnit(terms.deliverBy),
  prove: inUnit(terms.proveSecs),
});
const whole = (typed: string, unit: Unit) =>
  /^[1-9]\d{0,5}$/.test(typed.trim()) ? Number(typed) * UNITS[unit] : null;
/** The typed terms, or what is wrong with each field. Deadlines count from the moment of locking. */
export function readTerms(
  typed: Typed,
  units: Units = MINUTES,
): { terms: TripTerms } | { faults: Partial<Record<keyof Typed, string>> } {
  const faults: Partial<Record<keyof Typed, string>> = {};
  const [pickupFee, deliveryFee, bonus] = (["pickupFee", "deliveryFee", "bonus"] as const).map((key) => {
    const amount = stroops(typed[key]);
    if (amount === null) faults[key] = "Give an amount in XLM, like 15 or 7.5.";
    else if (key !== "pickupFee" && amount === 0n) faults[key] = "Give an amount more than 0.";
    return String(amount ?? 0n);
  }) as [string, string, string];
  const [pickupBy, deliverBy, proveSecs] = (["pickup", "deliver", "prove"] as const).map((key) => {
    const secs = whole(typed[key], units[key]);
    if (secs === null) faults[key] = "Give a whole number more than 0.";
    return secs ?? 0;
  }) as [number, number, number];
  if (!faults.deliver && !faults.pickup && deliverBy <= pickupBy)
    faults.deliver = "The delivery must come after the pickup.";
  if (!faults.deliver && deliverBy > 14 * 86_400)
    faults.deliver = "The whole plan must end within 14 days of locking.";
  if (!faults.prove && proveSecs > 86_400) faults.prove = "One day is the longest time to prove.";
  return Object.keys(faults).length
    ? { faults }
    : { terms: { pickupFee, deliveryFee, bonus, pickupBy, deliverBy, proveSecs } };
}

export function Field(props: {
  label: string;
  value: string;
  onChange(value: string): void;
  fault?: string;
  hint?: string;
  unit?: ReactNode;
  max?: number;
  type?: string;
  numeric?: boolean;
  focus?: boolean;
  /** The label is only read aloud, because the words over the field say the same. What it is for stands in it. */
  inside?: string;
  /** An example of an answer, in the empty field. */
  like?: string;
  /** Answers to choose from. Anything else can be typed. */
  offers?: readonly string[];
}) {
  const id = useId();
  const { label, value, onChange, fault, hint, unit, max, type = "text", numeric, focus } = props;
  const under = [hint && `${id}-hint`, fault && `${id}-fault`].filter(Boolean).join(" ");
  const input = (
    <input
      id={id}
      type={type}
      value={value}
      maxLength={max}
      inputMode={numeric ? "decimal" : undefined}
      autoComplete="off"
      placeholder={props.inside ?? props.like}
      list={props.offers && `${id}-offers`}
      // biome-ignore lint/a11y/noAutofocus: the order form opens with the cursor in its first field
      autoFocus={focus}
      aria-invalid={fault ? true : undefined}
      aria-describedby={under || undefined}
      onChange={(event) => onChange(plainText(event.target.value))}
    />
  );
  return (
    <div className="entry">
      <label className={props.inside && "vh"} htmlFor={id}>
        {label}
      </label>
      {unit ? (
        <span className="with">
          {input}
          <span>{unit}</span>
        </span>
      ) : (
        input
      )}
      {props.offers && (
        <datalist id={`${id}-offers`}>
          {props.offers.map((offer) => (
            <option key={offer} value={offer} />
          ))}
        </datalist>
      )}
      {hint && (
        <small id={`${id}-hint`} className="hint">
          {hint}
        </small>
      )}
      {fault && (
        <small id={`${id}-fault`} className="fault">
          {fault}
        </small>
      )}
    </div>
  );
}

/** One trip's prices and deadlines. The way it travels cannot change once the trip has been locked. */
export function TripForm(props: {
  terms: TripTerms;
  mode?: Mode;
  /** The ledger's time, for the dates a lock at this moment would give. */
  now: number;
  save: string;
  busy: boolean;
  onSave(terms: TripTerms, mode: Mode): void;
  onCancel?(): void;
  children?: ReactNode;
}) {
  const { mode, now, save, busy, onSave, onCancel, children } = props;
  const [typed, setTyped] = useState(() => typedOf(props.terms));
  const [units, setUnits] = useState(() => unitsOf(props.terms));
  const [way, setWay] = useState<Mode>(mode ?? "other");
  const [faults, setFaults] = useState<Partial<Record<keyof Typed, string>>>({});
  const id = useId();
  const field = (key: keyof Typed, label: string, unit: ReactNode) => (
    <Field
      label={label}
      unit={unit}
      numeric
      max={17}
      value={typed[key]}
      fault={faults[key]}
      onChange={(value) => setTyped((last) => ({ ...last, [key]: value }))}
    />
  );
  const time = (key: keyof Units, label: string) =>
    field(
      key,
      label,
      <select
        aria-label={`${label}, minutes, hours or days`}
        value={units[key]}
        onChange={(event) => setUnits((last) => ({ ...last, [key]: event.target.value as Unit }))}
      >
        {(["minutes", "hours", "days"] as const).map((unit) => (
          <option key={unit} value={unit}>
            {unit}
          </option>
        ))}
      </select>,
    );
  // The dates follow what is typed. Terms that cannot be saved have none.
  const read = readTerms(typed, units);
  const when = "terms" in read ? lockedNowWords(read.terms, now) : "";
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const form = event.currentTarget;
    setFaults("faults" in read ? read.faults : {});
    if ("terms" in read) return onSave(read.terms, way);
    requestAnimationFrame(() => form.querySelector<HTMLElement>("[aria-invalid]")?.focus());
  }
  return (
    <form onSubmit={submit} noValidate>
      {children}
      {mode && (
        <fieldset className="choose">
          <legend>How it travels</legend>
          {Object.entries(MODES).map(([key, label]) => (
            <label key={key}>
              <input
                type="radio"
                name={id}
                value={key}
                checked={way === key}
                onChange={() => setWay(key as Mode)}
              />
              {label}
            </label>
          ))}
        </fieldset>
      )}
      <fieldset className="thirds">
        <legend className="vh">Price</legend>
        {field("pickupFee", "At pickup", "XLM")}
        {field("deliveryFee", "At delivery", "XLM")}
        {field("bonus", "Sealed and cold", "XLM")}
      </fieldset>
      <fieldset className="thirds times">
        <legend className="vh">Deadlines, counted from the lock</legend>
        {time("pickup", "Pick up within")}
        {time("deliver", "Deliver within")}
        {time("prove", "Time to prove")}
      </fieldset>
      <p className="fine lock-times">
        {when} The time to prove runs from the delivery. The last price is paid only if the box is proven
        sealed, at 2 to 8&nbsp;°C.
      </p>
      <div className="act">
        <button type="submit" className="press short" aria-disabled={busy || undefined}>
          {busy ? "Saving" : save}
        </button>
        {onCancel && (
          <button type="button" className="link" onClick={onCancel}>
            Cancel
          </button>
        )}
      </div>
    </form>
  );
}
