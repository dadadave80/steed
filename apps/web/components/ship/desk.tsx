"use client";

import type { Money } from "@steed/sdk/shipment";
import type { Trip } from "@steed/sdk/shipment-wire";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { asking } from "../../lib/ship/asking";
import type { Seat, SlipProps } from "../../lib/ship/types";
import { xlm } from "../../lib/ship/words";
import { waitWords } from "./apart";
import { useNews } from "./focus";
import { useSay } from "./frame";
import { useOwn } from "./sign-in";

type Said = Pick<SlipProps, "done" | "who" | "action">;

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

/** Speaks what a press did and what is next, once for each change. */
export function useSpoken({
  who,
  action,
  done,
  busy,
}: Pick<SlipProps, "who" | "action" | "done" | "busy">) {
  const say = useSay();
  const last = useRef<Said>({ done, who, action });
  useNews(!!busy);
  useEffect(() => {
    // The button's words while it waits are not a next step.
    if (busy) return;
    const now = { done, who, action };
    const before = last.current;
    last.current = now;
    const text = spoken(before, now);
    if (text) say(text);
  }, [done, who, action, busy, say]);
  useEffect(() => {
    if (!busy) return;
    last.current = pressed(last.current);
    say(`${action}.`);
  }, [busy, action, say]);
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
