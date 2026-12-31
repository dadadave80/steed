"use client";

import { isRef } from "@steed/sdk/private";
import { LADDER, PROVE_SECS } from "@steed/sdk/shipment";
import type { Draft, Shipment } from "@steed/sdk/shipment-wire";
import { plainText } from "@steed/sdk/stop-address";
import { useRouter } from "next/navigation";
import { type FormEvent, type ReactNode, useEffect, useId, useRef, useState } from "react";
import { isDemo, sameTurn } from "../../lib/ship/acting";
import { ONLY_HERE, readOrder } from "../../lib/ship/agreed";
import {
  isClock,
  liveTrips,
  MODES,
  nextDays,
  numberOf,
  OWN_TIMES,
  tripTotal,
} from "../../lib/ship/board";
import { type Office, useOffice, useOnline } from "../../lib/ship/office";
import {
  FINGERPRINT,
  KEPT_HERE,
  NOT_PRIVATE,
  NOTE_READERS,
  WHO_READS,
} from "../../lib/ship/private/words";
import { KEYS_DELETED, StoreFault, stored } from "../../lib/ship/store";
import { useOfTurn, useTurn } from "../../lib/ship/turn";
import { ShipFault } from "../../lib/ship/types";
import { xlm } from "../../lib/ship/words";
import { useFits } from "./live-map";
import { Loading, SignedOut, SorryLine, useHeader } from "./office-parts";
import { writeOrder } from "./order-text";
import { addTrip, deadlineWords, mostTrips, mostWords, NEW_STOP } from "./plan";
import { BESIDE, byWords, Disc, RouteArt } from "./route-art";
import { Field, TripForm } from "./trip-form";
import { inDays, When } from "./when";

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
/** The part of a copied plan that the order page does not show: every stop but the last, and the trips. */
export type Route = Pick<Draft, "stops" | "trips">;
export type Copy = { typed: TypedOrder; route: Route; number: string };
/**
 * A new order that starts as a copy of another one. It takes the goods, the stops, the prices and the deadlines that
 * count from a lock. It takes no company, no key, no money and no number, so nobody can mix the two up. mine: the
 * order's text as this browser wrote it, which comes before the one a server shows.
 */
export function copyOf(shipment: Shipment, mine: string | undefined, today: number): Copy {
  const order = readOrder(mine) ?? readOrder(shipment.orderFile);
  const last = shipment.stops.at(-1);
  const by = Date.parse(order?.needBy ?? "");
  return {
    number: order?.number ?? numberOf(shipment),
    typed: {
      number: "",
      goods: (order?.goods ?? []).map(({ quantity, ...g }) => ({ ...g, quantity: String(quantity) })),
      to: last?.name ?? "",
      town: last?.place ?? "",
      needBy: by > today ? new Date(by).toISOString().slice(0, 16) : "",
      note: order?.note ?? "",
    },
    route: {
      stops: shipment.stops.slice(0, -1).map(({ name, place }) => ({ name, place })),
      trips: liveTrips(shipment.trips).map(({ mode, terms }) => ({ mode, ...terms })),
    },
  };
}
/** A plan that was locked holds times of the past. Its copy gets new ones for all its trips, counted from the lock. */
function timed(trips: Draft["trips"], demo: boolean): Draft["trips"] {
  if (!trips.some((t) => isClock(t.pickupBy) || isClock(t.deliverBy))) return trips;
  let last: Pick<Draft["trips"][number], "pickupBy" | "deliverBy"> | undefined;
  return trips.map((trip, n) => {
    const rung = LADDER[n];
    if (demo && rung) last = { pickupBy: rung[0], deliverBy: rung[1] };
    else last = last ? nextDays(last) : OWN_TIMES;
    return { ...trip, pickupBy: last.pickupBy, deliverBy: last.deliverBy };
  });
}
export const MOST_LINES = 20;
const MOST_BYTES = 4000;

/** A new route: one stop with no name yet, and one trip from it. Its price is a start that the shipper changes. */
export function routeOf(demo: boolean): Route {
  const [pickupBy, deliverBy] = LADDER[0];
  const times = demo ? { pickupBy, deliverBy, proveSecs: PROVE_SECS } : OWN_TIMES;
  const price = { pickupFee: "100000000", deliveryFee: "500000000", bonus: "200000000" };
  return { stops: [{ name: "", place: "" }], trips: [{ ...price, ...times, mode: "other" }] };
}
/**
 * The draft to send, or what is wrong beside each field. today is the visitor's date: an order moves no money. demo: the
 * demo's shipper writes it, so its deadlines are short enough to watch. route: every stop but the last, and the trips.
 */
export function readTyped(
  typed: TypedOrder,
  today: number,
  demo = false,
  route: Route = routeOf(demo),
): { draft: Draft } | { faults: Record<string, string> } {
  const faults: Record<string, string> = {};
  const [number, to, town] = [typed.number.trim(), typed.to.trim(), typed.town.trim()];
  if (!number) faults.number = "Give the order a number.";
  if (!to) faults.to = "Say who it is for.";
  if (!town) faults.town = "Say where it goes.";
  for (const [n, stop] of route.stops.entries()) {
    if (!stop.name.trim()) faults[`stop${n}`] = "Name this stop.";
    if (!stop.place.trim()) faults[`place${n}`] = "Say where it is.";
  }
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
  const stops = route.stops.map((stop) => ({ name: stop.name.trim(), place: stop.place.trim() }));
  return {
    draft: { orderFile, stops: [...stops, { name: to, place: town }], trips: timed(route.trips, demo) },
  };
}
/** What the first step has nothing to say about: the stops of the second one. */
const ofRoute = (fault: string) => /^(stop|place)\d+$/.test(fault);

const GOODS = ["Insulin pens", "HPV vaccine", "Measles vaccine", "Blood samples", "Eye drops"];
const UNITS = ["doses", "vials", "pens", "packs", "boxes", "bags"];
/** A number nobody has to think up: the day and the time, as 1231-1318. */
export const suggested = (now: number) =>
  new Date(now).toISOString().slice(5, 16).replace(/[-:]/g, "").replace("T", "-");
/** An order to try the form with. The names are the demo's, and nobody's. */
export const example = (now: number): { typed: TypedOrder; from: Route["stops"][number] } => ({
  typed: {
    number: suggested(now),
    goods: [{ name: "HPV vaccine", quantity: "400", unit: "doses" }],
    to: "Harbor Street Clinic",
    town: "North point",
    needBy: inDays(now, 7),
    note: "",
  },
  from: { name: "Sorrel Biologics", place: "West pier" },
});

const empty = { number: "", to: "", town: "", needBy: "", note: "" };
const blank = (id: number): Line => ({ id, name: "", quantity: "", unit: "" });
/** The second step's place in the browser's history, so that its Back button leads to the first one. */
const ROUTE = "#route";
type Faults = Record<string, string>;
/** What is wrong with the fields, without what has just been changed. */
export const settled = (faults: Faults, changed: (field: string) => boolean): Faults =>
  Object.fromEntries(Object.entries(faults).filter(([field]) => !changed(field)));
/** What is said of each line of goods counts by its place, so it goes when a line does. */
export const ofGoods = (field: string) => /\d$/.test(field);

export function OrderView(props: {
  saving: boolean;
  sorry?: ReactNode;
  /** Whether the demo's shipper writes it. */
  demo?: boolean;
  /** The order that this one starts as a copy of. Null when it could not be read. */
  start?: Copy | null;
  /** How many trips its shipment can have. */
  most?: number;
  /** The step it opens at. */
  at?: 1 | 2;
  onSave(draft: Draft): void;
}) {
  const { saving, sorry, demo = false, start, most = 6, onSave } = props;
  const [step, setStep] = useState<1 | 2>(props.at ?? 1);
  const [typed, setTyped] = useState(() => {
    const { goods: _, ...rest } = start?.typed ?? { ...empty, goods: [] };
    return rest;
  });
  const [goods, setGoods] = useState<Line[]>(() =>
    start?.typed.goods.length ? start.typed.goods.map((g, id) => ({ id, ...g })) : [blank(0)],
  );
  const [route, setRoute] = useState<Route>(() => start?.route ?? routeOf(demo));
  const [noted, setNoted] = useState(!!typed.note);
  /** The trip whose form is open, counted from 0. */
  const [open, setOpen] = useState<number>();
  const [faults, setFaults] = useState<Faults>({});
  const next = useRef(Math.max(1, goods.length));
  const page = useRef<HTMLDivElement>(null);
  const note = useId();
  const beside = useFits(BESIDE);
  /** A field that is being changed is not wrong any more. The next press reads it again. */
  const mended = (field: string) => setFaults((last) => settled(last, (at) => at === field));
  const set = (key: keyof typeof typed) => (value: string) => {
    mended(key);
    setTyped((last) => ({ ...last, [key]: value }));
  };
  const line = (id: number, key: keyof Omit<Line, "id">) => (value: string) => {
    mended(`${key}${goods.findIndex((g) => g.id === id)}`);
    setGoods((last) => last.map((g) => (g.id === id ? { ...g, [key]: value } : g)));
  };

  // The browser's own Back and Forward move between the two steps, so a swipe on a phone loses nothing.
  useEffect(() => {
    const moved = () => setStep(location.hash === ROUTE ? 2 : 1);
    addEventListener("popstate", moved);
    return () => removeEventListener("popstate", moved);
  }, []);
  const first = useRef(true);
  // biome-ignore lint/correctness/useExhaustiveDependencies: each step starts at its own headline
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    scrollTo(0, 0);
    page.current?.querySelector<HTMLElement>("h1")?.focus({ preventScroll: true });
  }, [step]);

  const read = () => readTyped({ ...typed, goods }, Date.now(), demo, route);
  /** Shows what is wrong and puts the cursor in the first field of it. */
  function wrong(found: Faults) {
    setFaults(found);
    requestAnimationFrame(() => page.current?.querySelector<HTMLElement>("[aria-invalid]")?.focus());
  }
  function toRoute(event: FormEvent) {
    event.preventDefault();
    const now = read();
    const found = Object.entries("faults" in now ? now.faults : {}).filter(([key]) => !ofRoute(key));
    if (found.length) return wrong(Object.fromEntries(found));
    setFaults({});
    history.pushState(history.state, "", ROUTE);
    setStep(2);
  }
  function save() {
    if (saving || open !== undefined) return;
    const now = read();
    if ("draft" in now) {
      setFaults({});
      return onSave(now.draft);
    }
    // A date can run out while the route is written.
    if (Object.keys(now.faults).some((key) => !ofRoute(key))) setStep(1);
    wrong(now.faults);
  }
  /** One more stop before the destination, with nothing in it yet. */
  function addStop() {
    const added = addTrip({ orderFile: "", stops: [...route.stops, NEW_STOP], trips: route.trips });
    setRoute({ stops: [...route.stops, { name: "", place: "" }], trips: added.trips });
  }
  /** Takes a stop off the route, and the trip that leaves it. */
  function dropStop(n: number) {
    // What was wrong is said by a place's number, and the places after it get new ones.
    setFaults({});
    setOpen(undefined);
    setRoute(({ stops, trips }) => ({
      stops: stops.filter((_, i) => i !== n),
      trips: trips.filter((_, i) => i !== n),
    }));
  }
  const stopTo = (n: number, key: "name" | "place") => (value: string) => {
    mended(`${key === "name" ? "stop" : "place"}${n}`);
    setRoute((last) => ({
      ...last,
      stops: last.stops.map((stop, i) => (i === n ? { ...stop, [key]: value } : stop)),
    }));
  };

  /** Nothing is written yet, so an example takes nobody's words away. */
  const untouched =
    !start &&
    !Object.values(typed).some(Boolean) &&
    !goods.some((g) => g.name || g.quantity || g.unit) &&
    !route.stops.some((stop) => stop.name || stop.place);
  function fill() {
    const { typed: whole, from } = example(Date.now());
    const { goods: some, ...rest } = whole;
    setFaults({});
    setTyped(rest);
    setGoods(some.map((g) => ({ ...g, id: next.current++ })));
    setRoute((last) => ({ ...last, stops: last.stops.map((stop, n) => (n ? stop : from)) }));
    // The button goes with the press, and what comes next is the way on.
    requestAnimationFrame(() =>
      page.current?.querySelector<HTMLElement>(".press.main")?.focus({ preventScroll: true }),
    );
  }

  const copied = start ? (
    <p className="note copied">
      Copied from order {start.number}, with its goods, its stops and its prices. No company comes with
      it, so invite each one again.
    </p>
  ) : (
    start === null && (
      <p className="note copied">The other order could not be read, so this one starts empty.</p>
    )
  );
  const stopFields = (n: number) => (
    <fieldset className="duo">
      <legend>{n ? "Then to" : "From"}</legend>
      <Field
        label={`Stop ${n + 1}, company`}
        inside="Company"
        value={route.stops[n]?.name ?? ""}
        onChange={stopTo(n, "name")}
        fault={faults[`stop${n}`]}
        max={60}
      />
      <Field
        label={`Stop ${n + 1}, town or place`}
        inside="Town or place"
        value={route.stops[n]?.place ?? ""}
        onChange={stopTo(n, "place")}
        fault={faults[`place${n}`]}
        max={80}
      />
    </fieldset>
  );
  return (
    <div className="calm">
      <div className="words" ref={page}>
        <p className="role">New order, step {step} of 3</p>
        {step === 1 ? (
          <>
            <h1 tabIndex={-1}>What are you sending?</h1>
            <p className="lead">
              It travels sealed, at 2 to 8&nbsp;°C. Each carrier proves that for its own trip.
            </p>
            {copied}
            {untouched && (
              <p className="quick">
                <button type="button" onClick={fill}>
                  Fill in an example
                </button>
              </p>
            )}
            <form className="steps" onSubmit={toRoute} noValidate>
              <fieldset className="goods">
                <legend className="vh">Goods</legend>
                {goods.map((g, n) => (
                  <div className="trio" key={g.id}>
                    <Field
                      label="What"
                      value={g.name}
                      onChange={line(g.id, "name")}
                      fault={faults[`name${n}`]}
                      max={60}
                      like="Insulin"
                      offers={GOODS}
                      focus={n === 0 || g.id >= (start?.typed.goods.length || 1)}
                    />
                    <Field
                      label="How many"
                      value={g.quantity}
                      onChange={line(g.id, "quantity")}
                      fault={faults[`quantity${n}`]}
                      max={9}
                      like="400"
                      numeric
                    />
                    <Field
                      label="Unit"
                      value={g.unit}
                      onChange={line(g.id, "unit")}
                      fault={faults[`unit${n}`]}
                      max={20}
                      like="doses"
                      offers={UNITS}
                    />
                    {goods.length > 1 && (
                      <button
                        type="button"
                        className="link"
                        aria-label={`Remove line ${n + 1}`}
                        onClick={() => {
                          setFaults((last) => settled(last, ofGoods));
                          setGoods((last) => last.filter((x) => x.id !== g.id));
                        }}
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
                    Add another item
                  </button>
                ) : (
                  <small className="fine">20 lines is the most one order can hold.</small>
                )}
              </fieldset>
              <div className="duo">
                <Field
                  label="Deliver to"
                  value={typed.to}
                  onChange={set("to")}
                  fault={faults.to}
                  max={60}
                  like="City Clinic"
                />
                <Field
                  label="Town or place"
                  value={typed.town}
                  onChange={set("town")}
                  fault={faults.town}
                  max={80}
                  like="Leeds"
                />
              </div>
              <div className="duo dated">
                <When
                  label="Needed by, in UTC"
                  value={typed.needBy}
                  onChange={set("needBy")}
                  fault={faults.needBy}
                />
                <div>
                  <Field
                    label="Order number"
                    value={typed.number}
                    onChange={set("number")}
                    fault={faults.number}
                    hint={start ? "The copy needs a number of its own." : undefined}
                    max={20}
                    like="A-1042"
                  />
                  <div className="quick">
                    <button type="button" onClick={() => set("number")(suggested(Date.now()))}>
                      Suggest one
                    </button>
                  </div>
                </div>
              </div>
              {noted ? (
                <div className="entry">
                  <label htmlFor={note}>Note. {NOTE_READERS}</label>
                  <textarea
                    id={note}
                    rows={3}
                    // biome-ignore lint/a11y/noAutofocus: the press on "Add a note" asks for it
                    autoFocus={!start?.typed.note}
                    value={typed.note}
                    aria-invalid={faults.note ? true : undefined}
                    aria-describedby={faults.note ? `${note}-fault` : undefined}
                    onChange={(event) => set("note")(plainText(event.target.value, true))}
                  />
                  {faults.note && (
                    <small id={`${note}-fault`} className="fault">
                      {faults.note}
                    </small>
                  )}
                </div>
              ) : (
                <button type="button" className="link start" onClick={() => setNoted(true)}>
                  Add a note
                </button>
              )}
              <p className="fine">
                {WHO_READS} {FINGERPRINT}
              </p>
              <div className="act bar">
                <button type="submit" className="press main">
                  Next: the route
                </button>
              </div>
            </form>
          </>
        ) : (
          <>
            <h1 tabIndex={-1}>Which way does it go?</h1>
            <p className="lead">
              Every stop signs for the box. Every trip has its own price. Times run from the lock.
            </p>
            {copied}
            <ol className="route" aria-label="Stops and trips, in order">
              {route.stops.map((_, n) => {
                const trip = route.trips[n];
                const { mode, ...terms } = trip ?? (route.trips[0] as Route["trips"][number]);
                return [
                  // biome-ignore lint/suspicious/noArrayIndexKey: a stop is its place in the route
                  <li key={`stop${n}`} className="halt">
                    <Disc />
                    {stopFields(n)}
                    {n > 0 && (
                      <button
                        type="button"
                        className="link corner"
                        aria-label={`Remove stop ${n + 1}`}
                        onClick={() => dropStop(n)}
                      >
                        Remove
                      </button>
                    )}
                  </li>,
                  trip && (
                    // biome-ignore lint/suspicious/noArrayIndexKey: a trip is its place in the route
                    <li key={`trip${n}`} className="ride" id={`trip-${n + 1}`}>
                      <div className="name">
                        <h2>
                          Trip {n + 1}
                          {byWords(mode)}, {xlm(tripTotal({ terms }))} XLM
                        </h2>
                        {open === undefined && (
                          <button
                            type="button"
                            className="link"
                            aria-label={`Change trip ${n + 1}`}
                            onClick={() => setOpen(n)}
                          >
                            Change
                          </button>
                        )}
                      </div>
                      {open === n ? (
                        <TripForm
                          terms={terms}
                          mode={mode}
                          now={Math.floor(Date.now() / 1000)}
                          save={`Save trip ${n + 1}`}
                          busy={false}
                          onCancel={() => setOpen(undefined)}
                          onSave={(to, way) => {
                            setRoute((last) => ({
                              ...last,
                              trips: last.trips.map((t, i) => (i === n ? { ...to, mode: way } : t)),
                            }));
                            setOpen(undefined);
                          }}
                        />
                      ) : (
                        <div className="holds">
                          <p className="price">
                            {xlm(BigInt(terms.pickupFee))} at pickup, {xlm(BigInt(terms.deliveryFee))} at
                            delivery, {xlm(BigInt(terms.bonus))} if sealed and cold.
                          </p>
                          <p className="dues">{deadlineWords({ terms }, 0)}</p>
                        </div>
                      )}
                    </li>
                  ),
                ];
              })}
              <li className="halt">
                <Disc />
                <div className="name">
                  <h2>To {typed.to}</h2>
                  <p>{typed.town}</p>
                </div>
              </li>
            </ol>
            {route.trips.length < most ? (
              <button type="button" className="link" onClick={addStop}>
                Add a stop before the last
              </button>
            ) : (
              <p className="fine">{mostWords(most)}</p>
            )}
            <p className="fine under">
              The first prices and times are only a start. Change them before you invite anybody.
            </p>
            <p className="fine only-here">{ONLY_HERE}</p>
            <p className="fine">{KEPT_HERE}</p>
            {sorry && (
              <p className="note" role="alert">
                {sorry}
              </p>
            )}
            <div className="act bar">
              <button
                type="button"
                className="press main"
                aria-disabled={open !== undefined || undefined}
                aria-busy={saving || undefined}
                onClick={save}
              >
                {saving && <i className="wait" aria-hidden="true" />}
                {saving ? "Saving the order" : "Next: the companies"}
              </button>
              <button type="button" className="link" onClick={() => history.back()}>
                Back
              </button>
              <p className="fine" role="status">
                {open === undefined
                  ? "Nothing is locked and nobody is asked yet."
                  : `Save trip ${open + 1} or cancel it first.`}
              </p>
            </div>
          </>
        )}
      </div>
      {beside !== false && (
        <div className="art">
          <RouteArt
            stops={[
              ...route.stops.map((stop, n) => ({
                name: stop.name || (n ? `Stop ${n + 1}` : "Where it starts"),
                place: stop.place,
              })),
              { name: typed.to || "Where it goes", place: typed.town },
            ]}
            legs={route.trips.map(({ mode, ...terms }, n) => ({
              who: `Trip ${n + 1}`,
              what: [mode !== "other" && MODES[mode], `${xlm(tripTotal({ terms }))} XLM`]
                .filter(Boolean)
                .join(", "),
              way: "plan",
            }))}
            box={{ stop: 0 }}
            caption="The route as you write it. Not a map."
          />
        </div>
      )}
    </div>
  );
}

/** An order is sent only after this browser kept it. What was typed never goes to the server at all. */
export const NOT_KEPT_ORDER =
  "This browser could not keep the order. What you typed was not sent to anybody. Free some space or use another browser, then press again.";
/** After "Delete the keys" no press helps any more. That fault says so itself. */
export const notKept = (fault: StoreFault) =>
  fault.message === KEYS_DELETED ? KEYS_DELETED : NOT_KEPT_ORDER;
/**
 * Saves a new order, and makes sure that this browser holds its text: that is what it seals and locks for, whatever the
 * server shows later. Throws StoreFault when the browser did not keep it. Returns the shipment's id.
 */
export async function saveOrder({ api, held }: Pick<Office, "api" | "held">, draft: Draft, key: string) {
  const { id, orderFile } = await api.create(draft, key);
  // The adapter has no other way to write an order. Should one ever come back that the server can read, it goes again.
  if (!isRef(id)) {
    await api.remove(id).catch(() => {});
    throw new ShipFault(409, "NOT_PRIVATE", NOT_PRIVATE);
  }
  // The adapter kept the text before it sent anything. What it answers is what this browser holds.
  if (!orderFile || held(id)?.order !== orderFile) throw new StoreFault();
  return id;
}

/**
 * The presses of one order page. The same order pressed twice goes out under one idempotency key, so it stays one
 * shipment, also when the first answer never came or this browser did not keep the order.
 */
export function orderPresses(newKey: () => string = () => crypto.randomUUID()) {
  let last = { body: "", key: "" };
  return (office: Pick<Office, "api" | "held">, draft: Draft) => {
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

/** Write an order. Saving it opens its plan. copy: the shipment that it starts as a copy of. */
export function OrderForm({ copy }: { copy?: string }) {
  const office = useOffice();
  useHeader(office, null);
  /** Whose order is being written. A new sign-in as the same company loses nothing of it, and no other one sees it. */
  const [writer, setWriter] = useState<string>();
  const now = office?.me.signer.address;
  if (now && now !== writer) setWriter(now);
  if (office === null) return <SignedOut />;
  if (!staysWritten(writer, office, stored().wallet?.address)) return <Loading />;
  return <Writing key={writer} office={office} copy={copy} />;
}
function Writing({ office, copy }: { office: Office | null | undefined; copy?: string }) {
  const online = useOnline();
  const router = useRouter();
  const [saving, setSaving] = useState(false);
  // What was said before a sign-in is answered by it.
  const [sorry, setSorry] = useOfTurn<ReactNode>(useTurn());
  const [press] = useState(() => orderPresses());
  /** Undefined while the other order is read. It is read once, and what is typed after that stays. */
  const [start, setStart] = useState<Copy | null>();
  useEffect(() => {
    if (!copy || !office || start !== undefined) return;
    let gone = false;
    office.api.get(copy).then(
      (from) =>
        !gone &&
        setStart(from.role === "shipper" ? copyOf(from, office.held(copy)?.order, Date.now()) : null),
      () => !gone && setStart(null),
    );
    return () => {
      gone = true;
    };
  }, [copy, office, start]);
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
      // The next press sends the same key, so it stays one shipment, also when the server has it by now.
      setSorry(
        fault instanceof StoreFault ? (
          notKept(fault)
        ) : (
          <SorryLine fault={fault} who={office.me.name} online={navigator.onLine} />
        ),
      );
      setSaving(false);
    }
  }
  if (copy && start === undefined) return <Loading />;
  const demo = !!office && isDemo(office.me);
  const most = office ? mostTrips(office.me) : undefined;
  return <OrderView {...{ saving, sorry, demo, start, most }} onSave={save} />;
}
