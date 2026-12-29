"use client";

import type { Mode, Trip } from "@steed/sdk/shipment-wire";
import { type FormEvent, type ReactNode, useId, useState } from "react";
import { MODES, stroops } from "../../lib/ship/board";
import { xlm } from "../../lib/ship/words";

export type TripTerms = Trip["terms"];
type Typed = Record<"pickupFee" | "deliveryFee" | "bonus" | "pickup" | "deliver" | "prove", string>;

const money = (amount: string) => xlm(BigInt(amount));
const typedOf = (terms: TripTerms): Typed => ({
  pickupFee: money(terms.pickupFee),
  deliveryFee: money(terms.deliveryFee),
  bonus: money(terms.bonus),
  pickup: String(Math.round(terms.pickupBy / 60)),
  deliver: String(Math.round(terms.deliverBy / 60)),
  prove: String(Math.round(terms.proveSecs / 60)),
});
const whole = (typed: string) => (/^[1-9]\d{0,5}$/.test(typed.trim()) ? Number(typed) * 60 : null);
/** The typed terms, or what is wrong with each field. Deadlines count from the moment of locking. */
export function readTerms(
  typed: Typed,
): { terms: TripTerms } | { faults: Partial<Record<keyof Typed, string>> } {
  const faults: Partial<Record<keyof Typed, string>> = {};
  const [pickupFee, deliveryFee, bonus] = (["pickupFee", "deliveryFee", "bonus"] as const).map((key) => {
    const amount = stroops(typed[key]);
    if (amount === null) faults[key] = "Give an amount in XLM, like 15 or 7.5.";
    else if (key !== "pickupFee" && amount === 0n) faults[key] = "Give an amount more than 0.";
    return String(amount ?? 0n);
  }) as [string, string, string];
  const [pickupBy, deliverBy, proveSecs] = (["pickup", "deliver", "prove"] as const).map((key) => {
    const secs = whole(typed[key]);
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
  unit?: string;
  max?: number;
  type?: string;
  numeric?: boolean;
  focus?: boolean;
}) {
  const id = useId();
  const { label, value, onChange, fault, hint, unit, max, type = "text", numeric, focus } = props;
  const under = [hint && `${id}-hint`, fault && `${id}-fault`].filter(Boolean).join(" ");
  return (
    <div className="field" data-short={numeric || undefined}>
      <label htmlFor={id}>{label}</label>
      <span className="box">
        <input
          id={id}
          type={type}
          value={value}
          maxLength={max}
          inputMode={numeric ? "decimal" : undefined}
          autoComplete="off"
          // biome-ignore lint/a11y/noAutofocus: the order form opens with the cursor in its first field
          autoFocus={focus}
          aria-invalid={fault ? true : undefined}
          aria-describedby={under || undefined}
          onChange={(event) => onChange(event.target.value)}
        />
        {unit && <span>{unit}</span>}
      </span>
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
  save: string;
  busy: boolean;
  onSave(terms: TripTerms, mode: Mode): void;
  onCancel?(): void;
  children?: ReactNode;
}) {
  const { mode, save, busy, onSave, onCancel, children } = props;
  const [typed, setTyped] = useState(() => typedOf(props.terms));
  const [way, setWay] = useState<Mode>(mode ?? "other");
  const [faults, setFaults] = useState<Partial<Record<keyof Typed, string>>>({});
  const id = useId();
  const field = (key: keyof Typed, label: string, unit: string) => (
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
  function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    const read = readTerms(typed);
    setFaults("faults" in read ? read.faults : {});
    if ("terms" in read) onSave(read.terms, way);
  }
  return (
    <form className="edit" onSubmit={submit} noValidate>
      {children}
      {mode && (
        <div className="field">
          <label htmlFor={id}>How it travels</label>
          <select id={id} value={way} onChange={(event) => setWay(event.target.value as Mode)}>
            {Object.entries(MODES).map(([key, label]) => (
              <option key={key} value={key}>
                {label}
              </option>
            ))}
          </select>
        </div>
      )}
      <fieldset>
        <legend>Price</legend>
        {field("pickupFee", "At pickup", "XLM")}
        {field("deliveryFee", "At delivery", "XLM")}
        {field("bonus", "If it stays sealed and cold", "XLM")}
      </fieldset>
      <fieldset>
        <legend>Deadlines, counted from the lock</legend>
        {field("pickup", "Pick up within", "minutes")}
        {field("deliver", "Deliver within", "minutes")}
        {field("prove", "Time to prove", "minutes")}
      </fieldset>
      <p className="ways">
        <button type="submit" className="btn main" aria-disabled={busy}>
          {busy ? "Saving" : save}
        </button>
        {onCancel && (
          <button type="button" className="link" onClick={onCancel}>
            Cancel
          </button>
        )}
      </p>
    </form>
  );
}
