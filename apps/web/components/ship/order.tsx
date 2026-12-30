"use client";

import { LADDER, PROVE_SECS } from "@steed/sdk/shipment";
import type { Draft } from "@steed/sdk/shipment-wire";
import { useRouter } from "next/navigation";
import { type FormEvent, type ReactNode, useId, useRef, useState } from "react";
import { sameTurn } from "../../lib/ship/acting";
import { type Office, useOffice, useOnline } from "../../lib/ship/office";
import { StoreFault, stored } from "../../lib/ship/store";
import { useOfTurn, useTurn } from "../../lib/ship/turn";
import { Loading, SignedOut, SorryLine, useHeader } from "./office-parts";
import { writeOrder } from "./order-text";
import { Field } from "./trip-form";

type Line = { id: number; name: string; quantity: string; unit: string };
export type TypedOrder = {
  number: string;
  goods: Omit<Line, "id">[];
  to: string;
  town: string;
  /** As a date and time field gives it, 2027-01-15T09:00, in UTC. */
  needBy: string;
  note: string;
};
export const MOST_LINES = 20;
const MOST_BYTES = 4000;

/** The draft to send, or what is wrong beside each field. today is the visitor's date: an order moves no money. */
export function readTyped(
  typed: TypedOrder,
  today: number,
): { draft: Draft } | { faults: Record<string, string> } {
  const faults: Record<string, string> = {};
  const [number, to, town] = [typed.number.trim(), typed.to.trim(), typed.town.trim()];
  if (!number) faults.number = "Give the order a number.";
  if (!to) faults.to = "Say who it is for.";
  if (!town) faults.town = "Say where it goes.";
  for (const [n, line] of typed.goods.entries()) {
    if (!line.name.trim()) faults[`name${n}`] = "Say what it is.";
    if (!/^[1-9]\d{0,8}$/.test(line.quantity.trim()))
      faults[`quantity${n}`] = "Give a whole number more than 0.";
    if (!line.unit.trim()) faults[`unit${n}`] = "Say what you count, like doses.";
  }
  const by = Date.parse(`${typed.needBy}:00Z`);
  if (Number.isNaN(by) || Math.floor(by / 86_400_000) <= Math.floor(today / 86_400_000))
    faults.needBy = "Give a date after today.";
  if (Object.keys(faults).length) return { faults };
  const orderFile = writeOrder({
    number,
    goods: typed.goods.map((g) => ({
      name: g.name.trim(),
      quantity: Number(g.quantity),
      unit: g.unit.trim(),
    })),
    deliverTo: `${to}, ${town}`,
    needBy: new Date(by).toISOString().replace(".000Z", "Z"),
    note: typed.note.trim(),
  });
  if (new TextEncoder().encode(orderFile).length > MOST_BYTES)
    return { faults: { note: "This order is too long. Shorten the note." } };
  const [pickupBy, deliverBy] = LADDER[0];
  return {
    draft: {
      orderFile,
      // The plan starts as one trip. The next page changes its stops, its prices and its deadlines.
      stops: [
        { name: "First stop", place: "Place not set" },
        { name: to, place: town },
      ],
      trips: [
        {
          pickupFee: "100000000",
          deliveryFee: "500000000",
          bonus: "200000000",
          pickupBy,
          deliverBy,
          proveSecs: PROVE_SECS,
          mode: "other",
        },
      ],
    },
  };
}

const blank = (id: number): Line => ({ id, name: "", quantity: "", unit: "" });

type Faults = Record<string, string>;
/** What is wrong with the fields, without what has just been changed. */
export const settled = (faults: Faults, changed: (field: string) => boolean): Faults =>
  Object.fromEntries(Object.entries(faults).filter(([field]) => !changed(field)));
/** What is said of each line of goods counts by its place, so it goes when a line does. */
export const ofGoods = (field: string) => /\d$/.test(field);

export function OrderView(props: { saving: boolean; sorry?: ReactNode; onSave(draft: Draft): void }) {
  const { saving, sorry, onSave } = props;
  const [typed, setTyped] = useState({ number: "", to: "", town: "", needBy: "", note: "" });
  const [goods, setGoods] = useState<Line[]>([blank(0)]);
  const [faults, setFaults] = useState<Faults>({});
  const next = useRef(1);
  const note = useId();
  // A field that is being changed is not wrong any more. The next press reads it again.
  const set = (key: keyof typeof typed) => (value: string) => {
    setTyped((last) => ({ ...last, [key]: value }));
    setFaults((last) => settled(last, (field) => field === key));
  };
  const line = (id: number, key: keyof Omit<Line, "id">) => (value: string) => {
    setGoods((last) => last.map((g) => (g.id === id ? { ...g, [key]: value } : g)));
    const n = goods.findIndex((g) => g.id === id);
    setFaults((last) => settled(last, (field) => field === `${key}${n}`));
  };
  function remove(id: number) {
    setGoods((last) => last.filter((g) => g.id !== id));
    setFaults((last) => settled(last, ofGoods));
  }
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving) return;
    const read = readTyped({ ...typed, goods }, Date.now());
    if ("draft" in read) {
      setFaults({});
      return onSave(read.draft);
    }
    setFaults(read.faults);
    const form = event.currentTarget;
    requestAnimationFrame(() => form.querySelector<HTMLElement>("[aria-invalid]")?.focus());
  }
  return (
    <div className="office">
      <h1>Write an order</h1>
      <form className="edit write" onSubmit={submit} noValidate>
        <Field
          label="Order number"
          value={typed.number}
          onChange={set("number")}
          fault={faults.number}
          max={20}
          focus
        />
        <fieldset className="goods">
          <legend>Goods</legend>
          {goods.map((g, n) => (
            <div className="line" key={g.id}>
              <Field
                label="What"
                value={g.name}
                onChange={line(g.id, "name")}
                fault={faults[`name${n}`]}
                max={60}
              />
              <Field
                label="How many"
                value={g.quantity}
                onChange={line(g.id, "quantity")}
                fault={faults[`quantity${n}`]}
                max={9}
                numeric
              />
              <Field
                label="Unit"
                value={g.unit}
                onChange={line(g.id, "unit")}
                fault={faults[`unit${n}`]}
                max={20}
              />
              {goods.length > 1 && (
                <button
                  type="button"
                  className="link"
                  aria-label={`Remove line ${n + 1}`}
                  onClick={() => remove(g.id)}
                >
                  Remove
                </button>
              )}
            </div>
          ))}
          {goods.length < MOST_LINES ? (
            <button
              type="button"
              className="link"
              onClick={() => setGoods((last) => [...last, blank(next.current++)])}
            >
              Add a line
            </button>
          ) : (
            <small className="hint">20 lines is the most one order can hold.</small>
          )}
        </fieldset>
        <Field label="Deliver to" value={typed.to} onChange={set("to")} fault={faults.to} max={60} />
        <Field label="Town" value={typed.town} onChange={set("town")} fault={faults.town} max={80} />
        <Field
          label="Needed by"
          type="datetime-local"
          value={typed.needBy}
          onChange={set("needBy")}
          fault={faults.needBy}
          hint="In UTC, like every time on Steed."
        />
        <div className="field">
          <label htmlFor={note}>Note. Only you and anyone with the shipment link can read it.</label>
          <textarea
            id={note}
            rows={3}
            value={typed.note}
            aria-invalid={faults.note ? true : undefined}
            aria-describedby={faults.note ? `${note}-fault` : undefined}
            onChange={(event) => set("note")(event.target.value)}
          />
          {faults.note && (
            <small id={`${note}-fault`} className="fault">
              {faults.note}
            </small>
          )}
        </div>
        <p className="quiet">
          Steed keeps this order sealed on its server. Steed can read it. The ledger never sees it. A
          fingerprint of it goes into every waybill, so nobody can swap the order later.
        </p>
        {sorry && (
          <p className="fault" role="alert">
            {sorry}
          </p>
        )}
        <button type="submit" className="btn main" aria-disabled={saving}>
          {saving ? "Saving the order" : "Plan the trips"}
        </button>
      </form>
    </div>
  );
}

export const NOT_KEPT_ORDER =
  "The order is saved, but this browser did not keep its own copy. Press again.";
/**
 * Saves a new order and keeps its key and its text in this browser. The text as it was typed here is what this browser
 * seals and locks for, whatever the server shows later. Throws StoreFault when the browser did not keep it. Returns
 * the shipment's id.
 */
export async function saveOrder(office: Pick<Office, "api" | "secrets">, draft: Draft, key: string) {
  const { id, key: made } = await office.api.create(draft, key);
  if (office.secrets(id, { key: made }, draft.orderFile).order !== draft.orderFile)
    throw new StoreFault();
  return id;
}

/**
 * The presses of one order page. The same order pressed twice goes out under one idempotency key, so it stays one
 * shipment, also when the first answer never came or this browser did not keep the order.
 */
export function orderPresses(newKey: () => string = () => crypto.randomUUID()) {
  let last = { body: "", key: "" };
  return (office: Pick<Office, "api" | "secrets">, draft: Draft) => {
    const body = JSON.stringify(draft);
    if (last.body !== body) last = { body, key: newKey() };
    return saveOrder(office, draft, last.key);
  };
}

/**
 * Whether the order that is being written for a company stays on the page. office: undefined while the company of a new
 * sign-in opens. held: the company that is signed in, as this browser keeps it.
 */
export const staysWritten = (
  writer: string | undefined,
  office: Office | null | undefined,
  held?: string,
) => !!writer && (office ? office.me.signer.address : office === undefined ? held : null) === writer;

/** Write an order. Saving it opens its plan. */
export function OrderForm() {
  const office = useOffice();
  useHeader(office, null);
  /** Whose order is being written. A new sign-in as the same company loses nothing of it, and no other one sees it. */
  const [writer, setWriter] = useState<string>();
  const now = office?.me.signer.address;
  if (now && now !== writer) setWriter(now);
  if (office === null) return <SignedOut />;
  if (!staysWritten(writer, office, stored().wallet?.address)) return <Loading />;
  return <Writing key={writer} office={office} />;
}
function Writing({ office }: { office: Office | null | undefined }) {
  const online = useOnline();
  const router = useRouter();
  const [saving, setSaving] = useState(false);
  // What was said before a sign-in is answered by it.
  const [sorry, setSorry] = useOfTurn<ReactNode>(useTurn());
  const [press] = useState(() => orderPresses());
  async function save(draft: Draft) {
    if (!office) return;
    if (!online) return setSorry("You are offline. Nothing is lost. Press again when you are back.");
    const same = sameTurn();
    setSaving(true);
    setSorry(undefined);
    try {
      const id = await press(office, draft);
      if (same()) return router.push(`/shipments/${id}/plan`);
      setSaving(false);
    } catch (fault) {
      // The server has the order by now. The next press sends the same key, so it stays one shipment.
      setSorry(
        fault instanceof StoreFault ? (
          NOT_KEPT_ORDER
        ) : (
          <SorryLine fault={fault} who={office.me.name} online={navigator.onLine} />
        ),
      );
      setSaving(false);
    }
  }
  return <OrderView saving={saving} sorry={sorry} onSave={save} />;
}
