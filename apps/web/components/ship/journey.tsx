"use client";

// What the screens of a trip share: who is acting, the map, what the trip pays, the one thing to do, and the other
// trips of the order.
import type { Shipment, Trip } from "@steed/sdk/shipment-wire";
import { Check } from "lucide-react";
import Link from "next/link";
import { type KeyboardEvent, type ReactNode, useEffect, useState } from "react";
import { boxAt, boxLeft } from "../../lib/ship/board";
import type { SlipProps } from "../../lib/ship/types";
import { statusTone, statusWords, xlm } from "../../lib/ship/words";
import { amountsFor } from "./apart";
import { Coins, wayOf } from "./coins";
import { useSpoken } from "./desk";
import { LiveMap } from "./live-map";
import { mapFacts } from "./map-facts";
import { RouteArt, routeOf } from "./route-art";
import { StripMap } from "./strip-map";
import { LEAST_SECS, nameOf, type Stub, stubsOf } from "./ticket";
import "./trip.css";

/** The company whose turn it is, over the headline. */
export const Role = ({ children }: { children: ReactNode }) => (
  <p className="role">
    <svg viewBox="0 0 22 14" aria-hidden="true">
      <path d="M1 5.2v3.4c0 2.5 4.5 4.6 10 4.6s10-2.1 10-4.6V5.2" />
      <ellipse cx="11" cy="5.2" rx="10" ry="4.4" />
    </svg>
    <span>{children}</span>
  </p>
);
/** Whether a line says who is acting. Then it stands over the headline. Any other line stands beside the button. */
export const isRole = (who: string) => who.startsWith("You are ");

/** The way the box travels: the live map, and the stops in order for everyone the map cannot be drawn for. */
export function Chart({
  shipment,
  now,
  focus,
  note,
}: {
  shipment: Shipment;
  now: number;
  /** The trip this screen is about. */
  focus?: number;
  note?: string;
}) {
  const facts = mapFacts({ ...shipment, now, focus });
  const box = boxLeft(shipment) ? null : boxAt(shipment);
  const holder = box?.stop ? box.stop.company?.address : box?.trip.carrier?.address;
  // The drawing is for the eye, beside the words. The list says the same, and on a phone it takes its place.
  const drawn = (
    <div className="drawn">
      <RouteArt
        {...routeOf(shipment, now, focus)}
        caption={`${note ? `${note} ` : ""}${
          facts ? "The demo's route. Not a map." : "The route as its shipper wrote it. Not a map."
        }`}
      />
      <StripMap
        stops={shipment.stops}
        trips={shipment.trips}
        box={box && holder ? { with: holder, since: box.since } : null}
        now={now}
        tripCount={shipment.tripCount}
      />
    </div>
  );
  return (
    <div className="chart">
      <div>
        {facts ? (
          <LiveMap
            facts={facts}
            full
            caption={`${note ? `${note} ` : ""}Invented places on a real bay. The picture is illustrative. Map data: U.S. Geological Survey.`}
          >
            {drawn}
          </LiveMap>
        ) : (
          drawn
        )}
      </div>
    </div>
  );
}

const by = { boat: " by boat", truck: " by truck", drone: " by drone", other: "" } as const;
const total = (stubs: readonly Stub[], is?: Stub["is"]) =>
  stubs.reduce((sum, stub) => (is === undefined || stub.is === is ? sum + stub.amount : sum), 0n);
const expired = (trip: Trip, now: number) =>
  (trip.status === "open" && now >= trip.terms.pickupBy) ||
  (trip.status === "moving" && now >= trip.terms.deliverBy) ||
  (trip.status === "delivered" && now >= (trip.deliveredAt ?? 0) + trip.terms.proveSecs);
const captions = {
  due: ["at pickup", "at delivery", "if proven sealed and cold"],
  paid: ["paid at pickup", "paid at delivery", "paid for the proof"],
} as const;
function caption(trip: Trip, stub: Stub, n: number, late: boolean): string {
  if (stub.is === "paid") return captions.paid[n] ?? "";
  if (stub.is === "back")
    return n === 2 && trip.status === "refunded" && trip.deliveredAt !== null
      ? "no proof filed, back to the shipper"
      : "back to the shipper";
  if (!late) return captions.due[n] ?? "";
  if (trip.status === "open") return n ? "not earned" : "not picked up";
  if (trip.status === "moving") return n === 1 ? "not signed for" : "not earned";
  return "no proof filed";
}

/** What one trip pays: its three parts, what each waits for or who has it, and where the trip stands. */
export function Pay({ trip, now, of }: { trip: Trip; now: number; of?: number }) {
  const stubs = stubsOf(trip);
  const carrier = nameOf(trip.carrier);
  const which = `Trip ${trip.position}${of && of > 1 ? ` of ${of}` : ""}${by[trip.mode]}`;
  const late = expired(trip, now);
  const back = total(stubs, "back") > 0n;
  const said =
    stubs[0]?.is === "plan"
      ? `will pay ${carrier} ${xlm(total(stubs))} XLM`
      : late
        ? `holds ${xlm(total(stubs, "due"))} XLM that ${carrier} did not earn`
        : back
          ? total(stubs, "paid") > 0n
            ? `paid ${carrier} ${xlm(total(stubs, "paid"))} of ${xlm(total(stubs))} XLM`
            : `is over. All ${xlm(total(stubs))} XLM went back to the shipper`
          : total(stubs, "due") === 0n
            ? `paid ${carrier} ${xlm(total(stubs))} XLM`
            : `pays ${carrier} ${xlm(total(stubs))} XLM`;
  return (
    <section className="pay" aria-label="What this trip pays">
      <h2>
        {which} {said}
      </h2>
      <p className="state">
        <i className={`way ${wayOf(trip)}`} aria-hidden="true" />
        <span className="now" data-tone={statusTone(trip, now)}>
          {statusWords(trip, now)}
        </span>
      </p>
      <Coins
        coins={stubs.map((stub, n) => {
          const is = stub.is === "due" && late ? "late" : stub.is;
          return {
            key: captions.due[n] ?? "",
            amount: stub.amount,
            is,
            words: (
              <>
                {caption(trip, stub, n, late)}
                {is === "due" && stub.clock !== undefined && stub.clock < LEAST_SECS && (
                  <small>
                    {stub.clock} of {LEAST_SECS} s
                  </small>
                )}
              </>
            ),
          };
        })}
      />
    </section>
  );
}

/** One trip in a line: how it stands in words and as a piece of the map's line, and what of its money was paid. */
export function TripRow({ trip, now, children }: { trip: Trip; now: number; children?: ReactNode }) {
  const stubs = stubsOf(trip);
  const paid = total(stubs, "paid");
  const open = stubs[0]?.is === "plan" || (paid === 0n && total(stubs, "back") === 0n);
  return (
    <li className={trip.live ? undefined : "old"}>
      <i className={`way ${wayOf(trip)}`} aria-hidden="true" />
      <div className="what">
        <p>
          <b>
            Trip {trip.position}, {nameOf(trip.carrier)}
          </b>{" "}
          <span className="now" data-tone={statusTone(trip, now)}>
            {statusWords(trip, now)}
          </span>
        </p>
        {children}
      </div>
      <p className="sum">
        {open ? (
          <>
            <b>{xlm(total(stubs))}</b> <span>XLM</span>
          </>
        ) : (
          <>
            <b>{xlm(paid)}</b> <span>of {xlm(total(stubs))} XLM paid</span>
          </>
        )}
      </p>
    </li>
  );
}

/** A quieter way out: a press on this page, or another page. id: it stays the same way when its words change. */
export type Way = { label: string; id?: string } & ({ onPress(): void } | { href: string });
/** A key that is held down presses once. The next step can stand on the same button. */
const once = (event: KeyboardEvent) => event.repeat && event.preventDefault();
/**
 * The one thing you can do now, and what the last press did. An empty action has no button. off: it cannot be pressed
 * yet, and its words say why. ways are the quieter ways out, under it. children stand over it: what has to be read first.
 */
export function Act({
  who,
  action,
  small,
  done,
  wrong,
  busy,
  off = false,
  onPress,
  ways = [],
  children,
}: SlipProps & { off?: boolean; ways?: Way[]; children?: ReactNode }) {
  const still = busy || off;
  useSpoken({ who, action, done, busy: still });
  return (
    <section className="act" aria-label="What you can do" data-busy={still || undefined}>
      {done && (
        <p className="done">
          {!wrong && <Check aria-hidden="true" />}
          <span>{done}</span>
        </p>
      )}
      {!isRole(who) && who && <p className="who">{who}</p>}
      {children}
      {action && (
        <button
          type="button"
          className="press main"
          aria-disabled={still}
          aria-busy={busy || undefined}
          onKeyDown={once}
          onClick={still ? undefined : onPress}
        >
          {busy && <span className="wait" aria-hidden="true" />}
          {action}
        </button>
      )}
      {ways.length > 0 && (
        <p className="ways">
          {ways.map((way) =>
            "href" in way ? (
              <Link className="link" key={way.label} href={way.href}>
                {way.label}
              </Link>
            ) : (
              <button
                type="button"
                className="link"
                key={way.id ?? way.label}
                onKeyDown={once}
                onClick={way.onPress}
              >
                {way.label}
              </button>
            ),
          )}
        </p>
      )}
      {small && <p className="fine">{small}</p>}
    </section>
  );
}

/** What a passkey's prompt is about to pay, over the button that opens it. Nothing for a company without a passkey. */
export function Amounts(given: {
  signers: Parameters<typeof amountsFor>[0];
  pays: Parameters<typeof amountsFor>[1];
}) {
  const words = amountsFor(given.signers, given.pays);
  return words ? <p className="device">{words}</p> : null;
}

/** Whether the last copy worked. A yes stands for some seconds: the clipboard holds something else soon after. */
export function useCopied() {
  const [copied, setCopied] = useState<boolean>();
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(undefined), 4000);
    return () => clearTimeout(timer);
  }, [copied]);
  return [copied, setCopied] as const;
}

/** An address of its own in a field, and a button that puts it on the clipboard. */
type CopyProps = { value: string; label: string; button?: string; onPress?(): void };
export function Copy({ value, label, button, onPress }: CopyProps) {
  const [copied, setCopied] = useCopied();
  return (
    <div className="copy">
      <input readOnly value={value} aria-label={label} onFocus={(event) => event.target.select()} />
      {button && (
        <button
          type="button"
          className="press"
          onClick={() => {
            onPress?.();
            (navigator.clipboard?.writeText(value) ?? Promise.reject()).then(
              () => setCopied(true),
              () => setCopied(false),
            );
          }}
        >
          {copied ? "Copied" : button}
        </button>
      )}
      {copied === false && <small role="alert">Copy it from the field.</small>}
    </div>
  );
}
