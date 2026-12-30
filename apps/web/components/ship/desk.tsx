"use client";

import type { Money } from "@steed/sdk/shipment";
import type { Trip } from "@steed/sdk/shipment-wire";
import { ArrowRight, Check } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { asking } from "../../lib/ship/asking";
import type { DeskProps, Seat, SlipProps } from "../../lib/ship/types";
import { xlm } from "../../lib/ship/words";
import { waitWords } from "./apart";
import { useSay } from "./frame";
import { useOwn } from "./sign-in";
import { Ticket } from "./ticket";

type Said = Pick<SlipProps, "done" | "who" | "action">;
/** more is a second, smaller way out, beside the small print. */
export type SlipMore = SlipProps & { more?: ReactNode };

const start = (text: string) => text.charAt(0).toLowerCase() + text.slice(1);
/** What the live region says after a press: what was done, who you are now, what is next. */
export function spoken(before: Said, now: Said): string {
  const next = now.who !== before.who || now.action !== before.action;
  return [
    now.done !== before.done && now.done,
    now.who !== before.who && now.who.replace(/^You are /, "You are now "),
    next && now.action && `Next: ${start(now.action)}.`,
  ]
    .filter(Boolean)
    .join(" ");
}

/** A new press wipes the last result, so the same words are spoken again when they are the answer again. */
export const pressed = (last: Said): Said => ({ ...last, done: null });

const nobodyAsked = () => null;
/**
 * The small print while a press is on its way, and null when none is. The person's own company is asked first, so the
 * ledger is not named before something was sent to it. Ten seconds after that the ledger is called slow. me: the
 * company that signs. meanwhile: what the page says until somebody is asked.
 */
export function useWait(
  busy: boolean,
  me: Partial<Pick<Seat, "signer">> | null,
  trips: readonly Trip[],
  meanwhile?: string,
): string | null {
  const own = useOwn()?.address === (me?.signer?.address ?? "");
  const at = useSyncExternalStore(asking.watch, asking.now, nobodyAsked);
  const waits = busy && (own ? at?.step === "sent" : meanwhile === undefined);
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (!waits) return;
    const timer = setTimeout(() => setSlow(true), 10_000);
    return () => {
      clearTimeout(timer);
      setSlow(false);
    };
  }, [waits]);
  useEffect(() => {
    if (!busy) return;
    // A sign-in asks too, and no press of a page waits for that.
    asking.over();
    return asking.over;
  }, [busy]);
  return busy ? waitWords({ own, at, slow, meanwhile, trips }) : null;
}

/** Speaks what a press did and what is next, once for each change. Answers how often another company came to act. */
export function useSpoken({
  who,
  action,
  done,
  busy,
}: Pick<SlipProps, "who" | "action" | "done" | "busy">): number {
  const say = useSay();
  const last = useRef<Said>({ done, who, action });
  const [turns, setTurns] = useState(0);
  useEffect(() => {
    // The button's words while it waits are not a next step.
    if (busy) return;
    const now = { done, who, action };
    const before = last.current;
    last.current = now;
    const text = spoken(before, now);
    if (text) say(text);
    if (before.who !== who) setTurns((n) => n + 1);
  }, [done, who, action, busy, say]);
  useEffect(() => {
    if (!busy) return;
    last.current = pressed(last.current);
    say(`${action}.`);
  }, [busy, action, say]);
  return turns;
}

/** Who you are, the one thing you can do now, and what the last press did. An empty action has no button. */
export function Slip({ who, action, small, done, wrong, busy, onPress, more }: SlipMore) {
  const root = useRef<HTMLElement>(null);
  const turns = useSpoken({ who, action, done, busy });
  useEffect(() => {
    if (turns && !matchMedia("(prefers-reduced-motion: reduce)").matches)
      root.current?.animate([{ translate: "0 100%" }, { translate: "0 0" }], {
        duration: 380,
        easing: "cubic-bezier(0.18, 0.8, 0.2, 1)",
      });
  }, [turns]);
  return (
    <section className="slip" aria-label="What you can do" data-busy={busy || undefined} ref={root}>
      {done && (
        <p className="done">
          {!wrong && <Check aria-hidden="true" />}
          <span>{done}</span>
        </p>
      )}
      <p className="who">{who}</p>
      {action && (
        <button type="button" className="go" aria-disabled={busy} onClick={busy ? undefined : onPress}>
          {action}
          {!busy && <ArrowRight aria-hidden="true" />}
        </button>
      )}
      {(small || more) && (
        <p className="fine">
          {small} {more}
        </p>
      )}
    </section>
  );
}

type Part = { label: string; phone: string; stroops: bigint };
/** The terms of the money line. With as "carrier", money is that carrier's own. "To lock" gives way to "Back to shipper", and both show when both hold something. */
export function moneyLine(money: Money, as?: "shipper" | "carrier"): Part[] {
  const parts: Part[] = [
    { label: "Locked", phone: "Locked", stroops: money.locked },
    {
      label: as === "carrier" ? "You have" : "Carriers have",
      phone: as === "carrier" ? "You have" : "Carriers",
      stroops: money.carriers,
    },
  ];
  if (money.toLock === 0n || money.back > 0n)
    parts.unshift({
      label: as === "shipper" ? "Back to you" : "Back to shipper",
      phone: "Returned",
      stroops: money.back,
    });
  if (money.toLock > 0n) parts.unshift({ label: "To lock", phone: "To lock", stroops: money.toLock });
  return parts;
}

/**
 * Movements in and out of the waybills, not balances. The amounts always add up to the last one. A carrier is given the
 * money of its own trips only, and the sum says so. only: the number of the one trip whose money this is.
 */
export function MoneyLine({
  money,
  as,
  only,
}: {
  money: Money;
  as?: "shipper" | "carrier";
  only?: number;
}) {
  return (
    <dl className="tally">
      {moneyLine(money, as).map((part, n) => (
        <div key={part.label}>
          <dt>
            {n > 0 && <span aria-hidden="true">+</span>}
            <span className="lg">{part.label}</span>
            <span className="sh">{part.phone}</span>
          </dt>
          <dd>{xlm(part.stroops)}</dd>
        </div>
      ))}
      <div className="sum">
        <dt>
          <span aria-hidden="true">=</span>
          <span className="vh">total</span>
        </dt>
        <dd>
          {xlm(money.toLock + money.back + money.locked + money.carriers)} XLM
          {as === "carrier" ? ", your trips only" : only && `, trip ${only} only`}
        </dd>
      </div>
    </dl>
  );
}

/**
 * The money line, the trips and the slip. One trip is open and the others are folded: the one at position at, which the
 * slip acts on. Without it, the trip that moves, else the first that is not over, else the last. as says whose words the
 * money line uses. tripCount is the shipment's own count, because a member's list holds only its own trips.
 */
export function Desk({
  money,
  trips,
  slip,
  as,
  only,
  at,
  tripCount,
}: DeskProps & {
  slip: SlipMore;
  as?: "shipper" | "carrier";
  only?: number;
  at?: number;
  tripCount?: number;
}) {
  const over = ["cold", "warm", "refunded"];
  const live = trips.filter((trip) => trip.live);
  const open =
    live.find((trip) => trip.position === at) ??
    live.find((trip) => trip.status === "moving") ??
    live.find((trip) => !over.includes(trip.status)) ??
    live.at(-1);
  const many = trips.length > 4;
  const rail = useRef<HTMLOListElement>(null);
  const row = open && trips.indexOf(open);
  useEffect(() => {
    // A long rail scrolls sideways. The trip in play starts in view.
    const box = rail.current;
    const item = row === undefined ? null : (box?.children[row] as HTMLElement | undefined);
    if (box && item) box.scrollLeft = item.offsetLeft - box.offsetLeft;
  }, [row]);
  return (
    <section className="desk" aria-label="This shipment">
      <MoneyLine money={money} as={as} only={only} />
      <div className="deskrow">
        <ol
          className="rail"
          ref={rail}
          aria-label={`${trips.length === 1 ? "The trip" : "The trips"} of this shipment`}
          data-many={many || undefined}
          tabIndex={many ? 0 : undefined}
        >
          {trips.map((trip) => (
            <li key={`${trip.position}.${trip.attempt}`} data-open={trip === open || undefined}>
              <Ticket
                trip={trip}
                folded={trip !== open}
                of={tripCount && tripCount > 1 ? tripCount : undefined}
              />
            </li>
          ))}
        </ol>
        {live.length > 1 && (
          <p className="marks" aria-hidden="true">
            {live.map((trip) => (
              <i
                key={`${trip.position}.${trip.attempt}`}
                data-now={trip === open || undefined}
                data-is={trip.status}
              />
            ))}
          </p>
        )}
        <Slip {...slip} />
      </div>
    </section>
  );
}
