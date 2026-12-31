"use client";

import "./stops.css";
import type { Shipment, Trip } from "@steed/sdk/shipment-wire";
import Link from "next/link";
import { useCallback } from "react";
import { isDemo } from "../../lib/ship/acting";
import { boxWith, holderOf, rowWords, stranded } from "../../lib/ship/board";
import type { Step } from "../../lib/ship/next";
import { CLOSED } from "../../lib/ship/private/words";
import { proven, receiptHref } from "../../lib/ship/sent";
import { saidNothing } from "../../lib/ship/store";
import { eachTurn } from "../../lib/ship/turn";
import { clock, day, statusTone, statusWords, type Tone, xlm } from "../../lib/ship/words";
import {
  allShipments,
  called,
  counted,
  deadlines,
  Fault,
  Loading,
  NextLine,
  NoCompany,
  pace,
  Standing,
  useRead,
  useSeatHeader,
  useSession,
  useStep,
} from "./company";

export type WorkRow = {
  key: string;
  group: "now" | "coming" | "done";
  title: string;
  order: string;
  route: string;
  state: string;
  tone: Tone;
  money: string;
  terms: string;
  line: string;
  action: string;
  href: string;
};

function workRow(shipment: Shipment, trip: Trip, seat: number, silent: typeof saidNothing): WorkRow {
  const now = shipment.ledger.at ?? trip.seenAt ?? 0;
  const { terms, status, position } = trip;
  const { total, unit } = counted(shipment);
  const stop = (n: number) => shipment.stops.find((s) => s.position === n)?.name ?? "the next stop";
  const from = stop(position - 1);
  const to = stop(position);
  const [pickup, delivery, bonus] = [terms.pickupFee, terms.deliveryFee, terms.bonus].map(BigInt) as [
    bigint,
    bigint,
    bigint,
  ];
  const state = statusWords(trip, now);
  // This browser can hold several companies, so the link says which one opens it.
  const page = `/shipments/${shipment.id}/trips/${position}?seat=${seat}`;
  const locked =
    status === "open"
      ? pickup + delivery + bonus
      : status === "moving"
        ? delivery + bonus
        : status === "delivered"
          ? bonus
          : 0n;
  const base = {
    key: `${shipment.id}.${position}.${trip.attempt}`,
    title: `Trip ${position} of ${shipment.tripCount}`,
    order: `Order ${shipment.number}, ${total} ${unit}`,
    route: `${from} to ${to}`,
    state,
    tone: statusTone(trip, now),
    money: locked ? `${xlm(locked)} XLM locked` : "",
    terms: `${xlm(pickup)} XLM at the pickup, ${xlm(delivery)} XLM when ${to} signs for the box, ${xlm(bonus)} XLM if the box stays sealed, and between 2 and 8\u00a0°C. ${deadlines(terms, now)}`,
    href: page,
  };
  const open = (group: WorkRow["group"], action: string, line: string) => ({
    ...base,
    group,
    action,
    line,
  });
  const done = (line: string) => ({
    ...base,
    group: "done" as const,
    action: "Open the receipt",
    line,
    terms: "",
    href: trip.waybillId ? receiptHref(trip.waybillId, proven(status)) : page,
  });
  if (status === "planned" || status === "waiting") {
    const line = `${called(shipment.shipper, "The shipper")} has not locked it yet.`;
    return { ...open("coming", "Read the terms", line), state: line };
  }
  const expired = `Expired. Nobody signed the pickup by ${clock(terms.pickupBy, now)}.`;
  if (status === "open") {
    if (now >= terms.pickupBy) return done(expired);
    // A carrier sees only its own trips, so it knows the box is here only at the first stop or from its own delivery.
    const holder = boxWith(shipment, trip);
    if (holder)
      return open(
        "now",
        "Go to the pickup",
        `${
          holder.address === trip.carrier?.address
            ? `You still have this box. Sign its pickup again with ${called(trip.giver, "the shipper")}`
            : `${called(holder, "The carrier before you")} still has this box and hands it to you`
        } by ${clock(terms.pickupBy, now)}.`,
      );
    const before = shipment.trips.find((t) => t.live && t.position === position - 1);
    const since = before?.deliveredAt;
    if (position === 1 || since)
      return open(
        "now",
        "Go to the pickup",
        since
          ? `The box has been at ${from} since ${clock(since, now)}. Pick up by ${clock(terms.pickupBy, now)}.`
          : `The box is at ${from}. Pick up by ${clock(terms.pickupBy, now)}.`,
      );
    return open(
      "coming",
      "Read the terms",
      `${xlm(locked)} XLM is locked. This money can still be withdrawn until you pick up.`,
    );
  }
  if (status === "moving" && now < terms.deliverBy) {
    const left = Math.ceil((terms.deliverBy - now) / 60);
    return open(
      "now",
      "Open the trip",
      left <= 4
        ? `Due in ${left} ${left === 1 ? "minute" : "minutes"}. After ${clock(terms.deliverBy, now)} the receiver can no longer sign, and you keep only the ${xlm(pickup)}.`
        : `Due at ${to} by ${clock(terms.deliverBy, now)}.`,
    );
  }
  const proofBy = (trip.deliveredAt ?? 0) + terms.proveSecs;
  if (status === "delivered" && now < proofBy && silent(trip))
    return open(
      "coming",
      "Open the trip",
      `You filed no proof. After ${clock(proofBy, now)} the ${xlm(bonus)} XLM can go back to ${called(shipment.shipper, "the shipper")}.`,
    );
  if (status === "delivered" && now < proofBy)
    return open(
      "now",
      "File the proof",
      `${xlm(bonus)} XLM waits for a proof until ${clock(proofBy, now)}.`,
    );
  if (status === "refunded" && trip.pickedAt === null && (trip.closedAt ?? 0) < terms.pickupBy)
    return done(
      `Withdrawn. ${called(shipment.shipper, "The shipper")} took the money back before pickup.`,
    );
  // After the refund the state says only "Expired.", so the line takes its place.
  if (status === "refunded" && trip.pickedAt === null) return { ...done(expired), state: expired };
  return done(state);
}

/** A box that this carrier still has and that the next carrier takes from it. Its signature is needed for that pickup. */
function handRow(shipment: Shipment, trip: Trip, seat: number): WorkRow {
  const now = shipment.ledger.at ?? trip.seenAt ?? 0;
  const { total, unit } = counted(shipment);
  const to = called(trip.carrier, "the next carrier");
  const locked = trip.status === "open" && now < trip.terms.pickupBy;
  return {
    key: `${shipment.id}.${trip.position}.${trip.attempt}.hand`,
    group: locked ? "now" : "coming",
    title: `Trip ${trip.position} of ${shipment.tripCount}`,
    order: `Order ${shipment.number}, ${total} ${unit}`,
    route: `From you to ${to}`,
    state: statusWords(trip, now),
    tone: statusTone(trip, now),
    money: "",
    terms: "",
    line: `You still have this box. ${to} takes it from you${locked ? ` by ${clock(trip.terms.pickupBy, now)}` : ""}, and you both sign the pickup.`,
    action: locked ? "Hand over the box" : "Open the trip",
    href: `/shipments/${shipment.id}/trips/${trip.position}?seat=${seat}`,
  };
}
/** A closed order's one row: what it is, its date and its state. Its goods and places are not known here. */
function closedRow(shipment: Shipment, seat: number): WorkRow {
  const { words, tone } = rowWords(shipment, shipment.ledger.at ?? 0);
  const over = shipment.trips.every((t) => ["cold", "warm", "refunded"].includes(t.status));
  return {
    key: shipment.id,
    group: over ? "done" : "coming",
    title: CLOSED.head,
    order: day(shipment.createdAt),
    route: "",
    state: words,
    tone,
    money: "",
    terms: "",
    line: words,
    action: CLOSED.open,
    href: `/shipments/${shipment.id}?seat=${seat}`,
  };
}

/** The trips this company carries, the ones that need it first. */
export function workRows(shipments: Shipment[], seat: number, silent = saidNothing): WorkRow[] {
  const rank = { now: 0, coming: 1, done: 2 };
  return shipments
    .flatMap((s) => {
      // The address this company acts with in this order. It is another one in each private order.
      const { me } = s;
      const carried = s.trips.filter((t) => t.carrier?.address === me);
      if (s.privacy === "closed") return carried.length ? [closedRow(s, seat)] : [];
      return [
        ...s.trips
          .filter((t) => t.live && t.giver?.address === me && t.pickedAt === null && !stranded(t))
          .filter((t) => holderOf(s.trips, t)?.address === me)
          .map((t) => handRow(s, t, seat)),
        ...carried.map((t) => workRow(s, t, seat, silent)),
      ];
    })
    .sort((a, b) => rank[a.group] - rank[b.group]);
}

const groups = { now: "Do now", coming: "Coming", done: "Done" } as const;

type WorkProps = {
  shipments: Shipment[];
  seat: number;
  /** A company of the person's own. Its page has the name that the menu gives it. */
  own?: boolean;
  /** Who is next, when it is not this company. */
  step?: Step | null;
};
export function WorkView({ shipments, seat, own = false, step }: WorkProps) {
  const rows = workRows(shipments, seat);
  const stale = shipments.find((s) => s.ledger.stale);
  const first = rows.find((row) => row.group === "now")?.key;
  return (
    <div className="stops lists">
      <h1>{own ? "Carrying" : "Your work"}</h1>
      {stale && <Standing online ledger={stale.ledger} />}
      {/* The company's own press is a row under "Do now" already. */}
      {step && !(step.mine && first) && <NextLine step={step} />}
      {!rows.length && (
        <div className="empty">
          <h2>No trips yet.</h2>
          {!step && <p>A shipper invites you with a link. When you accept, the trip shows here.</p>}
        </div>
      )}
      {(["now", "coming", "done"] as const).map((group) => {
        const some = rows.filter((row) => row.group === group);
        if (!some.length) return null;
        return (
          <section key={group} aria-labelledby={`work-${group}`}>
            <h2 id={`work-${group}`}>{groups[group]}</h2>
            <ul className="rows">
              {some.map((row) => (
                <li key={row.key}>
                  <div className="what">
                    <h3>{row.title}</h3>
                    <p>{row.order}</p>
                    {row.route && <p>{row.route}</p>}
                  </div>
                  <div className="how">
                    <p className="line">{row.line}</p>
                    {row.state !== row.line && <p className={`state tone-${row.tone}`}>{row.state}</p>}
                    {row.terms && <p className="terms">{row.terms}</p>}
                  </div>
                  <div className="act">
                    {row.money && <p className="money">{row.money}</p>}
                    <Link
                      className={row.key === first && !(step && !step.mine) ? "press main" : "press"}
                      href={row.href}
                    >
                      {row.action}
                    </Link>
                  </div>
                </li>
              ))}
            </ul>
          </section>
        );
      })}
    </div>
  );
}

export const Work = eachTurn(function Work() {
  const session = useSession("carrier");
  const me = session?.me;
  const read = useCallback(() => allShipments(session!.api(me!)), [session, me]);
  const { data, fault, reload } = useRead(me ? read : null, pace);
  const step = useStep(session?.seats, me);
  useSeatHeader(session, me, undefined, !!data?.some((s) => s.ledger.stale));
  if (session === null || (session && !me)) return <NoCompany session={session} />;
  if (data && me) return <WorkView shipments={data} seat={me.n} own={!isDemo(me)} step={step} />;
  if (fault) return <Fault fault={fault} name={me?.name ?? "you"} onRetry={reload} />;
  return <Loading />;
});
