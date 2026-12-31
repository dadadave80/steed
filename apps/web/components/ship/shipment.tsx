"use client";

import { encodeLink, moneyOf, orderHash } from "@steed/sdk/shipment";
import type { Company, Shipment, Trip } from "@steed/sdk/shipment-wire";
import { WAYBILL_PIN } from "@steed/sdk/waybill-types";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Fragment, type ReactNode, useCallback, useEffect, useMemo, useState } from "react";
import { goTo, isDemo } from "../../lib/ship/acting";
import {
  arrived,
  CONDITIONS,
  capital,
  carrierName,
  deadline,
  liveTrips,
  lockedNow,
  needsYou,
  numberOf,
  plural,
  readReport,
  refundWaiting,
  refusalOf,
  shipmentWords,
  shortAddress,
  shortCount,
  tries,
  tripTotal,
  unlocked,
} from "../../lib/ship/board";
import { goesBack, inPlay, nextStep } from "../../lib/ship/next";
import {
  giveBack,
  pause,
  sorryWords,
  staleWords,
  useOffice,
  useOnline,
  usePolled,
} from "../../lib/ship/office";
import { ON } from "../../lib/ship/private/on";
import { StopFault, seatIn } from "../../lib/ship/private/stop";
import { vouch } from "../../lib/ship/private/vouch";
import {
  AGAIN,
  badReports,
  CLOSED,
  OLD_ORDER,
  pressFault,
  SHARE,
  unreadReports,
} from "../../lib/ship/private/words";
import { proven, receiptHref } from "../../lib/ship/sent";
import { saidNothing } from "../../lib/ship/store";
import { eachTurn } from "../../lib/ship/turn";
import type { Seat, SlipProps } from "../../lib/ship/types";
import { clock, day, hours, num, STATE_WORDS, statusWords, xlm } from "../../lib/ship/words";
import { MoneyLine, useWait } from "./desk";
import { useTarget } from "./focus";
import { Act, Chart, Copy, TripRow, type Way } from "./journey";
import { Loading, SignedOut, SorryPage, Stale, useHeader } from "./office-parts";
import { goodsOf, orderLines } from "./order-text";
import { Unbroken } from "./whole";

const nameOf = (company: Company | null | undefined, none = "Somebody") =>
  company ? (company.name ?? shortAddress(company.address)) : none;

/** The link that lets anyone check this shipment. Only the shipper holds its key, so only the shipper can make it. */
export function shareLink(shipment: Shipment, origin: string): string | null {
  const { key, shipmentId, orderFile, stops, trips, shipper } = shipment;
  const [from, to] = [stops[0]?.company, stops.at(-1)?.company];
  const waybillIds = trips.flatMap((t) => (t.waybillId && t.status !== "waiting" ? [t.waybillId] : []));
  if (!key || !shipmentId || !orderFile || !from || !to || !waybillIds.length) return null;
  return `${origin}/shipment/${shipmentId}#${encodeLink({
    contract: WAYBILL_PIN.contract,
    key,
    sponsor: shipper.address,
    origin: from.address,
    destination: to.address,
    orderHash: orderHash(new TextEncoder().encode(orderFile)),
    waybillIds,
    ...(shipment.privacy && { private: true as const }),
  })}`;
}

/** ledger: the time is the contract's own. The others are Steed's. */
export type Line = { at: number; who: string; what: string; you: boolean; ledger: boolean };
const did: Record<string, (position: string) => string> = {
  "order.written": () => "wrote the order.",
  "plan.changed": () => "changed the plan.",
  "invites.sent": () => "invited companies.",
  "invite.accepted": () => "accepted an invitation.",
  "invite.removed": () => "removed an invitation.",
  "shipment.sealed": () => "fixed the order. It can no longer change.",
  "waybill.registered": (n) => `sent the waybill of trip ${n}.`,
  "waybill.refused": (n) => `named a waybill for trip ${n} that did not match this shipment.`,
  "trip.replaced": (n) => `planned trip ${n} again.`,
  "report.filed": (n) => `signed a count on trip ${n}.`,
};
/** Newest first. The contract's times for what moved money, and the server's log for the rest. */
export function activity(shipment: Shipment, mine: readonly string[]): Line[] {
  const known = new Map<string, Company>();
  for (const company of [
    shipment.shipper,
    ...shipment.stops.map((s) => s.company),
    ...shipment.trips.flatMap((t) => [t.carrier, t.giver, t.receiver]),
  ])
    if (company) known.set(company.address, company);
  const lines: Line[] = [];
  const add = (at: number | null, company: Company | null, what: string, ledger = true) => {
    const you = !!company && mine.includes(company.address);
    if (at !== null) lines.push({ at, who: nameOf(company), what, you, ledger });
  };
  for (const entry of shipment.log ?? []) {
    const what = did[entry.kind];
    if (what)
      add(
        entry.at,
        known.get(entry.actor) ?? { address: entry.actor, name: null },
        what(String(entry.position ?? "")),
        false,
      );
  }
  for (const trip of shipment.trips) {
    const { position, terms, status, closedAt } = trip;
    const carrier = carrierName(trip);
    add(
      trip.pickedAt,
      trip.giver,
      `and ${carrier} signed the pickup of trip ${position}. ${carrier} got ${xlm(BigInt(terms.pickupFee))} XLM.`,
    );
    add(
      trip.deliveredAt,
      trip.receiver,
      `signed for the box. ${carrier} got ${xlm(BigInt(terms.deliveryFee))} XLM.`,
    );
    if (closedAt === null) continue;
    const back = `${xlm(moneyOf([trip]).back)} XLM went back to ${nameOf(shipment.shipper)}.`;
    // Anyone may send a proof or a refund, and the ledger entry does not say who did.
    const ended =
      status === "cold"
        ? `${STATE_WORDS.cold}. ${carrier} got ${xlm(BigInt(terms.bonus))} XLM.`
        : status === "warm"
          ? `${STATE_WORDS.warm}. ${back}`
          : back;
    lines.push({ at: closedAt, who: `Trip ${position}.`, what: ended, you: false, ledger: true });
  }
  // Of two lines in one second the later one in the story comes first.
  return (
    lines
      .map((line, n) => ({ line, n }))
      .sort((a, b) => b.line.at - a.line.at || b.n - a.n)
      .map((x) => x.line)
      // Steed writes a line for each press. Several in a row that say the same are one, at the time of the last.
      .filter((line, n, all) => {
        const newer = all[n - 1];
        return line.ledger || !newer || newer.who !== line.who || newer.what !== line.what;
      })
  );
}

/** The lines under their days. n counts from the oldest, so a new line moves no other. */
function days(lines: readonly Line[]) {
  const found = new Map<string, (Line & { n: number })[]>();
  for (const [i, line] of lines.entries()) {
    const date = day(line.at);
    found.set(date, [...(found.get(date) ?? []), { ...line, n: lines.length - i }]);
  }
  return [...found];
}

export type ShipmentAt = {
  returning: boolean;
  online: boolean;
  done: string | null;
  /** This page can make a result link for this order. */
  result?: boolean;
};
type Does = "plan" | "refund" | "share" | "next" | null;
export type ShipmentSlip = Omit<SlipProps, "onPress"> & {
  does: Does;
  trip: Trip | null;
  href?: string;
  /** The quiet way to a proof that its carrier chose not to file, while the ledger still takes it. */
  late?: { label: string; href: string };
  /** The person's customer can have a link now, so a button that copies it stands beside, under these words. */
  copies?: string;
  /** Quiet ways to other pages. shared: the page behind the shipment link. */
  ways?: { label: string; href: string | "shared" }[];
};
/** The one thing this company can do from the shipment page, or who acts next. */
export function shipmentSlip(
  shipment: Shipment,
  me: Pick<Seat, "n" | "name" | "what">,
  now: number,
  at: ShipmentAt,
  silent = saidNothing,
): ShipmentSlip {
  const shipper = shipment.role === "shipper";
  const live = liveTrips(shipment.trips);
  const home = `/shipments/${encodeURIComponent(shipment.id)}`;
  const slip = (
    who: string,
    action: string,
    small: string,
    does: Does,
    trip: Trip | null = null,
    href?: string,
  ): ShipmentSlip => ({ who, action, small, done: at.done, busy: does === null, does, trip, href });
  const you = shipper ? `You are ${me.name}, the shipper.` : `You are ${me.name}.`;

  const due = shipment.trips.find((t) => refundWaiting(t, now));
  if (due) {
    const money = `${xlm(lockedNow(due))} XLM`;
    const by = clock(deadline(due) ?? 0, now);
    const kept = moneyOf([due]).carriers;
    const why =
      due.status === "open"
        ? `Nobody signed the pickup by ${by}. Anyone can press this.`
        : due.status === "moving"
          ? `Nobody signed for the box by ${by}. Anyone can press this.${kept ? ` ${carrierName(due)} keeps the ${xlm(kept)} for the pickup.` : ""}`
          : `No proof came by ${by}. Anyone can press this. ${carrierName(due)} keeps ${xlm(kept)}.`;
    if (at.returning)
      return slip(
        you,
        `Returning ${money}`,
        "Waiting for the next Stellar ledger. About 5 seconds.",
        null,
        due,
      );
    return at.online
      ? slip(you, `Return ${money}`, why, "refund", due)
      : slip(you, `Return ${money}`, "Needs a connection", null, due);
  }
  if (shipper && live.every(unlocked))
    return slip(
      `Order ${numberOf(shipment)} is planned. Nothing is locked.`,
      "Open the plan",
      "Check the companies, the prices and the deadlines, then lock the money.",
      "plan",
      null,
      `${home}/plan`,
    );
  const over = (t: Trip) => t.status === "cold" || t.status === "warm" || t.status === "refunded";
  if (shipper && arrived(shipment) && live.every(over)) {
    const older = !shipment.privacy;
    if (isDemo(me))
      return {
        ...slip(
          you,
          older ? "Copy the share link" : SHARE.full.press,
          older
            ? "Anyone with the link sees every trip, every price and the order. It cannot be changed or called back."
            : SHARE.full.short,
          "share",
        ),
        ways: [
          { label: "Open the shared page", href: "shared" },
          { label: "Back to your company", href: "/board" },
        ],
      };
    const [small, copies] = older
      ? [
          "The shipment link shows your customer every trip, every price and the order.",
          "Copy the link for your customer",
        ]
      : at.result
        ? [SHARE.result.short, SHARE.result.way]
        : [SHARE.full.short, SHARE.full.way];
    return { ...slip(you, "Write the next order", small, "next", null, "/orders/new"), copies };
  }
  // A box that never came through a trip cannot leave on the next one.
  const broken = live.find((t) => t.status === "refunded" && t.deliveredAt === null);
  if (shipper && broken)
    return slip(
      you,
      "Open the plan",
      broken.pickedAt === null
        ? `Trip ${broken.position} has no waybill now. Plan it again, or take back the trips after it.`
        : `The box was not signed for on trip ${broken.position}. You can take back the trips after it.`,
      "plan",
      broken,
      `${home}/plan#trip-${broken.position}`,
    );
  if (broken)
    return slip(
      you,
      "Nothing to do now",
      `Trip ${broken.position} did not end with a delivery. ${nameOf(shipment.shipper)} decides what comes next.`,
      null,
      broken,
    );
  // The demo's browser holds every company. A company of its own files no other company's proof.
  const ours = (t: Trip) => isDemo(me) || t.carrier?.address === shipment.me;
  const open = inPlay(live, silent, ours);
  if (!open) {
    const over = "Every trip here is over. Nothing is locked any more.";
    const list = shipper
      ? "/board"
      : live.some((t) => t.carrier?.address === shipment.me)
        ? "/work"
        : "/arrivals";
    return slip(you, goTo(!isDemo(me), list), over, "next", null, list);
  }
  if (unlocked(open))
    return shipper
      ? slip(
          you,
          "Open the plan",
          `Trip ${open.position} is not locked.`,
          "plan",
          open,
          `${home}/plan#trip-${open.position}`,
        )
      : slip(you, "Nothing to do yet", `Trip ${open.position} is not locked.`, null, open);
  const at2 = `${home}/trips/${open.position}`;
  // Only a trip whose carrier said nothing is left. Its money is the shipper's next step, once the deadline has passed.
  if (open.status === "delivered" && silent(open))
    return {
      ...slip(
        you,
        shipper ? `Return ${xlm(lockedNow(open))} XLM` : "Nothing to do now",
        goesBack(open, nameOf(shipment.shipper), now),
        null,
        open,
      ),
      late:
        now < (deadline(open) ?? 0)
          ? { label: `or open trip ${open.position} to file its proof`, href: at2 }
          : undefined,
    };
  // The stop has said no. It can still sign for the box, and after the deadline the money is the shipper's next step.
  if (refusalOf(shipment.reports, open))
    return {
      ...slip(
        you,
        shipper ? `Return ${xlm(lockedNow(open))} XLM` : "Nothing to do now",
        `If ${nameOf(open.receiver)} does not sign for the box by ${clock(open.terms.deliverBy, now)}, ${xlm(lockedNow(open))} XLM can go back to ${nameOf(shipment.shipper)}.`,
        null,
        open,
      ),
      late:
        isDemo(me) || open.receiver?.address === shipment.me
          ? { label: "or sign for the box after all", href: `${at2}/sign` }
          : undefined,
    };
  const step: { by: Company | null; does: string; href: string } =
    open.status === "open"
      ? {
          by: open.giver,
          does: `and ${carrierName(open)} sign the pickup of trip ${open.position}`,
          href: at2,
        }
      : open.status === "moving"
        ? { by: open.receiver, does: "signs for the box", href: `${at2}/sign` }
        : { by: open.carrier, does: `files the proof of trip ${open.position}`, href: at2 };
  // The shipper's answer has every trip, so the one function that the board and the lists use says who is next and
  // until when. It is taken when it speaks of the press this slip leads to. A member's answer holds its own trips
  // only, and keeps its own words.
  const said = shipper ? nextStep(shipment, now, silent, ours) : null;
  const one = said?.who && said.href === step.href ? { line: said.line, who: said.who.name } : null;
  const next = one?.line ?? `Next: ${nameOf(step.by)} ${step.does}.`;
  const mine = [step.by?.address, open.status === "open" ? open.carrier?.address : undefined].includes(
    shipment.me,
  );
  // A company with its own wallet has no other seat to step into.
  if (me.n === 9 && !mine)
    return slip(
      you,
      `Waiting for ${one?.who ?? nameOf(step.by)}`,
      one
        ? `${one.line} You do not need to do anything.`
        : `${capital(open.status === "moving" ? "they sign for the box." : open.status === "open" ? "they hand over the box." : "they file the proof.")} You do not need to do anything.`,
      null,
      open,
    );
  return slip(
    mine ? you : `Nothing for ${me.name} yet.`,
    "Go to the next step",
    next,
    "next",
    open,
    step.href,
  );
}

/** One try of a trip: how it stands, its money and its receipt. */
function ShipmentTrip({ trip, shipment, now }: { trip: Trip; shipment: Shipment; now: number }) {
  const money = moneyOf([trip]);
  const planned = trip.planned && tripTotal({ terms: trip.planned });
  // The log's last word on this trip says whether its waybill was turned away.
  const last = shipment.log?.findLast(
    (l) => l.position === trip.position && l.kind.startsWith("waybill."),
  );
  return (
    <TripRow trip={trip} now={now}>
      {!trip.live && (
        <p>
          {capital(tries(trip.attempt))} try of trip {trip.position}. It was replaced.
        </p>
      )}
      <p>
        {money.toLock
          ? `${xlm(money.toLock)} to lock.`
          : `${xlm(money.carriers)} paid, ${xlm(money.back)} back, ${xlm(money.locked)} locked.`}
      </p>
      {planned && (
        <p>
          Planned {xlm(planned)} XLM. Locked {xlm(tripTotal(trip))} XLM. The ledger is what counts.
        </p>
      )}
      {trip.live && trip.status === "planned" && last?.kind === "waybill.refused" && (
        <p className="hot">
          Trip {trip.position}'s waybill did not match this shipment, so it is not shown. Lock trip{" "}
          {trip.position} again.
        </p>
      )}
      <p className="ways">
        {trip.waybillId && trip.status !== "waiting" && (
          <Link className="link" href={receiptHref(trip.waybillId, proven(trip.status))}>
            Receipt of trip {trip.position}
          </Link>
        )}
        {trip.live && trip.status === "open" && shipment.role === "shipper" && (
          <Link className="link" href={`/shipments/${shipment.id}/plan#trip-${trip.position}`}>
            Take back {xlm(lockedNow(trip))} XLM
          </Link>
        )}
      </p>
    </TripRow>
  );
}

export type ShipmentProps = {
  shipment: Shipment;
  me: Pick<Seat, "n" | "name">;
  now: number;
  /** Addresses this browser holds the keys of. */
  mine: readonly string[];
  stale?: string;
  sorry?: string;
  link: string | null;
  /** Where this page can make a result link. link: the one it has made. onPress: at every press, also when it is there. */
  resultShare?: { link?: string; onPress(): void };
  /** This company has to sign for its made address again. */
  again?: { busy: boolean; onPress(): void };
  /** The one thing to do, under the money. */
  children?: ReactNode;
};
export function ShipmentView(props: ShipmentProps) {
  const { shipment, me, now, mine, stale, sorry, link, resultShare, again: lapsed, children } = props;
  const shipper = shipment.role === "shipper";
  const live = liveTrips(shipment.trips);
  const moving = live.find((t) => t.status === "moving" && now < t.terms.deliverBy);
  const late = stale ? undefined : needsYou([shipment], now).find((n) => n.kind === "late");
  const counts = [...shipment.reports].sort((a, b) => a.createdAt - b.createdAt);
  const lines = activity(shipment, mine);
  const locked = shipment.trips.filter((t) => !unlocked(t));
  const total = locked.reduce((sum, t) => sum + tripTotal(t), 0n);
  // A new try is only opened once the last one is refunded, so two tries of one trip never count together.
  const most = new Map<number, bigint>();
  for (const t of locked) {
    const last = most.get(t.position) ?? 0n;
    most.set(t.position, tripTotal(t) > last ? tripTotal(t) : last);
  }
  const atOnce = [...most.values()].reduce((sum, m) => sum + m, 0n);
  const again = shipment.trips.some((t) => !t.live);
  const said =
    live.every(unlocked) && shipper
      ? `Order ${numberOf(shipment)} is planned. Nothing is locked.`
      : shipmentWords(shipment, now);
  // What came of the trips stands under the headline, as strong as the warning it can be.
  const [, title = said, result = ""] = /^(.+ arrived\.) (.+)$/.exec(said) ?? [];
  const short = shortCount(shipment);
  const minutes = late?.by ? Math.max(1, Math.ceil((late.by - now) / 60)) : 0;
  return (
    <div className="journey shipment">
      <section className="say" aria-label="The shipment">
        {stale && <Stale>{stale}</Stale>}
        <h1>
          <Unbroken>{title}</Unbroken>
        </h1>
        {(result || short) && (
          <p className="lead">
            <strong>{[result, short].filter(Boolean).join(" ")}</strong>
          </p>
        )}
        {late && (
          <p className="saved hot">
            Trip {late.position} is due in {plural(minutes, "minute")}.
          </p>
        )}
        <p className="lead">{orderLines(shipment).join(" ")}</p>
        {!shipment.privacy && <p className="aside">{OLD_ORDER}</p>}
        {shipper && moving && (
          <p className="aside">
            You are watching as the shipper. You cannot see the seal or the temperature. Only{" "}
            {carrierName(moving)} can.
          </p>
        )}
        {!shipper && (
          <p className="aside">
            You see your own trips. {nameOf(shipment.shipper)} sees all of it.
            {shipment.stops.some(
              (s) => s.position === shipment.tripCount && s.company?.address === shipment.me,
            ) &&
              ` Whether every trip stayed sealed and cold is on the shipper's link. Ask ${nameOf(shipment.shipper)} for it.`}
          </p>
        )}
        {sorry && (
          <p className="saved" role="alert">
            {sorry}
          </p>
        )}
        {lapsed && (
          <>
            <p className="saved">{AGAIN.why}</p>
            <p className="resign">
              <button
                type="button"
                className="press"
                aria-busy={lapsed.busy || undefined}
                aria-disabled={lapsed.busy || undefined}
                onClick={lapsed.busy ? undefined : lapsed.onPress}
              >
                {lapsed.busy && <span className="wait" aria-hidden="true" />}
                {AGAIN.press}
              </button>
            </p>
          </>
        )}
      </section>
      <Chart shipment={shipment} now={now} />
      <section className="rest" aria-labelledby="trips">
        <h2 id="trips">Trips</h2>
        <ol className="rows tickets">
          {shipment.trips.map((trip) => (
            <ShipmentTrip
              key={`${trip.position}.${trip.attempt}`}
              trip={trip}
              shipment={shipment}
              now={now}
            />
          ))}
        </ol>
      </section>
      <MoneyLine money={moneyOf(shipment.trips)} as={shipper ? "shipper" : undefined} />
      {again && shipper && (
        <p className="simulated">
          {xlm(total)} XLM locked in all. Never more than {xlm(atOnce)} at one time.
        </p>
      )}
      {children}
      {shipper &&
        (shipment.privacy ? <PrivateShare link={link} result={resultShare} /> : <Share link={link} />)}
      <section className="more" aria-labelledby="goods">
        <h2 id="goods">Goods</h2>
        <ul className="list">
          {(goodsOf(shipment) ?? []).map((g) => (
            <li key={`${g.name}/${g.unit}`}>
              <b>
                {num(g.quantity)} {g.unit}
              </b>
              , {g.name}
            </li>
          ))}
        </ul>
        <p className="quiet">Counts are each stop's own statement. They move no money.</p>
        <ul className="list counts">
          {counts.map((report) => {
            const count = readReport(shipment, report);
            if (!count) return null;
            const problem = count.condition !== "intact" || count.counted < count.expected;
            return (
              <li key={report.id} id={`report-${report.id}`} data-hot={problem || undefined}>
                <details>
                  <summary>
                    {nameOf(count.by)} counted {num(count.counted)} of {num(count.expected)},{" "}
                    {CONDITIONS[count.condition]}.
                  </summary>
                  {report.note && <p>“{report.note}”</p>}
                  <p>
                    Signed at {clock(count.time, now)} for trip {count.trip.position}. This is what the
                    stop signed:
                  </p>
                  <pre>{report.text}</pre>
                </details>
              </li>
            );
          })}
          {!counts.length && !shipment.badReports?.length && <li>No stop has counted yet.</li>}
        </ul>
        {shipment.badReports?.map(({ position, count, unread }) => (
          <Fragment key={position}>
            {count > 0 && <p>{badReports(position, count)}</p>}
            {unread > 0 && <p>{unreadReports(position, unread)}</p>}
          </Fragment>
        ))}
      </section>
      <section className="more" aria-labelledby="activity">
        <h2 id="activity">Activity</h2>
        {days(lines).map(([date, some]) => (
          <Fragment key={date}>
            <h3>{date}</h3>
            <ol className="list lines">
              {some.map(({ n, ...line }) => (
                <li key={n}>
                  <time dateTime={new Date(line.at * 1000).toISOString()}>
                    {hours(line.at)}
                    {day(line.at) !== day(now) && <span className="vh"> on {date}</span>}
                  </time>
                  <span>
                    <b>{line.who}</b> {line.what} {line.you && <em>You</em>}
                  </span>
                </li>
              ))}
            </ol>
          </Fragment>
        ))}
      </section>
      <p className="simulated">
        {me.name === nameOf(shipment.shipper) ? "" : `You are ${me.name}. `}
        {lines.some((line) => line.ledger)
          ? "Pickups, deliveries, results and money have the ledger's own time. The other times are Steed's. All are in UTC."
          : "Times are Steed's, in UTC."}
      </p>
    </div>
  );
}

const Share = ({ link }: { link: string | null }) => (
  <section className="more" aria-labelledby="share">
    <h2 id="share">Share</h2>
    <p>
      Anyone with this link sees every trip, every price and the order. The key in it cannot be changed
      later. Send it only to people who may see all of it.
    </p>
    {link ? (
      <Copy value={link} label="Shipment link" button="Copy the share link" />
    ) : (
      <p className="quiet">There is a link once the first trip is locked.</p>
    )}
  </section>
);

function PrivateShare({ link, result }: { link: string | null; result?: ShipmentProps["resultShare"] }) {
  return (
    <section className="more parts-of" aria-labelledby="share">
      <h2 id="share">Share</h2>
      {link ? (
        <>
          <h3>{SHARE.full.label}</h3>
          <p>{SHARE.full.what}</p>
          <Copy value={link} label={SHARE.full.label} button={SHARE.full.press} />
          {result && (
            <>
              <h3>{SHARE.result.label}</h3>
              <p>{SHARE.result.what}</p>
              {result.link ? (
                <Copy
                  value={result.link}
                  label={SHARE.result.label}
                  button={SHARE.result.press}
                  onPress={result.onPress}
                />
              ) : (
                <p>
                  <button type="button" className="press" onClick={result.onPress}>
                    {SHARE.result.press}
                  </button>
                </p>
              )}
            </>
          )}
          <p className="quiet">{SHARE.both}</p>
        </>
      ) : (
        <p className="quiet">There is a link once the first trip is locked.</p>
      )}
    </section>
  );
}

/** An order that this browser cannot open: what its money does, and nothing of its words. */
export function ClosedOrder({
  shipment,
  now,
  stale,
  done,
  sorry,
  returning,
  onBack,
}: {
  shipment: Shipment;
  now: number;
  stale?: string;
  done?: string | null;
  sorry?: string;
  /** The try whose money is on its way back. */
  returning?: Trip | null;
  onBack(trip: Trip): void;
}) {
  return (
    <div className="calm">
      <div className="words alone">
        {stale && <Stale>{stale}</Stale>}
        <h1>{CLOSED.head}</h1>
        <p className="lead">{shipment.role === "shipper" ? CLOSED.shipper : CLOSED.member}</p>
        <div className="act">
          <p className="said done" role="status">
            {done}
          </p>
          <p className="said" role="status">
            {sorry}
          </p>
        </div>
        <ol className="list needs">
          {shipment.trips.map((trip) => {
            const money = moneyOf([trip]);
            const busy = !!returning && returning.waybillId === trip.waybillId;
            return (
              <li key={`${trip.position}.${trip.attempt}`}>
                <div>
                  <p className="what">
                    Trip {trip.position}. {statusWords(trip, now)}
                  </p>
                  <p className="fine">
                    {xlm(money.carriers)} paid, {xlm(money.back)} back, {xlm(money.locked)} XLM locked.
                  </p>
                </div>
                {refundWaiting(trip, now) && (
                  <button
                    type="button"
                    className="press short"
                    aria-busy={busy || undefined}
                    aria-disabled={busy || undefined}
                    onClick={busy ? undefined : () => onBack(trip)}
                  >
                    {busy && <i className="wait" aria-hidden="true" />}
                    {busy ? "Returning" : "Take back"} {xlm(lockedNow(trip))} XLM
                  </button>
                )}
              </li>
            );
          })}
        </ol>
        <p className="fine test-money">Times are the ledger's, in UTC.</p>
      </div>
    </div>
  );
}

/**
 * The places where this company signs with an address made for the order, with a passkey that answers for it, while a
 * trip there still waits for its pickup.
 */
export function madePlaces({ stops, trips, me }: Shipment) {
  const waits = liveTrips(trips).filter((t) => ["planned", "waiting", "open"].includes(t.status));
  return stops.flatMap(({ position, company }) =>
    company?.usual?.startsWith("C") &&
    company.address === me &&
    waits.some((t) => t.position === position || t.position === position + 1)
      ? [{ slot: `stop:${position}`, company }]
      : [],
  );
}

/** One shipment, as far as this company may see it. */
export const ShipmentScreen = eachTurn(function ShipmentScreen({ id }: { id: string }) {
  const office = useOffice();
  const online = useOnline();
  const router = useRouter();
  const read = useMemo(() => (office ? () => office.api.get(id) : null), [office, id]);
  const every = useCallback(
    (shipment?: Shipment) => pause(shipment?.trips ?? [], shipment?.ledger.at ?? undefined),
    [],
  );
  const { data, fault, reload } = usePolled(read, every);
  const [returning, setReturning] = useState<Trip | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [sorry, setSorry] = useState<string>();
  const wait = useWait(!!returning, office?.me ?? null, data?.trips ?? []);
  useHeader(office, data ?? null, data?.ledger.stale);
  const places = useMemo(() => (data ? madePlaces(data) : []), [data]);
  const [lapsed, setLapsed] = useState(false);
  const [signing, setSigning] = useState(false);
  const [resultLink, setResultLink] = useState<string>();
  // Asked after each read. vouch remembers a yes for a minute, so Stellar is not asked each time.
  useEffect(() => {
    let gone = false;
    if (!places.length) setLapsed(false);
    else
      void vouch(id, places).then(
        (said) => gone || setLapsed(said.kind === "again"),
        () => {},
      );
    return () => {
      gone = true;
    };
  }, [id, places]);
  useTarget(!!data);
  if (office === null) return <SignedOut />;
  if (!office || (!data && fault === undefined)) return <Loading />;
  if (!data) return <SorryPage fault={fault} who={office.me.name} online={online} onRetry={reload} />;
  const shipment = data;
  const { ledger } = shipment;
  const now = ledger.at ?? 0;
  const fit = (error: unknown) => {
    const { head, line } = sorryWords(error, office.me.name, online);
    return `${head} ${line}`.trim();
  };
  async function back(from: Trip) {
    const press = office ? giveBack(office, id, shipment, from) : null;
    if (!press) return;
    setReturning(from);
    setSorry(undefined);
    const now = await press;
    if (now.back) setDone(now.words);
    else setSorry(now.words);
    await reload();
    setReturning(null);
  }
  const offline = online
    ? undefined
    : `You are offline. Nothing is sent while you are.${ledger.at === null ? "" : ` This is what the page had at ${hours(ledger.at)}.`}`;
  const old = fault ? sorryWords(fault, office.me.name, online).head : undefined;
  const stale = offline ?? old ?? (ledger.stale ? staleWords(ledger) : undefined);
  if (shipment.privacy === "closed")
    return (
      <ClosedOrder
        shipment={shipment}
        now={now}
        stale={stale}
        done={done}
        sorry={sorry}
        returning={returning}
        onBack={back}
      />
    );
  const link = shareLink(shipment, location.origin);
  const makes = ON.result && shipment.privacy && link ? office.api.shareResult : undefined;
  const { does, trip, href, late, copies, ways, ...slip } = shipmentSlip(shipment, office.me, now, {
    returning: !!returning,
    online,
    done,
    result: !!makes,
  });
  /** Where the browser refuses the clipboard, the field under Share has the link. */
  function put(text: string) {
    void (navigator.clipboard?.writeText(text) ?? Promise.reject()).then(
      () => setDone("The link is copied."),
      () => setSorry("The link was not copied. Copy it from the field under Share."),
    );
  }
  function copy() {
    if (!link) return setSorry("The link is not there yet. Load this page again.");
    setDone(null);
    setSorry(undefined);
    put(link);
  }
  /**
   * Every press writes the result page anew, because Steed may have lost it. The link stays the same, so one that is here
   * already is copied at once. copies: the button does not do that itself.
   */
  async function copyResult(copies = true) {
    setDone(null);
    setSorry(undefined);
    const written = office?.api.shareResult?.(id);
    if (copies && resultLink) put(resultLink);
    try {
      const made = `${location.origin}/result#${await written}`;
      setResultLink(made);
      if (copies && !resultLink) put(made);
    } catch (error) {
      setDone(null);
      setSorry(fit(error));
    }
  }
  async function signAgain() {
    setSigning(true);
    setSorry(undefined);
    try {
      await office?.api.vouchAgain?.(id);
      setLapsed(false);
      await reload();
    } catch (error) {
      setSorry(error instanceof StopFault ? pressFault[error.kind].join(" ") : fit(error));
    }
    setSigning(false);
  }
  function press() {
    if (!office) return;
    if (does === "refund" && trip) back(trip);
    else if (does === "share") copy();
    else if (href) router.push(href);
  }
  return (
    <ShipmentView
      shipment={shipment}
      me={office.me}
      now={now}
      mine={office.seats.map((s) => seatIn(s, id).signer.address)}
      stale={stale}
      sorry={sorry}
      link={link}
      resultShare={makes ? { link: resultLink, onPress: () => void copyResult(!resultLink) } : undefined}
      again={
        lapsed && office.api.vouchAgain ? { busy: signing, onPress: () => void signAgain() } : undefined
      }
    >
      <Act
        {...slip}
        small={wait ?? slip.small}
        busy={!!returning}
        off={!returning && slip.busy}
        onPress={press}
        ways={[
          ...(late ? [{ label: late.label, onPress: () => router.push(late.href) }] : []),
          ...(copies && link
            ? [{ label: copies, onPress: makes ? () => void copyResult() : copy }]
            : []),
          ...(ways ?? []).flatMap(({ label, href }): Way[] =>
            href !== "shared"
              ? [{ label, href }]
              : link
                ? [{ label, onPress: () => router.push(link.slice(location.origin.length)) }]
                : [],
          ),
        ]}
      />
    </ShipmentView>
  );
});
