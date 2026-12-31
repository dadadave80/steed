// What the shipper's screens work out from the server's facts: what needs them, where the box is, and what a plan lacks.
// now is always the last closed ledger's time, never the visitor's clock. Nothing here asks a server or a ledger.
import { type Money, moneyOf, parseReport } from "@steed/sdk/shipment";
import type { Company, Mode, Report, Shipment, Trip } from "@steed/sdk/shipment-wire";
import { readOrder } from "./agreed";
import { clock, day, hours, num, statusTone, statusWords, type Tone, xlm } from "./words";

export type Need = {
  /** The row in app.md section 8, from 1 to 9. */
  rank: 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9;
  kind:
    | "refund"
    | "proof"
    | "late"
    | "pickup"
    | "report"
    | "refused"
    | "unproven"
    | "twin"
    | "unlocked"
    | "setup"
    | "again";
  /** The shipment's id, and the order number people know it by. */
  shipment: string;
  order: string;
  position: number | null;
  what: string;
  why: string;
  /** Stroops this is about. */
  money: bigint | null;
  /** The ledger time it must happen before. */
  by: number | null;
  action: string;
  andThen: string | null;
  /** The waybill whose money the button returns. Without one the button opens href. */
  waybill: string | null;
  href: string;
  /** What the shipper may set aside once it has seen it, under this key. No money waits for it. */
  aside?: string;
};

/** The next ledger may already hold the missing call, so a deadline counts as passed this many seconds later. */
const SETTLE = 10;
/** A lock lands within a ledger or two. A waybill still missing after this long did not go through. */
const LOCK_SECS = 30;
export const INVITE_SECS = 72 * 3600;

const names = ["no", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];
export const number = (n: number) => names[n] ?? String(n);
export const capital = (words: string) => words.charAt(0).toUpperCase() + words.slice(1);
export const plural = (n: number, one: string, more = `${one}s`) => `${n} ${n === 1 ? one : more}`;
/** 1, 1 and 2, or 1, 2 and 3. */
export const listed = (parts: (string | number)[]) =>
  parts.length < 2 ? parts.join("") : `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
export const shortAddress = (address: string) => `${address.slice(0, 4)}…${address.slice(-4)}`;
const DAY = 86_400;
export const UNITS = { days: DAY, hours: 3600, minutes: 60 } as const;
export type Unit = keyof typeof UNITS;
/** The largest unit that a length of time fills whole. Seconds round to minutes. */
export const unitOf = (secs: number): Unit =>
  (Object.keys(UNITS) as Unit[]).find((unit) => secs >= UNITS[unit] && secs % UNITS[unit] === 0) ??
  "minutes";
/** A length of time in that unit: 25 minutes, 36 hours, 3 days. */
export const span = (secs: number) => {
  const unit = unitOf(secs);
  return plural(Math.round(secs / UNITS[unit]), unit.slice(0, -1));
};
/** The deadlines a person's own order starts with, counted from the lock. The demo keeps its short ones. */
export const OWN_TIMES = { pickupBy: DAY, deliverBy: 3 * DAY, proveSecs: DAY } as const;
/** The deadlines of the trip after one with these, where a plan counts in days. Six such trips end within 14 days. */
export const nextDays = (last: Pick<Trip["terms"], "deliverBy">) => ({
  pickupBy: last.deliverBy + DAY,
  deliverBy: last.deliverBy + 2 * DAY,
});
/** What a plan's deadlines would be for a lock at this moment. Empty until the ledger's time is known. */
export function lockedNowWords({ pickupBy, deliverBy }: Trip["terms"], now: number): string {
  if (!now || isClock(pickupBy)) return "";
  const at = (secs: number) => `${day(now + secs)}, ${hours(now + secs)}`;
  return `If you lock now, pick up by ${at(pickupBy)}, and deliver by ${at(deliverBy)} UTC.`;
}
/** What nobody can undo once a trip is picked up, and which money still comes back. Empty for a trip that is over. */
export function noStopWords({ status, terms }: Pick<Trip, "status" | "terms">, now: number): string {
  if (!now || !["planned", "waiting", "open", "moving"].includes(status)) return "";
  const by = isClock(terms.deliverBy) ? terms.deliverBy : now + terms.deliverBy;
  const back = xlm(BigInt(terms.deliveryFee) + BigInt(terms.bonus));
  return `Nobody can stop this trip after the pickup. If the box is not signed for by ${day(by)}, ${hours(by)} UTC, ${back} XLM comes back.`;
}
export const MODES: Record<Mode, string> = {
  boat: "Boat",
  truck: "Truck",
  drone: "Drone",
  other: "Other",
};

export const tripTotal = (trip: Pick<Trip, "terms">) =>
  BigInt(trip.terms.pickupFee) + BigInt(trip.terms.deliveryFee) + BigInt(trip.terms.bonus);
export const totalOf = (money: Money) => money.toLock + money.locked + money.carriers + money.back;
export const liveTrips = (trips: readonly Trip[]) => trips.filter((trip) => trip.live);
export const unlocked = (trip: Trip) => trip.status === "planned" || trip.status === "waiting";
export const lockedNow = (trip: Trip) => moneyOf([trip]).locked;
export const carrierName = (trip: Trip) =>
  trip.carrier ? (trip.carrier.name ?? shortAddress(trip.carrier.address)) : "the carrier";

/** When this waybill's money can come back to the shipper without the shipper's signature. */
export function deadline(trip: Trip): number | null {
  if (trip.status === "open") return trip.terms.pickupBy;
  if (trip.status === "moving") return trip.terms.deliverBy;
  return trip.status === "delivered" ? (trip.deliveredAt ?? 0) + trip.terms.proveSecs : null;
}
export function refundWaiting(trip: Trip, now: number): boolean {
  const due = deadline(trip);
  return due !== null && now >= due + SETTLE;
}
/** The trips a report is about, by its waybill. */
export function readReport(shipment: Pick<Shipment, "trips">, report: Report) {
  const fields = parseReport(report.text);
  const trip = shipment.trips.find((t) => t.waybillId === report.waybillId);
  return fields && trip ? { ...fields, trip, by: report.signer } : null;
}
/**
 * The report with which a stop refused a box that is still on its way. A signature for the box after it says that the
 * stop took it all the same. These are words on a screen: nobody is stopped from signing by them.
 */
export const refusalOf = (
  reports: Report[],
  { waybillId, deliveredAt, receiver }: Pick<Trip, "waybillId" | "deliveredAt" | "receiver">,
) => {
  if (!waybillId || deliveredAt !== null || !receiver) return undefined;
  const last = reports.findLast(
    (r) => r.waybillId === waybillId && r.signer.address === receiver.address,
  );
  return last && parseReport(last.text)?.condition === "refused" ? last : undefined;
};

export const CONDITIONS = {
  intact: "intact",
  opened: "opened",
  damaged: "damaged",
  missing: "some missing",
  refused: "refused",
} as const;

/** Where the box is, from the contract's times. ended: that trip's deadline passed and nobody signed for the box. */
export function boxAt(shipment: Pick<Shipment, "stops" | "trips">) {
  const moved = shipment.trips
    .filter((trip) => trip.pickedAt !== null)
    .sort((a, b) => (b.pickedAt ?? 0) - (a.pickedAt ?? 0));
  const trip = moved[0];
  if (!trip) return null;
  if (trip.deliveredAt === null) return { trip, stop: null, since: trip.pickedAt ?? 0 };
  const stop = shipment.stops.find((s) => s.position === trip.position) ?? null;
  return { trip, stop, since: trip.deliveredAt };
}
export function arrived(shipment: Pick<Shipment, "stops" | "trips" | "tripCount">): boolean {
  const box = boxAt(shipment);
  return !!box && box.trip.deliveredAt !== null && box.trip.position === shipment.tripCount;
}

/**
 * Whether the box went on out of this company's sight. A carrier sees its own trips only: it knows that the next stop
 * signed for the box, and not where the box is after that.
 */
export function boxLeft(shipment: Pick<Shipment, "role" | "stops" | "trips" | "tripCount">): boolean {
  const box = boxAt(shipment);
  if (shipment.role === "shipper" || !box?.trip.deliveredAt) return false;
  const next = box.trip.position + 1;
  return next <= shipment.tripCount && !shipment.trips.some((t) => t.live && t.position === next);
}

/**
 * The order's number a page shows. Where the order's text is given it is read from it, because that text is what the
 * shipment's fingerprint covers. A carrier or a stop is given no text, and sees the number the server lists.
 */
export const numberOf = (shipment: Pick<Shipment, "number" | "orderFile">): string =>
  readOrder(shipment.orderFile)?.number ?? shipment.number;

type Trips = Pick<Shipment, "trips" | "tripCount">;
/** The trips a shipment has by its count, and that the answer does not show. */
const unshown = ({ trips, tripCount }: Trips) =>
  Array.from({ length: tripCount }, (_, n) => n + 1).filter(
    (position) => !trips.some((t) => t.live && t.position === position),
  );
/**
 * Which trips of an arrived shipment are not proven sealed and cold, and what to do. Empty when every trip is: a trip
 * that is not shown, or that stands in a state without a proof, counts as one with no proof.
 */
function unproven(shipment: Trips): string {
  const live = liveTrips(shipment.trips);
  const which = (is: (status: Trip["status"]) => boolean) =>
    live.filter((t) => is(t.status)).map((t) => t.position);
  const said = (found: number[], one: (trips: string) => string) =>
    found.length ? [one(`trip${found.length > 1 ? "s" : ""} ${listed(found)}`)] : [];
  const warm = which((status) => status === "warm");
  const none = which((status) => !["cold", "warm", "refunded"].includes(status));
  const words = [
    ...said(
      warm,
      (t) => `${capital(t)} ${warm.length > 1 ? "were" : "was"} proven opened or out of range.`,
    ),
    ...said(
      which((status) => status === "refunded"),
      (t) => `No proof was filed for ${t}.`,
    ),
    ...said(
      [...new Set([...none, ...unshown(shipment)])].sort((a, b) => a - b),
      (t) => `There is no proof for ${t} yet.`,
    ),
  ];
  return words.length ? `${words.join(" ")} Check the goods before anyone uses them.` : "";
}

/** One line for a whole shipment. A member sees its own trips only, so it is never told about every trip. */
export function shipmentWords(shipment: Shipment, now: number): string {
  const order = `Order ${numberOf(shipment)}`;
  const box = boxAt(shipment);
  const whole = shipment.role === "shipper";
  if (!box) return whole ? `${order} has not started.` : `${order}. Your trip has not started.`;
  if (box.trip.deliveredAt === null) {
    const refused = refusalOf(shipment.reports, box.trip);
    if (refused)
      return `${refused.signer.name ?? "The stop"} refused the box. ${carrierName(box.trip)} still has it.`;
    const holder = `${carrierName(box.trip)} since ${clock(box.since, now)}`;
    return box.trip.status === "moving" && now < box.trip.terms.deliverBy
      ? `The box is on trip ${box.trip.position} of ${shipment.tripCount}, with ${holder}.`
      : `The box is with ${holder}. It was never signed for.`;
  }
  if (whole && arrived(shipment))
    return `${order} arrived. ${unproven(shipment) || "Every trip is proven sealed and cold."}`;
  const stop = box.stop?.name ?? "the stop";
  return boxLeft(shipment)
    ? `${capital(stop)} signed for the box at ${clock(box.since, now)}. It leaves there with the next carrier.`
    : `The box is at ${stop} since ${clock(box.since, now)}.`;
}

/**
 * The count of an order that has arrived, when goods are missing or the box was not whole: the last stop's last word, or
 * where it says nothing the last count before it. Null when every count is right.
 */
export function shortCount(shipment: Shipment) {
  if (!arrived(shipment)) return null;
  const counts = [...shipment.reports]
    .sort((a, b) => a.createdAt - b.createdAt)
    .flatMap((report) => readReport(shipment, report) ?? [])
    .filter(({ trip, by }) => trip.receiver?.address === by.address);
  const last = counts
    .filter(({ trip }) => !counts.some((other) => other.trip.position > trip.position))
    .at(-1);
  if (!last || (last.condition === "intact" && last.counted >= last.expected)) return null;
  return `${num(last.counted)} of ${num(last.expected)} counted at ${stopName(shipment, last.trip.position)}${
    last.condition === "intact" || last.condition === "missing" ? "" : `, ${CONDITIONS[last.condition]}`
  }.`;
}
const stopName = ({ stops }: Pick<Shipment, "stops">, position: number) =>
  stops.find((s) => s.position === position)?.name ?? `stop ${position + 1}`;
/** Where the box stands or who has it, for an order that waits for a new plan. */
function whereBox(shipment: Shipment): string {
  const box = boxAt(shipment);
  if (box && !box.trip.deliveredAt) return `${carrierName(box.trip)} still has the box.`;
  return `The box is still at ${stopName(shipment, box?.trip.position ?? 0)}.`;
}

/** The board row's state line, for the trip in play. A carrier or a stop is told of its own trips, and of no other. */
export function rowWords(shipment: Shipment, now: number): { words: string; tone: Tone } {
  const trips = liveTrips(shipment.trips);
  if (trips.every((trip) => trip.status === "planned"))
    return { words: "Planned. Not locked.", tone: "outline" };
  const trip = trips.find((t) => !["cold", "warm", "refunded"].includes(t.status));
  if (trip) {
    // The row names the trip and its try itself.
    const line = statusWords({ ...trip, attempt: 0 }, now);
    const again = trip.attempt > 0 ? `, ${tries(trip.attempt)} try` : "";
    return {
      words: `Trip ${trip.position} of ${shipment.tripCount}${again}. ${line}`,
      tone: statusTone(trip, now),
    };
  }
  const box = boxAt(shipment);
  if (box && arrived(shipment) && shipment.role !== "shipper") {
    const [cold, not] = [true, false].map((is) =>
      trips.filter((t) => (t.status === "cold") === is).map((t) => t.position),
    ) as [number[], number[]];
    const which = not.length ? not : cold;
    return {
      words: `Arrived ${day(box.since)}. Trip${which.length > 1 ? "s" : ""} ${listed(which)} ${
        which.length > 1 ? "are" : "is"
      }${not.length ? " not" : ""} proven sealed and cold.`,
      tone: not.length ? "orange" : "outline",
    };
  }
  if (box && arrived(shipment)) {
    const cold = !unproven(shipment);
    const short = shortCount(shipment);
    return {
      words: `Arrived ${day(box.since)}. ${short ? `${short} ` : ""}${cold ? "Every" : "Not every"} trip ${cold ? "" : "is "}proven sealed and cold.`,
      tone: cold && !short ? "outline" : "orange",
    };
  }
  const last = trips.find((t) => t.status === "refunded") ?? (trips[trips.length - 1] as Trip);
  return {
    words: `Trip ${last.position} of ${shipment.tripCount}. ${statusWords({ ...last, attempt: 0 }, now)}`,
    tone: statusTone(last, now),
  };
}
export const tries = (attempt: number) =>
  ["first", "second", "third", "fourth", "fifth"][attempt] ?? `number ${attempt + 1}`;

/** Time left in words. soon: under two minutes, when the screens turn it orange and say closing soon. */
export function left(by: number, now: number): { words: string; soon: boolean } {
  const secs = by - now;
  if (secs <= 0) return { words: "Waiting for the next ledger", soon: true };
  const soon = secs < 120;
  const minutes = Math.floor(secs / 60);
  const words =
    secs < 60
      ? `${secs} s left`
      : minutes < 120
        ? `${minutes} min left`
        : minutes < 2880
          ? `${Math.floor(minutes / 60)} hours left`
          : `${Math.floor(minutes / 1440)} days left`;
  return { words: soon ? `${words}, closing soon` : words, soon };
}

/** An empty place in the plan: who was asked, and whether that invitation still stands. */
export type Gap = {
  slot: string;
  position: number;
  kind: "carrier" | "stop";
  label: string | null;
  sentAt: number | null;
  over: boolean;
};
export function gaps(shipment: Shipment, now: number): Gap[] {
  const invite = (slot: string) => shipment.invites?.find((i) => i.slot === slot && !i.acceptedBy);
  const gap = (kind: Gap["kind"], position: number): Gap => {
    const slot = `${kind}:${position}`;
    const sent = invite(slot);
    return {
      slot,
      position,
      kind,
      label: sent?.label ?? null,
      sentAt: sent ? sent.expiresAt - INVITE_SECS : null,
      over: !!sent && sent.expiresAt <= now,
    };
  };
  return [
    ...liveTrips(shipment.trips)
      .filter((trip) => unlocked(trip) && !trip.carrier)
      .map((trip) => gap("carrier", trip.position)),
    ...shipment.stops.filter((stop) => !stop.company).map((stop) => gap("stop", stop.position)),
  ];
}

/** What a place is called on the plan: "trip 2" for its carrier, or "stop 1". Stops count from 1, as on the page. */
export function placeName(slot: string): string {
  const [kind, n] = slot.split(":");
  return kind === "stop" ? `stop ${Number(n) + 1}` : `trip ${n}`;
}
/** The company in a place of the plan, if one has accepted. */
export function inPlace(
  { stops, trips }: Pick<Shipment, "stops" | "trips">,
  slot: string,
): Company | null {
  const [kind, n] = [slot.split(":")[0], Number(slot.split(":")[1])];
  return kind === "stop"
    ? (stops.find((stop) => stop.position === n)?.company ?? null)
    : (liveTrips(trips).find((trip) => trip.position === n)?.carrier ?? null);
}
/**
 * Whether the company in a place can still be taken off the plan, by the server's own rule. It cannot while a waybill
 * that is locked, or on its way to the ledger, names it. A sealed plan keeps its two ends, because they are part of
 * the shipment's id. The carrier of a trip whose money came back is changed where that trip is planned again.
 */
export function removable(shipment: Pick<Shipment, "stops" | "trips" | "shipmentId">, slot: string) {
  const company = inPlace(shipment, slot);
  if (!company) return false;
  const [kind, n] = [slot.split(":")[0], Number(slot.split(":")[1])];
  const trips = liveTrips(shipment.trips);
  const named = trips.some(
    (trip) =>
      trip.waybillId &&
      trip.status !== "refunded" &&
      [trip.carrier, trip.giver, trip.receiver].some((one) => one?.address === company.address),
  );
  const fixed =
    kind === "stop"
      ? shipment.shipmentId && (n === 0 || n === trips.length)
      : trips.some((trip) => trip.position === n && trip.waybillId);
  return !named && !fixed;
}

/** A trip whose money went back before the box arrived. Nothing moves until it is planned again. */
export const stranded = (trip: Trip) =>
  trip.live && trip.status === "refunded" && trip.deliveredAt === null;
/** The stranded trip that has to be planned again before the trips after it are locked, if any of those waits. */
export function planFirst(trips: readonly Trip[]): Trip | null {
  const first = liveTrips(trips).find(stranded);
  return first && trips.some((t) => t.live && unlocked(t) && t.position > first.position) ? first : null;
}
/**
 * The carrier that still has a trip's box: it signed the last pickup of this trip, nobody signed for the box, and the
 * money that was left went back. Null while the box is at a stop.
 */
export function holderOf(
  trips: readonly Trip[],
  { position, attempt }: Pick<Trip, "position" | "attempt">,
): Company | null {
  const last = trips
    .filter((t) => t.position === position && t.attempt <= attempt && t.pickedAt !== null)
    .sort((a, b) => b.attempt - a.attempt)[0];
  return last?.status === "refunded" && last.deliveredAt === null ? last.carrier : null;
}
/**
 * The carrier that has the box before a later try starts, for any company that looks. A new carrier is not shown the
 * try before its own, so for it the plan tells: the old carrier hands the box over itself, and the shipper hands over
 * only a box that its carrier has kept.
 */
export function boxWith(
  shipment: Pick<Shipment, "shipper" | "stops" | "trips">,
  trip: Trip,
): Company | null {
  const { position, attempt, giver, carrier } = trip;
  if (!attempt) return null;
  const holder = holderOf(shipment.trips, { position, attempt: attempt - 1 });
  const stop = shipment.stops.find((s) => s.position === position - 1)?.company;
  if (holder || !giver || giver.address === stop?.address) return holder;
  return giver.address === shipment.shipper.address ? carrier : giver;
}
/** Why no further try of a trip can be planned, with what is left to do. Null while there is room for one. */
export function noMoreTries(shipment: Pick<Shipment, "trips">, trip: Trip): string | null {
  const why =
    trip.attempt >= 4
      ? "This trip has had five tries, and that is the most."
      : shipment.trips.length >= 12
        ? "This shipment has had twelve tries on all its trips, and that is the most."
        : "";
  const after = shipment.trips.some((t) => t.position > trip.position && lockedNow(t) > 0n);
  return why
    ? `${why} ${after ? "Take back the money of the trips after it, and write" : "Write"} a new order for the box.`
    : null;
}

/** Everything that waits for the shipper, the most urgent first. */
export function needsYou(shipments: readonly Shipment[], now: number): Need[] {
  const found: (Need & { due: number })[] = [];
  for (const shipment of shipments) {
    const home = `/shipments/${shipment.id}`;
    const add = (
      need: Pick<Need, "rank" | "kind" | "what" | "why" | "action"> & Partial<Need>,
      due = need.by ?? Number.MAX_SAFE_INTEGER,
    ) =>
      found.push({
        shipment: shipment.id,
        order: numberOf(shipment),
        position: null,
        money: null,
        by: null,
        andThen: null,
        waybill: null,
        href: home,
        ...need,
        due,
      });
    const stop = (position: number) => stopName(shipment, position);
    const live = liveTrips(shipment.trips);

    for (const trip of shipment.trips) {
      const { position, status, terms } = trip;
      const due = deadline(trip);
      if (due === null) continue;
      const money = lockedNow(trip);
      const back = `${xlm(money)} XLM`;
      const open = {
        position,
        money,
        by: due,
        action: `Open trip ${position}`,
        href: `${home}/trips/${position}`,
      };
      if (refundWaiting(trip, now)) {
        const [what, when] =
          status === "open"
            ? [`Nobody picked up trip ${position}`, `The pickup deadline was ${clock(due, now)}.`]
            : status === "moving"
              ? [
                  `Trip ${position} was never signed for`,
                  `The delivery deadline was ${clock(due, now)}.`,
                ]
              : [`Trip ${position} filed no proof`, `The proof was due by ${clock(due, now)}.`];
        add(
          {
            rank: 1,
            kind: "refund",
            position,
            what,
            why: `${when} The money is still in the contract.`,
            money,
            action: `Return ${back}`,
            andThen: status === "open" && trip.live ? "Replace the carrier" : null,
            waybill: trip.waybillId,
          },
          due,
        );
      } else if (status === "delivered")
        add({
          ...open,
          rank: 2,
          kind: "proof",
          what: `Trip ${position} has no proof yet`,
          why: `Delivered ${clock(trip.deliveredAt ?? 0, now)}. If no proof comes, ${back} can come back.`,
        });
      else if (status === "moving") {
        // A stop that refused the box is a row of its own.
        if (!refusalOf(shipment.reports, trip) && 4 * (due - now) < due - (trip.pickedAt ?? 0))
          add({
            ...open,
            rank: 3,
            kind: "late",
            what: `Trip ${position} is not signed for yet`,
            why: `Due at ${stop(position)} by ${clock(due, now)}. After that the carrier keeps ${xlm(BigInt(terms.pickupFee))} and ${back} can come back.`,
          });
      } else if (!trip.live)
        add({
          rank: 7,
          kind: "twin",
          position,
          what: `Trip ${position} has two live waybills`,
          why: "Two carriers have money waiting for the same trip. Take the old one back.",
          money,
          by: due,
          action: `Take back ${back}`,
          waybill: trip.waybillId,
        });
      else {
        // The window runs from the moment the box could be picked up: the delivery before it, or this trip's lock.
        const before = live.find((t) => t.position === position - 1);
        const since =
          position > 1
            ? (before?.deliveredAt ?? null)
            : (shipment.log?.findLast((l) => l.kind === "waybill.registered" && l.position === 1)?.at ??
              shipment.createdAt);
        const holder = boxWith(shipment, trip);
        if (since !== null && 4 * (due - now) < due - since)
          add({
            ...open,
            rank: 4,
            kind: "pickup",
            what: `Nobody has picked up trip ${position} yet`,
            why: `The window closes at ${clock(due, now)}. After that ${back} can come back and the box stays ${
              holder ? `with ${holder.name ?? shortAddress(holder.address)}` : `at ${stop(position - 1)}`
            }.`,
            andThen: `Take back ${back}`,
          });
      }
    }

    // A stop may count again. Its last word on a waybill is the one that stands.
    const counts = new Map<string, Report>();
    for (const report of [...shipment.reports].sort((a, b) => a.createdAt - b.createdAt))
      counts.set(`${report.waybillId}/${report.signer.address}`, report);
    for (const report of counts.values()) {
      const count = readReport(shipment, report);
      if (!count || (count.condition === "intact" && count.counted >= count.expected)) continue;
      const { trip } = count;
      // Once the deadline has passed, its money is what needs the shipper. Once that is back, nobody can sign any more.
      if (
        trip.status === "moving" &&
        refusalOf(shipment.reports, trip) === report &&
        now < trip.terms.deliverBy
      ) {
        add({
          rank: 3,
          kind: "refused",
          position: trip.position,
          what: `${stop(trip.position)} refused the box of trip ${trip.position}`,
          why: `${carrierName(trip)} still has it. ${stop(trip.position)} can still sign for it. If not, ${xlm(lockedNow(trip))} XLM can come back after the deadline.`,
          by: trip.terms.deliverBy,
          action: `Open trip ${trip.position}`,
          href: `${home}/trips/${trip.position}`,
        });
        continue;
      }
      add({
        rank: 5,
        kind: "report",
        position: count.trip.position,
        what: `${count.by.name ?? shortAddress(count.by.address)} reported a problem on trip ${count.trip.position}`,
        why: `${num(count.counted)} of ${num(count.expected)}, ${CONDITIONS[count.condition]}. A report moves no money.`,
        action: "Read the report",
        href: `${home}#report-${report.id}`,
        aside: `${shipment.id}/report/${report.id}`,
      });
    }

    // A proof that can still come is not a failed trip, so this waits for the proof windows.
    if (
      arrived(shipment) &&
      (live.some((t) => t.status !== "cold" && (t.status !== "delivered" || refundWaiting(t, now))) ||
        (shipment.role === "shipper" && unshown(shipment).length > 0))
    )
      add({
        rank: 6,
        kind: "unproven",
        what: "Not every trip is proven sealed and cold",
        why: unproven(shipment),
        action: "Open the shipment",
        aside: `${shipment.id}/unproven`,
      });

    const [gap, ...others] = gaps(shipment, now);
    const waiting = live.filter(
      (t) => t.status === "planned" || (t.status === "waiting" && now - shipment.updatedAt >= LOCK_SECS),
    );
    // Money that is locked for the trips after this one waits for a box that does not move.
    for (const trip of live.filter(stranded)) {
      const full = noMoreTries(shipment, trip);
      add({
        rank: 4,
        kind: "again",
        position: trip.position,
        what: full
          ? `Trip ${trip.position} cannot be planned again`
          : `Trip ${trip.position} has to be planned again`,
        why: full ?? `Its money came back before the box arrived. ${whereBox(shipment)}`,
        action: full ? "Open the plan" : `Plan trip ${trip.position} again`,
        href: `${home}/plan#trip-${trip.position}`,
        ...(!moneyOf(shipment.trips).locked && { aside: givenUp(shipment.id, trip) }),
      });
    }

    if (gap) {
      const none = live.every(unlocked);
      const empty = [gap, ...others];
      const over = empty.find((g) => g.over && g.sentAt !== null);
      const names = empty.map(
        (g) => g.label ?? (g.kind === "stop" ? stop(g.position) : `trip ${g.position}'s carrier`),
      );
      const ranOut = (g: Gap) => {
        const end = (g.sentAt ?? 0) + INVITE_SECS;
        return `ran out at ${hours(end)} on ${day(end)}. Send a new one.`;
      };
      const one = {
        what:
          gap.kind === "carrier"
            ? `Trip ${gap.position} has no carrier yet`
            : `${stop(gap.position)} has not accepted yet`,
        why:
          gap.sentAt === null
            ? "Nobody has been invited yet."
            : gap.over
              ? `The invitation ${ranOut(gap)}`
              : `The invitation was sent at ${clock(gap.sentAt, now)} and has not been accepted.`,
      };
      const many = {
        what: "Waiting for companies",
        why: empty.every((g) => g.sentAt === null)
          ? `Nobody has been invited to ${empty.length} of its places yet.`
          : `${
              names.length > 3 ? `${capital(number(names.length))} companies` : capital(listed(names))
            } have not accepted yet.${
              over ? ` The invitation for ${over.label ?? placeName(over.slot)} ${ranOut(over)}` : ""
            }`,
      };
      const said = others.length ? many : one;
      add({
        rank: 9,
        kind: "setup",
        position: gap.position,
        what: said.what,
        why: `${said.why}${none ? " You lock the money when all have accepted." : ""}`,
        money: moneyOf(live).toLock || null,
        action: "See who is missing",
        href: `${home}/plan`,
      });
    } else if (waiting.length && !planFirst(live)) {
      const each = waiting.map((t) => t.position);
      const money = waiting.reduce((sum, t) => sum + tripTotal(t), 0n);
      const only = waiting.length === 1 ? waiting[0] : undefined;
      const none = live.length === waiting.length;
      add({
        rank: 8,
        kind: "unlocked",
        position: each[0] ?? null,
        what: only
          ? `Trip ${only.position} is not locked`
          : none
            ? "Nothing is locked yet"
            : `Trips ${listed(each)} are not locked`,
        why: only ? `${carrierName(only)} sees no money for it.` : "The carriers see no money for them.",
        money,
        action: none && !only ? "Open the plan" : lockWords(waiting),
        href: `${home}/plan`,
      });
    }
  }
  return found.sort((a, b) => a.rank - b.rank || a.due - b.due).map(({ due: _, ...need }) => need);
}

/** What the shipper sets aside when it gives a trip up whose money came back. A new try of it asks again. */
const givenUp = (id: string, { position, attempt }: Trip) => `${id}/again/${position}.${attempt}`;
/** Whether the shipper gave this order up: its box stands still, no money is locked, and that was set aside. */
export function isGivenUp({ id, trips }: Pick<Shipment, "id" | "trips">, aside: readonly string[]) {
  const still = liveTrips(trips).filter(stranded);
  return !!still.length && still.every((trip) => aside.includes(givenUp(id, trip)));
}

/** The lock button's words for the trips that one press locks. */
export function lockWords(trips: readonly Trip[], all = false): string {
  const money = `${xlm(trips.reduce((sum, t) => sum + tripTotal(t), 0n))} XLM`;
  const only = trips.length === 1 ? trips[0] : undefined;
  if (only?.attempt) return `Lock trip ${only.position} again, ${money}`;
  if (all) return `Lock ${money}`;
  return `Lock trip${only ? "" : "s"} ${listed(trips.map((t) => t.position))}, ${money}`;
}

/** The board's money line, and what anybody could send back this moment. */
export function boardMoney(shipments: readonly Shipment[], now: number) {
  const trips = shipments.flatMap((s) => s.trips);
  return {
    money: moneyOf(trips),
    back: trips.filter((t) => refundWaiting(t, now)).reduce((sum, t) => sum + lockedNow(t), 0n),
  };
}

/** Until the lock a deadline counts from the moment of locking. After it, it is a time on the ledger. */
export const isClock = (time: number) => time > 1_000_000_000;
/** Why this plan must not be signed, or null. It looks only at the trips a press would lock. */
export function planFault(shipment: Pick<Shipment, "shipper" | "trips">, now: number): string | null {
  for (const trip of liveTrips(shipment.trips).filter(unlocked)) {
    const { position, terms, carrier } = trip;
    const sides = [shipment.shipper, trip.giver, trip.receiver].map((c) => c?.address);
    // While a carrier still has the box, it goes on with it or hands it over itself. The lock's own guard asks the
    // ledger the same (lockable in agreed.ts).
    const holder = holderOf(shipment.trips, { position, attempt: trip.attempt - 1 });
    const name = holder && (holder.name ?? shortAddress(holder.address));
    const goesOn = carrier?.address === holder?.address;
    if (holder && carrier && goesOn === (trip.giver?.address === holder.address))
      return goesOn
        ? `${name} still has this box, so it cannot take it over from itself. Change trip ${position} and say that it keeps the box.`
        : `${name} still has this box. Change trip ${position} and say who takes it.`;
    if (carrier && sides.includes(carrier.address))
      return "A carrier cannot also be the shipper or a stop on its own trip.";
    if (BigInt(terms.deliveryFee) <= 0n || BigInt(terms.bonus) <= 0n)
      return `Trip ${position} needs a price for the delivery and a price for the bonus.`;
    const [pickup, deliver] = [terms.pickupBy, terms.deliverBy].map((t) =>
      isClock(t) ? t - now : t,
    ) as [number, number];
    if (pickup <= 0) return `Trip ${position}'s pickup deadline has passed. Change its deadlines.`;
    if (deliver - pickup < 60)
      return `Trip ${position} needs at least one minute between the pickup and the delivery.`;
    if (terms.proveSecs < 60 || terms.proveSecs > DAY)
      return `Trip ${position} needs between 1 minute and 1 day to prove.`;
    if (deliver > 14 * DAY)
      return `The whole plan must end within 14 days of locking. Trip ${position} ends on day ${Math.ceil(deliver / DAY)}. Lock it later, or shorten the plan.`;
  }
  return null;
}

/** XLM as people type it, in stroops. Null when it is not an amount. */
export function stroops(typed: string): bigint | null {
  const m = /^(\d{1,9})(?:\.(\d{1,7}))?$/.exec(typed.trim());
  return m ? BigInt(m[1] as string) * 10_000_000n + BigInt((m[2] ?? "").padEnd(7, "0")) : null;
}
