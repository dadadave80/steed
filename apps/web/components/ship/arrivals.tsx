"use client";

import "./stops.css";
import type { Shipment, Trip } from "@steed/sdk/shipment-wire";
import Link from "next/link";
import { useCallback } from "react";
import { isDemo } from "../../lib/ship/acting";
import { refusalOf, rowWords } from "../../lib/ship/board";
import type { Step } from "../../lib/ship/next";
import { CLOSED } from "../../lib/ship/private/words";
import { countFiled } from "../../lib/ship/report";
import { proven, receiptHref } from "../../lib/ship/sent";
import { eachTurn } from "../../lib/ship/turn";
import { clock, day, num } from "../../lib/ship/words";
import {
  allShipments,
  called,
  counted,
  Fault,
  Loading,
  NextLine,
  NoCompany,
  pace,
  reportHref,
  Standing,
  useRead,
  useSeatHeader,
  useSession,
  useStep,
} from "./company";

/** A button with no href is grey: there is nothing to press yet. quiet: it is never the main button of the page. */
type Act = { label: string; href?: string; quiet?: boolean };
export type ArrivalRow = {
  key: string;
  /** The box goes on from here, so it leaves with a new seal. */
  leaves?: boolean;
  group: "coming" | "here" | "gone";
  lines: string[];
  acts: Act[];
};

const carrierOf = (trip: Trip) => called(trip.carrier, "the carrier");

/** A trip whose money is not on the ledger yet. Only the shipper can change that. */
const unlockedWords = ({ shipper }: Shipment) =>
  `${called(shipper, "The shipper")} has not locked it yet.`;

/** A closed order's one row: what it is, its date and its state. Its goods and places are not known here. */
function closedRow(shipment: Shipment, seat: number): ArrivalRow {
  const over = shipment.trips.every((t) => ["cold", "warm", "refunded"].includes(t.status));
  return {
    key: shipment.id,
    group: over ? "gone" : "coming",
    lines: [
      `${CLOSED.head} ${day(shipment.createdAt)}.`,
      rowWords(shipment, shipment.ledger.at ?? 0).words,
    ],
    acts: [{ label: CLOSED.open, href: `/shipments/${shipment.id}?seat=${seat}`, quiet: true }],
  };
}

function rowsOf(shipment: Shipment, seat: number): ArrivalRow[] {
  // The address this company acts with in this order. It is another one in each private order.
  const { me } = shipment;
  const now = shipment.ledger.at ?? 0;
  const { total, unit } = counted(shipment);
  const order = `Order ${shipment.number}, ${num(total)} ${unit}.`;
  const live = shipment.trips.filter((t) => t.live);
  // This browser can hold several companies, so each link says which one opens it.
  const page = (t: Trip, more = "") =>
    `/shipments/${shipment.id}/trips/${t.position}${more}?seat=${seat}`;
  /** Without a ledger time there is nothing to count the minutes to. */
  const here = (since: number) =>
    `Here since ${clock(since, now)}${
      // After two hours the time itself says it better.
      shipment.ledger.at === null || now - since >= 7200
        ? ""
        : `, ${Math.floor((now - since) / 60)} minutes`
    }.`;
  const receipt = (t: Trip) => ({
    label: "Open the receipt",
    href: receiptHref(t.waybillId ?? "", proven(t.status)),
  });
  const incoming = live.filter((t) => t.receiver?.address === me);
  const outgoing = live.filter((t) => t.giver?.address === me);
  if (shipment.privacy === "closed")
    return incoming.length || outgoing.length ? [closedRow(shipment, seat)] : [];
  const rows: ArrivalRow[] = [];
  const row = (group: ArrivalRow["group"], trip: Trip, lines: string[], acts: Act[], leaves = false) =>
    rows.push({ key: `${shipment.id}.${trip.position}.${group}`, group, lines, acts, leaves });

  for (const trip of incoming) {
    if (trip.deliveredAt !== null) continue;
    if (trip.status === "refunded") continue;
    const { deliverBy } = trip.terms;
    const carrier = carrierOf(trip);
    // Nobody carries it before that, and nothing can be signed.
    if (trip.status !== "open" && trip.status !== "moving") {
      row("coming", trip, [`${order} ${unlockedWords(shipment)}`], []);
      continue;
    }
    const late = trip.status === "moving" && now >= deliverBy;
    const lines = [
      `${order} ${
        trip.status === "moving" ? `Arriving with ${carrier}.` : `${carrier} has not picked it up yet.`
      } Due by ${clock(deliverBy, now)}.`,
    ];
    const left = Math.ceil((deliverBy - now) / 60);
    if (late) lines[0] = `${order} ${carrier} did not deliver by ${clock(deliverBy, now)}.`;
    else if (trip.status === "moving" && left <= 4)
      lines.push(
        `${carrier} is due in ${left} ${left === 1 ? "minute" : "minutes"}. After ${clock(deliverBy, now)} you can no longer sign for this box.`,
      );
    const refused = refusalOf(shipment.reports, trip);
    if (refused)
      lines.push(
        `You refused this box at ${clock(refused.createdAt, now)}. ${carrier} still has it.${
          late ? "" : ` You can still sign for it until ${clock(deliverBy, now)}.`
        }`,
      );
    const ready = trip.status === "moving" && !late && now >= (trip.pickedAt ?? 0) + 15;
    if (trip.status === "moving" && !late && !ready)
      lines.push("You can sign for it 15 seconds after the pickup.");
    const acts: Act[] = [
      late
        ? {
            label: "Sign a report",
            href: reportHref(shipment.id, trip.position, "receiver", false, seat),
          }
        : refused
          ? { label: "Sign for it after all", href: page(trip, "/sign"), quiet: true }
          : { label: "Sign for the box", ...(ready ? { href: page(trip, "/sign") } : {}) },
    ];
    const next = outgoing.find((t) => t.position === trip.position + 1);
    if (next && !refused) {
      acts.push({ label: `Hand over to ${carrierOf(next)}` });
      lines.push("You cannot hand over a box you have not signed for.");
    }
    row("coming", trip, lines, acts);
  }

  /** The count of a box this company signed for and has not sent. */
  const owed = (t?: Trip): Act[] =>
    t && t.deliveredAt !== null && !countFiled(shipment.reports, t, me)
      ? [{ label: "Send your count", href: page(t, "/sign") }]
      : [];

  for (const trip of outgoing) {
    const carrier = carrierOf(trip);
    const before = incoming.find((t) => t.position === trip.position - 1);
    if (trip.pickedAt !== null) {
      row(
        "gone",
        trip,
        [`Order ${shipment.number}. Left with ${carrier} at ${clock(trip.pickedAt, now)}.`],
        [
          receipt(trip),
          {
            label: "Report a problem",
            href: reportHref(shipment.id, trip.position, "giver", false, seat),
          },
          ...owed(before),
        ],
      );
      continue;
    }
    const since = before?.deliveredAt ?? null;
    if (trip.position > 1 && since === null) continue;
    const waits = trip.status === "planned" || trip.status === "waiting";
    const lines =
      since !== null
        ? [`${order} ${here(since)}`]
        : [`${order} ${waits ? "It leaves from you." : `Ready for ${carrier}.`}`];
    const { pickupBy } = trip.terms;
    const withdrawn = trip.status === "refunded" && (trip.closedAt ?? 0) < pickupBy;
    const expired = trip.status === "refunded" || (trip.status === "open" && now >= pickupBy);
    if (withdrawn)
      lines.push(
        `Withdrawn. ${called(shipment.shipper, "The shipper")} took the money back before pickup. The box is still with you.`,
      );
    else if (expired)
      lines.push(`Nobody picked it up by ${clock(pickupBy, now)}. The box is still with you.`);
    else if (trip.status === "open") lines.push(`${carrier} picks it up by ${clock(pickupBy, now)}.`);
    else lines.push(unlockedWords(shipment));
    const acts: Act[] = expired || waits ? [] : [{ label: `Hand over to ${carrier}`, href: page(trip) }];
    row("here", trip, lines, [...acts, ...owed(before)], true);
  }

  // The last stop has no trip out. The box it signed for stays with it.
  for (const trip of incoming) {
    if (trip.deliveredAt === null || trip.position !== shipment.tripCount) continue;
    row("here", trip, [`${order} ${here(trip.deliveredAt)}`], [...owed(trip), receipt(trip)]);
  }
  return rows;
}

/** The boxes coming to this company, here now and gone. */
export function arrivalRows(shipments: Shipment[], seat: number) {
  return shipments.flatMap((shipment) => rowsOf(shipment, seat));
}

const groups = { coming: "Coming to you", here: "Here now", gone: "Gone" } as const;

export function ArrivalsView({
  shipments,
  seat,
  own = false,
  step,
}: {
  shipments: Shipment[];
  seat: number;
  /** A company of the person's own. Its page has the name that the menu gives it. */
  own?: boolean;
  /** Who is next, when it is not this company. */
  step?: Step | null;
}) {
  const rows = arrivalRows(shipments, seat);
  const stale = shipments.find((s) => s.ledger.stale);
  const first = (["coming", "here", "gone"] as const)
    .flatMap((group) => rows.filter((row) => row.group === group))
    .flatMap((row) => row.acts.map((act) => (act.quiet ? undefined : act.href)))
    .find(Boolean);
  return (
    <div className="stops lists">
      <h1>{own ? "Receiving" : "Your arrivals"}</h1>
      {stale && <Standing online ledger={stale.ledger} />}
      {/* The company's own press is a row of the list already. */}
      {step && !(step.mine && first) && <NextLine step={step} />}
      {!rows.length && (
        <div className="empty">
          <h2>Nothing is coming.</h2>
          {!step && (
            <p>
              A shipper invites you with a link. When you accept, boxes on their way to you show here.
            </p>
          )}
        </div>
      )}
      {(["coming", "here", "gone"] as const).map((group) => {
        const some = rows.filter((row) => row.group === group);
        if (!some.length) return null;
        return (
          <section key={group} aria-labelledby={`arrivals-${group}`}>
            <h2 id={`arrivals-${group}`}>{groups[group]}</h2>
            {group === "here" && (
              <p className="under">
                No seal and no record covers a box while it sits at a stop.
                {some.some((row) => row.leaves) && " Close a new seal when you hand it over."}
              </p>
            )}
            <ul className="rows two">
              {some.map((row) => (
                <li key={row.key}>
                  <div className="how">
                    {row.lines.map((line, n) => (
                      <p key={line} className={n ? "terms" : "line"}>
                        {line}
                      </p>
                    ))}
                  </div>
                  <div className="act">
                    {row.acts.map((act) =>
                      act.href ? (
                        <Link
                          key={act.label}
                          className={
                            act.href === first && !(step && !step.mine) ? "press main" : "press"
                          }
                          href={act.href}
                        >
                          {act.label}
                        </Link>
                      ) : (
                        <button key={act.label} type="button" className="press" aria-disabled="true">
                          {act.label}
                        </button>
                      ),
                    )}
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

export const Arrivals = eachTurn(function Arrivals() {
  const session = useSession("stop");
  const me = session?.me;
  const read = useCallback(() => allShipments(session!.api(me!)), [session, me]);
  const { data, fault, reload } = useRead(me ? read : null, pace);
  const step = useStep(session?.seats, me);
  useSeatHeader(session, me, undefined, !!data?.some((s) => s.ledger.stale));
  if (session === null || (session && !me)) return <NoCompany session={session} />;
  if (data && me) return <ArrivalsView shipments={data} seat={me.n} own={!isDemo(me)} step={step} />;
  if (fault) return <Fault fault={fault} name={me?.name ?? "you"} onRetry={reload} />;
  return <Loading />;
});
