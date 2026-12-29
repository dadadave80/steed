// The checks made before any key signs. The Steed server is an index, so its answers never decide who is paid, how
// much or for which trip. Each check answers null when things agree, or names the first thing that does not.
import type { Shipment, Trip } from "@steed/sdk/shipment-wire";
import type { Waybill, WaybillTerms } from "@steed/sdk/waybill-types";

/** What the page says when a server answer is not the plan the shipper pressed on. */
export const NOT_THE_PLAN =
  "Steed's answer does not match the plan on this screen. Nothing was signed and nothing was sent.";
/** What the page says when a server answer points at a waybill that is not this trip. */
export const NOT_THE_LEDGER =
  "Steed's answer does not match the ledger. Nothing was signed and nothing was sent.";

/** What the page says when Stellar listed only a part of the shipper's waybills. A half-read ledger is not an empty one. */
export const NOT_ALL_READ =
  "Stellar did not give the whole answer. Nothing was signed and nothing was sent.";
/** What the page says when a server answer would lock a trip that this browser has already signed a lock for. */
export const NOT_THE_RECORD =
  "Steed's answer does not match the lock this browser signed before. Nothing was signed and nothing was sent.";
/** What the page says when an answer describes another shipment than the one this browser fixed at its first lock. */
export const NOT_THE_SEALED =
  "This shipment does not match the one this browser sealed. Nothing was signed and nothing was sent.";
/** What the page says when this browser will not keep a note of a lock. Without the note it could lock twice. */
export const NOT_KEPT =
  "This browser did not keep a note of the lock. Nothing was signed and nothing was sent.";
/** What the page says when a plan's pickup time is over. The contract takes no such lock. */
export const LATE_PLAN = "The plan's times have passed. Nothing was signed and nothing was sent.";
/** What the page says when a new try's giver is none of the three that a server can be asked for. */
export const NO_SUCH_GIVER =
  "This trip's giver is not the stop before it, the shipper or the carrier before it. Nothing was signed and nothing was sent.";
/** A trip has at most this many tries, 0 to 15 (protocol/shipments.md, limits). */
export const TRIES = 16;

/** A plan's deadline is a number of seconds after the lock until the shipper locks. After that it is a time. */
export const isOffset = (seconds: number) => seconds < 1_000_000_000;
/** The plan with every deadline that is still an offset made a time, counted from lead. */
export const dated = (plan: Shipment, lead: number): Shipment => ({
  ...plan,
  trips: plan.trips.map((trip) => ({
    ...trip,
    terms: {
      ...trip.terms,
      pickupBy: isOffset(trip.terms.pickupBy) ? lead + trip.terms.pickupBy : trip.terms.pickupBy,
      deliverBy: isOffset(trip.terms.deliverBy) ? lead + trip.terms.deliverBy : trip.terms.deliverBy,
    },
  })),
});

const PARTIES = ["carrier", "giver", "receiver"] as const;
type Role = "sponsor" | (typeof PARTIES)[number];
/** What only this browser can know of a trip, and whose key is about to sign for which company. */
export type Own = {
  /** The waybill's nonce, when this browser holds the shipment's key. */
  nonce?: string;
  /** The logger's public key, when this browser holds the logger's seed. */
  logger?: string;
  /** The address of each key that is about to sign, under the company it signs as. */
  signs?: Partial<Record<Role, string>>;
};

/**
 * Whether a waybill read from the ledger is the trip on the screen. Call it before a pickup, a delivery, a proof, a
 * refund or a signed count. idOf is the contract's own hash of the terms. sponsor is the shipper on the screen.
 */
export function agreed(
  trip: Trip,
  sponsor: string,
  w: Waybill,
  idOf: (terms: WaybillTerms) => string,
  own: Own = {},
): string | null {
  const { terms } = w;
  if (idOf(terms) !== w.id || (trip.waybillId !== null && trip.waybillId !== w.id)) return "id";
  if (terms.sponsor !== sponsor) return "shipper";
  for (const role of PARTIES) if (terms[role] !== trip[role]?.address) return role;
  if (String(terms.pickup_fee) !== trip.terms.pickupFee) return "pickup fee";
  if (String(terms.delivery_fee) !== trip.terms.deliveryFee) return "delivery fee";
  if (String(terms.bonus) !== trip.terms.bonus) return "bonus";
  if (terms.prove_secs !== trip.terms.proveSecs) return "proof time";
  if (own.nonce !== undefined && own.nonce !== terms.nonce) return "nonce";
  if (own.logger !== undefined && own.logger !== terms.logger) return "logger";
  for (const role of ["sponsor", ...PARTIES] as const) {
    const signer = own.signs?.[role];
    if (signer !== undefined && signer !== terms[role]) return `${role}'s key`;
  }
  return null;
}

/**
 * Whether a server answer is still the plan the shipper saw when they pressed. Call it after every answer on the way to
 * a lock. Parties, stops, order, fees, bonus and time limits must be the same. A deadline that the shipper saw as an
 * offset may come back as a time, if all of them were counted from one moment in the last minute before now.
 */
export function planAgreed(saw: Shipment, answer: Shipment, now: number): string | null {
  if (answer.shipper.address !== saw.shipper.address) return "shipper";
  if (answer.orderFile !== saw.orderFile) return "order";
  if (answer.stops.length !== saw.stops.length) return "stops";
  for (const stop of saw.stops) {
    const theirs = answer.stops.find((s) => s.position === stop.position);
    const same =
      theirs?.name === stop.name &&
      theirs.place === stop.place &&
      theirs.company?.address === stop.company?.address;
    if (!same) return `stop ${stop.position}`;
  }
  const live = (shipment: Shipment) => shipment.trips.filter((trip) => trip.live);
  if (live(answer).length !== live(saw).length) return "trips";
  let lead: number | null = null;
  for (const trip of live(saw)) {
    const at = `trip ${trip.position}`;
    const theirs = live(answer).find((t) => t.position === trip.position && t.attempt === trip.attempt);
    if (!theirs) return at;
    for (const role of PARTIES)
      if (!trip[role] || theirs[role]?.address !== trip[role].address) return `${at} ${role}`;
    for (const part of ["pickupFee", "deliveryFee", "bonus", "proveSecs"] as const)
      if (theirs.terms[part] !== trip.terms[part]) return `${at} ${part}`;
    for (const due of ["pickupBy", "deliverBy"] as const) {
      const [mine, time] = [trip.terms[due], theirs.terms[due]];
      if (time === mine) continue;
      if (!isOffset(mine) || isOffset(time)) return `${at} ${due}`;
      lead ??= time - mine;
      if (time - mine !== lead || lead > now || lead < now - 60) return `${at} ${due}`;
    }
  }
  return null;
}
