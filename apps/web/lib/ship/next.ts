// What happens next in a shipment, and whose press it is. One pure function, read from the ledger's facts as the Steed
// server lists them, for the board, the work list, the arrivals list, the shipment page and Home.
import type { Company, Shipment, Trip } from "@steed/sdk/shipment-wire";
import {
  arrived,
  gaps,
  listed,
  liveTrips,
  lockedNow,
  noMoreTries,
  numberOf,
  planFirst,
  refundWaiting,
  refusalOf,
  shortAddress,
  stranded,
  tripTotal,
  unlocked,
} from "./board";
import { signsAs } from "./private/stop";
import { saidNothing } from "./store";
import { clock, xlm } from "./words";

export type Next = {
  /** Whose press it is. null: nobody's. The shipment has arrived, or it has ended on the way. */
  who: { address: string; name: string } | null;
  /** A company that signs the same step beside them: the stop that hands the box over at a pickup. */
  with?: string;
  /** One sentence: who is next, what they do and until when. */
  line: string;
  /** The screen where that press is. */
  href: string;
  /** What the button says to the company itself. */
  action: string;
  /** The ledger time by which it must be done, if there is one. */
  by: number | null;
};

const called = (company: Company | null, nobody: string) =>
  company
    ? { address: company.address, name: company.name ?? shortAddress(company.address) }
    : { address: "", name: nobody };
const over = (trip: Trip) => ["cold", "warm", "refunded"].includes(trip.status);

/** What follows a trip whose carrier chose to file no proof. */
export const goesBack = ({ position, deliveredAt, terms }: Trip, shipper: string, now: number) =>
  `Next: after ${clock((deliveredAt ?? 0) + terms.proveSecs, now)} the ${xlm(BigInt(terms.bonus))} XLM of trip ${position} can go back to ${shipper}.`;
/** Whether a trip's proof is this browser's to file. */
type Ours = (trip: Trip) => boolean;
/**
 * The trip whose turn it is. A delivered one holds nobody back when its proof is another company's to file, or when its
 * carrier said nothing. The second comes last.
 */
export function inPlay(
  trips: readonly Trip[],
  silent = saidNothing,
  ours: Ours = () => true,
): Trip | undefined {
  const going = liveTrips(trips).filter((t) => !over(t));
  return (
    going.find((t) => t.status !== "delivered" || (!silent(t) && ours(t))) ??
    going.find((t) => !silent(t)) ??
    going[0]
  );
}

/**
 * The next step of a shipment, as its shipper sees it. now is the ledger's time, never the visitor's clock. Every state
 * of every trip has an answer: not planned, not locked, waiting for its pickup, moving, delivered with a proof due, a
 * deadline that passed with money to return, a carrier that was replaced, and the end. silent: whether a trip's carrier
 * chose to file no proof. ours: whether its proof is this browser's to file. If it is not, a pickup comes before it.
 */
export function nextStep(s: Shipment, now: number, silent = saidNothing, ours: Ours = () => true): Next {
  const home = `/shipments/${encodeURIComponent(s.id)}`;
  const order = `Order ${numberOf(s)}`;
  const shipper = called(s.shipper, "The shipper");
  const live = liveTrips(s.trips).sort((a, b) => a.position - b.position);
  const stop = (position: number) =>
    s.stops.find((x) => x.position === position)?.name ?? `stop ${position + 1}`;
  const step = (
    who: { address: string; name: string },
    does: string,
    href: string,
    action: string,
    by: number | null = null,
  ): Next => ({ who, line: `Next: ${who.name} ${does}`, href, action, by });
  const back = (trip: Trip, why: string) =>
    step(
      shipper,
      `returns ${xlm(lockedNow(trip))} XLM. ${why}`,
      s.role === "shipper" ? "/board" : home,
      "Return the money",
    );

  // Money whose deadline has passed comes first: it sits in the contract until somebody sends it back.
  for (const trip of [...s.trips].sort((a, b) => a.position - b.position)) {
    if (!refundWaiting(trip, now)) continue;
    const { position, terms } = trip;
    if (trip.status === "open")
      return back(trip, `Nobody picked up trip ${position} by ${clock(terms.pickupBy, now)}.`);
    if (trip.status === "moving")
      return back(trip, `Nobody signed for trip ${position} by ${clock(terms.deliverBy, now)}.`);
    return back(
      trip,
      `No proof came for trip ${position} by ${clock((trip.deliveredAt ?? 0) + terms.proveSecs, now)}.`,
    );
  }
  // A carrier that was replaced before its pickup still holds a funded offer.
  const old = s.trips.find((t) => !t.live && t.status === "open");
  if (old)
    return step(
      shipper,
      `takes back ${xlm(lockedNow(old))} XLM from the first carrier of trip ${old.position}.`,
      s.role === "shipper" ? "/board" : home,
      "Return the money",
      old.terms.pickupBy,
    );

  const again = (trip: Trip) => {
    const { position } = trip;
    return noMoreTries(s, trip)
      ? step(
          shipper,
          `writes a new order for the box. Trip ${position} has no tries left.`,
          `${home}/plan#trip-${position}`,
          "Open the plan",
        )
      : step(
          shipper,
          `plans trip ${position} again. Its money came back before the box arrived.`,
          `${home}/plan#trip-${position}`,
          `Plan trip ${position} again`,
        );
  };
  let proof: Next | undefined;
  let left: Next | undefined;
  for (const trip of live) {
    const { position, terms, status } = trip;
    const screen = `${home}/trips/${position}`;
    const carrier = called(trip.carrier, "the carrier");
    const before = live.find((t) => t.position === position - 1);
    if (unlocked(trip)) {
      if (!s.shipmentId || gaps(s, now).length)
        return step(
          shipper,
          "finishes the plan. Not every company has accepted.",
          `${home}/plan`,
          "Open the plan",
        );
      const first = planFirst(live);
      if (first) return again(first);
      const started = live.some((t) => t.pickedAt !== null);
      // The plan locks every trip that is not locked yet with one press.
      const each = live.filter(unlocked);
      const sum = each.reduce((all, t) => all + tripTotal(t), 0n);
      return step(
        shipper,
        each.length > 1
          ? `locks ${xlm(sum)} XLM for trips ${listed(each.map((t) => t.position))}.`
          : `locks ${xlm(sum)} XLM for trip ${position}.`,
        started ? screen : `${home}/plan`,
        started ? `Open trip ${position}` : "Open the plan",
      );
    }
    if (status === "open") {
      // The box is not here yet. The trip before says what is next.
      if (before && before.deliveredAt === null && !over(before)) continue;
      return {
        ...step(
          carrier,
          `picks up the box by ${clock(terms.pickupBy, now)}.`,
          screen,
          "Go to the pickup",
          terms.pickupBy,
        ),
        with: trip.giver?.address,
      };
    }
    if (status === "moving" && refusalOf(s.reports, trip))
      // It is not asked again. It can still sign for the box, and its own screens say so.
      return {
        who: shipper,
        line: `${called(trip.receiver, stop(position)).name} refused the box of trip ${position}. If it does not sign by ${clock(terms.deliverBy, now)}, ${xlm(lockedNow(trip))} XLM can go back to ${shipper.name}.`,
        href: home,
        action: "Open the shipment",
        by: terms.deliverBy,
      };
    if (status === "moving")
      return step(
        called(trip.receiver, stop(position)),
        `signs for the box by ${clock(terms.deliverBy, now)}.`,
        `${screen}/sign`,
        "Sign for the box",
        terms.deliverBy,
      );
    if (status === "delivered") {
      const by = (trip.deliveredAt ?? 0) + terms.proveSecs;
      if (silent(trip)) {
        // The carrier has chosen, so it is not asked again. What is left is the shipper's: the money, after the deadline.
        left ??= {
          who: shipper,
          line: goesBack(trip, shipper.name, now),
          href: home,
          action: "Open the shipment",
          by,
        };
        continue;
      }
      const files = step(
        carrier,
        `files the proof for trip ${position} by ${clock(by, now)}.`,
        screen,
        "File the proof",
        by,
      );
      if (ours(trip)) return files;
      proof ??= files;
      continue;
    }
    // The money went back and the box never reached the next stop. Only a new try moves it on.
    if (stranded(trip)) return again(trip);
  }
  if (proof ?? left) return (proof ?? left) as Next;
  const end = (line: string): Next => ({
    who: null,
    line,
    href: home,
    action: "Open the shipment",
    by: null,
  });
  return end(arrived(s) ? `${order} has arrived.` : `${order} has ended.`);
}

/** Money that sits in the contract until its shipper takes it back: past its deadline, or with a carrier that was replaced. */
export const owes = (trips: readonly Trip[], now: number) =>
  trips.some((t) => refundWaiting(t, now) || (!t.live && t.status === "open"));
/**
 * The shipment that waits for somebody, and its step. It is the newest one. When that one is over, an older shipment
 * comes before its end only if it has money to return: after "start again" both are Order 204, and a pickup left half
 * way in the old one must not hide that the new one has arrived. shipments: newest first.
 */
export function nextOf(
  shipments: readonly Shipment[],
  now: number,
  ours?: Ours,
): { shipment: Shipment; next: Next } | null {
  const [newest, ...older] = shipments;
  if (!newest) return null;
  const next = nextStep(newest, now, saidNothing, ours);
  if (next.who) return { shipment: newest, next };
  const owing = older.find((s) => owes(s.trips, now));
  return owing ? { shipment: owing, next: nextStep(owing, now, saidNothing, ours) } : null;
}

/**
 * The one button under a next step. The company itself gets the press. In the demo this browser holds the other
 * companies too, so the button steps into the one that is next and opens the screen where its press is. A company that
 * this browser does not hold gets no button: nobody acts as somebody else. me and seats: the addresses that sign this
 * order. shared: the link a stranger reads.
 */
export function nextPress(
  next: Next,
  me: string,
  seats: readonly { n: number; signer: { address: string } }[],
  shared?: string | null,
): { label: string; href: string } | null {
  if (!next.who)
    return shared
      ? { label: "Open the shared link", href: shared }
      : { label: "Open the shipment", href: next.href };
  if (next.who.address === me || next.with === me) return { label: next.action, href: next.href };
  const seat = seats.find((s) => s.signer.address === next.who?.address);
  if (!seat) return null;
  const [path, hash] = next.href.split("#");
  return { label: `Go on as ${next.who.name}`, href: `${path}?seat=${seat.n}${hash ? `#${hash}` : ""}` };
}

/** What a screen shows of a next step: the sentence, and the one button if there is one. */
export type Step = {
  line: string;
  press: { label: string; href: string } | null;
  /** A second, quieter way on. */
  more?: { label: string; href: string } | null;
  /** The press is the acting company's own. A list that has a row for it already does not say it twice. */
  mine?: boolean;
};
/**
 * The step a list shows: the one of the shipment that waits for somebody, and after the last trip the end of the
 * newest one. Null when there is no shipment. me and seats: the companies' usual addresses.
 */
export function stepOf(
  shipments: readonly Shipment[],
  now: number,
  me: string,
  seats: Parameters<typeof nextPress>[2],
  shared?: (shipment: Shipment) => string | null,
): (Step & { shipment: Shipment; next: Next }) | null {
  const [newest] = shipments;
  const ours: Ours = (trip) => seats.some((s) => s.signer.address === trip.carrier?.address);
  const found =
    nextOf(shipments, now, ours) ??
    (newest ? { shipment: newest, next: nextStep(newest, now, saidNothing, ours) } : null);
  if (!found) return null;
  const { shipment, next } = found;
  // A stop may sign this order with an address made for it, and a next step names that one.
  const own = signsAs(me, shipment.id);
  const here = seats.map(({ n, signer }) => ({
    n,
    signer: { address: signsAs(signer.address, shipment.id) },
  }));
  return {
    shipment,
    next,
    line: next.line,
    press: nextPress(next, own, here, shared?.(shipment)),
    mine: next.who?.address === own,
  };
}

/**
 * Where Home's one button leads for a shipment under way: the screen of the next press, as the company whose press it
 * is. The address always names that company's seat, because Home does not know who acts on the next screen: a wallet
 * or a carrier that opened the shipper's plan would be told that there is no such shipment. Null when the press is a
 * company's that this browser does not hold, or the shipment is over.
 */
export function carryOn(
  shipment: Shipment,
  now: number,
  seats: Parameters<typeof nextPress>[2],
): { line: string; href: string } | null {
  const step = stepOf([shipment], now, "", seats);
  return step?.press && step.next.who ? { line: step.line, href: step.press.href } : null;
}
