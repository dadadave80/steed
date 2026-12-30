"use client";

import { encodeLink, moneyOf, orderHash } from "@steed/sdk/shipment";
import type { Company, Shipment, Trip } from "@steed/sdk/shipment-wire";
import { WAYBILL_PIN } from "@steed/sdk/waybill-types";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useMemo, useState } from "react";
import { isDemo } from "../../lib/ship/acting";
import {
  arrived,
  boxAt,
  boxLeft,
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
  shipmentWords,
  shortAddress,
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
import { proven, receiptHref } from "../../lib/ship/sent";
import { saidNothing } from "../../lib/ship/store";
import { eachTurn } from "../../lib/ship/turn";
import type { Seat, SlipProps } from "../../lib/ship/types";
import { clock, STATE_WORDS, xlm } from "../../lib/ship/words";
import { MoneyLine, Slip, useWait } from "./desk";
import { LiveMap } from "./live-map";
import { mapFacts } from "./map-facts";
import { Loading, SignedOut, SorryPage, Stale, useHeader } from "./office-parts";
import { goodsOf, orderLines } from "./order-text";
import { StripMap } from "./strip-map";
import { Ticket } from "./ticket";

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
  })}`;
}

export type Line = { at: number; who: string; what: string; you: boolean };
const did: Record<string, (position: string) => string> = {
  "order.written": () => "wrote the order.",
  "plan.changed": () => "changed the plan.",
  "invites.sent": () => "invited companies.",
  "invite.accepted": () => "accepted an invitation.",
  "invite.removed": () => "removed an invitation.",
  "shipment.sealed": () => "sealed the shipment. The order can no longer change.",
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
  const add = (at: number | null, company: Company | null, what: string) => {
    if (at !== null)
      lines.push({ at, who: nameOf(company), what, you: !!company && mine.includes(company.address) });
  };
  for (const entry of shipment.log ?? []) {
    const what = did[entry.kind];
    if (what)
      add(
        entry.at,
        known.get(entry.actor) ?? { address: entry.actor, name: null },
        what(String(entry.position ?? "")),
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
    lines.push({ at: closedAt, who: `Trip ${position}.`, what: ended, you: false });
  }
  // Of two lines in one second the later one in the story comes first.
  return lines
    .map((line, n) => ({ line, n }))
    .sort((a, b) => b.line.at - a.line.at || b.n - a.n)
    .map((x) => x.line);
}

export type ShipmentAt = { returning: boolean; online: boolean; done: string | null };
type Does = "plan" | "refund" | "share" | "next" | null;
export type ShipmentSlip = Omit<SlipProps, "onPress"> & {
  does: Does;
  trip: Trip | null;
  href?: string;
  /** The quiet way to a proof that its carrier chose not to file, while the ledger still takes it. */
  late?: { label: string; href: string };
  /** The person's customer can have the shipment link now, so a button that copies it stands beside. */
  copies?: boolean;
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
    const by = clock(deadline(due) ?? 0);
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
    const who = `Order ${numberOf(shipment)} has arrived.`;
    if (isDemo(me))
      return slip(who, "Open the shipment page", "Or ship it again and open a different box.", "share");
    const small = "The shipment link shows your customer every trip, every price and the order.";
    return {
      ...slip(who, "Write the next order", small, "next", null, "/orders/new"),
      copies: true,
    };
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
  const open = inPlay(live, silent);
  if (!open) return slip(you, "Every trip here is over", "Nothing is locked any more.", null);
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
        goesBack(open, nameOf(shipment.shipper)),
        null,
        open,
      ),
      late:
        now < (deadline(open) ?? 0)
          ? { label: `or open trip ${open.position} to file its proof`, href: at2 }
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
  const said = shipper ? nextStep(shipment, now, silent) : null;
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

function TripRow({ trip, shipment, of }: { trip: Trip; shipment: Shipment; of: number }) {
  const money = moneyOf([trip]);
  const planned = trip.planned && tripTotal({ terms: trip.planned });
  // The log's last word on this trip says whether its waybill was turned away.
  const last = shipment.log?.findLast(
    (l) => l.position === trip.position && l.kind.startsWith("waybill."),
  );
  return (
    <li className={trip.live ? undefined : "old"}>
      <Ticket trip={trip} folded={!trip.live} />
      {!trip.live && (
        <p className="note">
          {capital(tries(trip.attempt))} try of trip {trip.position}. It was replaced.
        </p>
      )}
      {planned && (
        <p className="note">
          Planned {xlm(planned)} XLM. Locked {xlm(tripTotal(trip))} XLM. The ledger is what counts.
        </p>
      )}
      {trip.live && trip.status === "planned" && last?.kind === "waybill.refused" && (
        <p className="note hot">
          Trip {trip.position}'s waybill did not match this shipment, so it is not shown. Lock trip{" "}
          {trip.position} again.
        </p>
      )}
      <span className="heard">
        Trip {trip.position} of {of}: {xlm(money.locked)} XLM locked.
      </span>
      <p className="ways">
        {trip.waybillId && trip.status !== "waiting" && (
          <Link className="link" href={receiptHref(trip.waybillId, proven(trip.status))}>
            Receipt of trip {trip.position}
          </Link>
        )}
        {trip.live && trip.status === "open" && shipment.role === "shipper" && (
          <Link className="link" href={`/shipments/${shipment.id}/plan#trip-${trip.position}`}>
            Replace this trip
          </Link>
        )}
      </p>
    </li>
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
  /** Nothing is on its way, so a grey button is not a press that waits. */
  still?: boolean;
};
export function ShipmentView({ shipment, me, now, mine, stale, sorry, link, still }: ShipmentProps) {
  const shipper = shipment.role === "shipper";
  const live = liveTrips(shipment.trips);
  const box = boxLeft(shipment) ? null : boxAt(shipment);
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
  const minutes = late?.by ? Math.max(1, Math.ceil((late.by - now) / 60)) : 0;
  const holder = box?.stop ? box.stop.company?.address : box?.trip.carrier?.address;
  return (
    <div className="office shipment" data-still={still || undefined}>
      {stale && <Stale>{stale}</Stale>}
      <h1>
        {live.every(unlocked) && shipper
          ? `Order ${numberOf(shipment)} is planned. Nothing is locked.`
          : shipmentWords(shipment, now)}
      </h1>
      {late && (
        <p className="you hot">
          Trip {late.position} is due in {plural(minutes, "minute")}.
        </p>
      )}
      <p className="you">{orderLines(shipment).join(" ")}</p>
      {shipper && moving && (
        <p className="you">
          You are watching as the shipper. You cannot see the seal or the temperature. Only{" "}
          {carrierName(moving)} can.
        </p>
      )}
      {!shipper && (
        <p className="you">
          You see your own trips. {nameOf(shipment.shipper)} sees all of it.
          {shipment.stops.some(
            (s) => s.position === shipment.tripCount && s.company?.address === shipment.me,
          ) &&
            ` Whether every trip stayed sealed and cold is on the shipper's link. Ask ${nameOf(shipment.shipper)} for it.`}
        </p>
      )}
      {sorry && (
        <p className="fault" role="alert">
          {sorry}
        </p>
      )}
      <div className="map">
        <LiveMap className="ship-map" facts={mapFacts({ ...shipment, now })} credit />
        <StripMap
          stops={shipment.stops}
          trips={shipment.trips}
          box={box && holder ? { with: holder, since: box.since } : null}
        />
      </div>
      <section aria-labelledby="trips">
        <h2 id="trips" className="part">
          Trips
        </h2>
        <ol className="tickets">
          {shipment.trips.map((trip) => (
            <TripRow
              key={`${trip.position}.${trip.attempt}`}
              trip={trip}
              shipment={shipment}
              of={shipment.tripCount}
            />
          ))}
        </ol>
      </section>
      <div className="halves">
        <section aria-labelledby="money">
          <h2 id="money" className="part">
            Money
          </h2>
          <ul className="list">
            {shipment.trips.map((trip) => {
              const m = moneyOf([trip]);
              const parts = m.toLock
                ? `${xlm(m.toLock)} to lock.`
                : `${xlm(m.carriers)} paid, ${xlm(m.back)} back, ${xlm(m.locked)} locked.`;
              return (
                <li key={`${trip.position}.${trip.attempt}`}>
                  Trip {trip.position}
                  {trip.attempt > 0 && `, ${tries(trip.attempt)} try`}, {carrierName(trip)}:{" "}
                  <b>{parts}</b>
                </li>
              );
            })}
          </ul>
          {again && shipper && (
            <p className="quiet">
              {xlm(total)} XLM locked in all. Never more than {xlm(atOnce)} at one time.
            </p>
          )}
        </section>
        <section aria-labelledby="goods">
          <h2 id="goods" className="part">
            Goods
          </h2>
          <ul className="list">
            {(goodsOf(shipment) ?? []).map((g) => (
              <li key={`${g.name}/${g.unit}`}>
                <b>
                  {g.quantity.toLocaleString("en-GB")} {g.unit}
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
                      {nameOf(count.by)} counted {count.counted} of {count.expected},{" "}
                      {CONDITIONS[count.condition]}.
                    </summary>
                    {report.note && <p>“{report.note}”</p>}
                    <p>
                      Signed at {clock(count.time)} for trip {count.trip.position}. This is what the stop
                      signed:
                    </p>
                    <pre>{report.text}</pre>
                  </details>
                </li>
              );
            })}
            {!counts.length && <li>No stop has counted yet.</li>}
          </ul>
        </section>
      </div>
      {shipper && <Share link={link} />}
      <section aria-labelledby="activity">
        <h2 id="activity" className="part">
          Activity
        </h2>
        <ol className="list lines">
          {lines.map((line) => (
            <li key={`${line.at}/${line.who}/${line.what}`}>
              <time dateTime={new Date(line.at * 1000).toISOString()}>{clock(line.at)}</time>
              <span>
                <b>{line.who}</b> {line.what} {line.you && <em>You</em>}
              </span>
            </li>
          ))}
        </ol>
      </section>
      <p className="quiet">
        {me.name === nameOf(shipment.shipper) ? "" : `You are ${me.name}. `}Times are the ledger's, in
        UTC.
      </p>
    </div>
  );
}

/** Copies the shipment link from the slip. Where the browser refuses it, the field under Share has it. */
function CopyForCustomer({ link }: { link: string }) {
  const [said, setSaid] = useState("Copy the link for your customer");
  return (
    <button
      type="button"
      className="or-link"
      onClick={() =>
        navigator.clipboard.writeText(link).then(
          () => setSaid("Copied"),
          () => setSaid("Copy it from the field under Share"),
        )
      }
    >
      {said}
    </button>
  );
}

function Share({ link }: { link: string | null }) {
  const [copied, setCopied] = useState<boolean>();
  return (
    <section aria-labelledby="share">
      <h2 id="share" className="part">
        Share
      </h2>
      <p className="you">
        Anyone with this link sees every trip, every price and the order. The key in it cannot be changed
        later. Send it only to people who may see all of it.
      </p>
      {link ? (
        <p className="copy">
          <input readOnly value={link} aria-label="Shipment link" onFocus={(e) => e.target.select()} />
          <button
            type="button"
            className="btn"
            onClick={() =>
              navigator.clipboard.writeText(link).then(
                () => setCopied(true),
                () => setCopied(false),
              )
            }
          >
            {copied ? "Copied" : "Copy the shipment link"}
          </button>
          {copied === false && <small className="fault">Copy it from the field.</small>}
        </p>
      ) : (
        <p className="quiet">There is a link once the first trip is locked.</p>
      )}
    </section>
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
  const [returning, setReturning] = useState(false);
  const [done, setDone] = useState<string | null>(null);
  const [sorry, setSorry] = useState<string>();
  const wait = useWait(returning, office?.me ?? null, data?.trips ?? []);
  useHeader(office, data ?? null, data?.ledger.stale);
  if (office === null) return <SignedOut />;
  if (!office || (!data && fault === undefined)) return <Loading />;
  if (!data) return <SorryPage fault={fault} who={office.me.name} online={online} onRetry={reload} />;
  const shipment = data;
  const { ledger } = shipment;
  const now = ledger.at ?? 0;
  const link = shareLink(shipment, location.origin);
  const { does, trip, href, late, copies, ...slip } = shipmentSlip(shipment, office.me, now, {
    returning,
    online,
    done,
  });
  async function back(from: Trip) {
    const press = office ? giveBack(office, id, shipment, from) : null;
    if (!press) return;
    setReturning(true);
    setSorry(undefined);
    const now = await press;
    if (now.back) setDone(now.words);
    else setSorry(now.words);
    await reload();
    setReturning(false);
  }
  function press() {
    if (!office) return;
    if (does === "refund" && trip) back(trip);
    else if (does === "share" && link) router.push(link.slice(location.origin.length));
    else if (href) router.push(href);
  }
  const offline = online
    ? undefined
    : `You are offline. Nothing is sent while you are.${ledger.at === null ? "" : ` This is what the page had at ${clock(ledger.at)}.`}`;
  const old = fault ? sorryWords(fault, office.me.name, online).head : undefined;
  return (
    <>
      <ShipmentView
        shipment={shipment}
        me={office.me}
        now={now}
        mine={office.seats.map((s) => s.signer.address)}
        stale={offline ?? old ?? (ledger.stale ? staleWords(ledger) : undefined)}
        sorry={sorry}
        link={link}
        still={!returning}
      />
      {/* The page above has every ticket already, so its foot is the money and the slip alone. */}
      <section className="desk slim" aria-label="This shipment">
        <MoneyLine
          money={moneyOf(shipment.trips)}
          as={shipment.role === "shipper" ? "shipper" : undefined}
        />
        <div className="deskrow">
          <Slip
            {...slip}
            small={wait ?? slip.small}
            onPress={press}
            more={
              late ? (
                <button type="button" className="or-link" onClick={() => router.push(late.href)}>
                  {late.label}
                </button>
              ) : (
                copies && link && <CopyForCustomer link={link} />
              )
            }
          />
        </div>
      </section>
    </>
  );
});
