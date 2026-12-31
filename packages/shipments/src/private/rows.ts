import { ServiceError } from "@steed/db";
import type { Query } from "@steed/db/connection";
import type {
  FullFacts,
  MySeat,
  OrderFacts,
  Outcome,
  ReportFacts,
  TripFacts,
} from "@steed/sdk/private-wire";
import type { Ledger, Terms } from "@steed/sdk/shipment-wire";
import { type SQL, sql } from "drizzle-orm";
import { list } from "../rows.ts";
import type { Context, LedgerState } from "../types.ts";

/** One invitation of one place. The three boxes are null where the question did not ask for them. */
export type SeatRow = {
  slot: string;
  round: number;
  digest: string;
  pageRevision: number;
  expiresAt: number;
  company: string | null;
  signs: string | null;
  acceptedAt: number | null;
  removedAt: number | null;
  page: string | null;
  reply: string | null;
  kept: string | null;
};
export type OrderRow = {
  ref: string;
  shipper: string;
  fullRevision: number;
  revision: number;
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
  seats: SeatRow[];
  trips: TripFacts[];
};
type Raw = Record<string, string | number | null>;
const text = (value: unknown) => (value === null || value === undefined ? null : String(value));
const number = (value: unknown) => (value === null || value === undefined ? null : Number(value));

/** Which boxes come along. The rule is part of the query, so a box that nobody may have is not even read. */
export const boxes = {
  none: sql`NULL AS page_box, NULL AS reply_box, NULL AS kept_box`,
  /** For a list: the key that the company locked itself, and nothing that is long. */
  kept: (me: string) =>
    sql`NULL AS page_box, NULL AS reply_box,
      CASE WHEN c.company = ${me} AND c.removed_at IS NULL THEN c.kept_box END AS kept_box`,
  /** A company's own places. The shipper also gets every answer to its invitations from since on. */
  for: (me: string, since: number) =>
    sql`CASE WHEN c.company = ${me} AND c.removed_at IS NULL THEN c.page_box END AS page_box,
      CASE WHEN (c.company = ${me} AND c.removed_at IS NULL) OR (o.shipper = ${me} AND c.accepted_at >= ${since})
        THEN c.reply_box END AS reply_box,
      CASE WHEN c.company = ${me} AND c.removed_at IS NULL THEN c.kept_box END AS kept_box`,
};

const tripOf = (r: Raw): TripFacts => ({
  position: Number(r.position),
  attempt: Number(r.attempt),
  waybillId: String(r.waybill_id),
  carrier: String(r.carrier),
  giver: String(r.giver),
  receiver: String(r.receiver),
  registeredAt: Number(r.registered_at),
  state: text(r.state) as LedgerState | null,
  terms: r.terms === null ? null : (JSON.parse(String(r.terms)) as Terms),
  logger: text(r.logger),
  pickedAt: number(r.picked_at),
  deliveredAt: number(r.delivered_at),
  closedAt: number(r.closed_at),
  root: text(r.root),
  seenLedger: number(r.seen_ledger),
  seenAt: number(r.seen_at),
});

/** The one way to read orders, newest first. Who may see them is decided by the views below and never by the caller. */
export async function load(
  { scope, now }: Context,
  q: Query,
  refs: readonly string[],
  { with: wanted = boxes.none, ended = false }: { with?: SQL; ended?: boolean } = {},
): Promise<OrderRow[]> {
  if (!refs.length) return [];
  const found =
    await q<Raw>(sql`SELECT ref, shipper, full_revision, revision, created_at, updated_at, expires_at
    FROM steed_private_order WHERE scope = ${scope} AND ref IN (${list(refs)})
      ${ended ? sql`` : sql`AND expires_at > ${now()}`} ORDER BY created_at DESC, ref DESC`);
  if (!found.length) return [];
  const mine = list(found.map((r) => String(r.ref)));
  const seats =
    await q<Raw>(sql`SELECT c.ref, c.slot, c.round, c.token_digest, c.page_revision, c.expires_at,
      c.company, c.signs, c.accepted_at, c.removed_at, ${wanted}
    FROM steed_private_seat c JOIN steed_private_order o ON o.scope = c.scope AND o.ref = c.ref
    WHERE c.scope = ${scope} AND c.ref IN (${mine}) ORDER BY c.slot, c.round`);
  const trips = await q<Raw>(sql`SELECT * FROM steed_private_trip
    WHERE scope = ${scope} AND ref IN (${mine}) ORDER BY position, attempt`);
  return found.map((r) => ({
    ref: String(r.ref),
    shipper: String(r.shipper),
    fullRevision: Number(r.full_revision),
    revision: Number(r.revision),
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
    expiresAt: Number(r.expires_at),
    seats: seats
      .filter((s) => s.ref === r.ref)
      .map((s) => ({
        slot: String(s.slot),
        round: Number(s.round),
        digest: String(s.token_digest),
        pageRevision: Number(s.page_revision),
        expiresAt: Number(s.expires_at),
        company: text(s.company),
        signs: text(s.signs),
        acceptedAt: number(s.accepted_at),
        removedAt: number(s.removed_at),
        page: text(s.page_box),
        reply: text(s.reply_box),
        kept: text(s.kept_box),
      })),
    trips: trips.filter((t) => t.ref === r.ref).map(tripOf),
  }));
}

type Taken = SeatRow & { company: string };
/** Accepted and not removed. A carrier that was replaced after a refund stays one, and reads its own tries. */
export const takenIn = (row: OrderRow): Taken[] =>
  row.seats.flatMap((s) =>
    s.company !== null && s.removedAt === null ? [{ ...s, company: s.company }] : [],
  );
/** The address on the waybills. */
export const addressOf = (seat: { company: string; signs: string | null }) => seat.signs ?? seat.company;
/** Who has a place now: its highest round that was accepted and not removed. */
export const holderOf = (row: OrderRow, slot: string): Taken | undefined =>
  takenIn(row).findLast((s) => s.slot === slot);
/**
 * Whether a place is an end of the route that is settled. The addresses of the first and the last stop are part of the
 * shipment's id, so from the first registered waybill on they stay, also while no waybill names them. A stop after the
 * last one would be a new end, and counts as one.
 */
export function isFixedEnd(row: OrderRow, slot: string): boolean {
  const stop = (s: string) => (s.startsWith("stop:") ? Number(s.slice("stop:".length)) : null);
  const n = stop(slot);
  if (n === null || !row.trips.length) return false;
  return n === 0 || takenIn(row).every((s) => (stop(s.slot) ?? 0) <= n);
}
export const partiesOf = (t: Pick<TripFacts, "carrier" | "giver" | "receiver">) => [
  t.carrier,
  t.giver,
  t.receiver,
];
/** The newest registered try of each trip. */
export const newest = (row: OrderRow) =>
  row.trips.filter((t) => !row.trips.some((o) => o.position === t.position && o.attempt > t.attempt));

/** The places and addresses of one company in an order, or nothing at all for a company that is not in it. */
export function placesOf(row: OrderRow, me: string) {
  const mine = takenIn(row).filter((s) => s.company === me);
  const shipper = row.shipper === me;
  if (!shipper && !mine.length) throw new ServiceError("NOT_FOUND");
  return { mine, shipper, addresses: new Set([...(shipper ? [me] : []), ...mine.map(addressOf)]) };
}
export const mySeat = (s: Taken): MySeat => ({
  slot: s.slot,
  round: s.round,
  signs: s.signs,
  page: s.page,
  pageRevision: s.pageRevision,
  reply: s.reply,
  kept: s.kept,
  acceptedAt: Number(s.acceptedAt),
});

/** An order as one of its companies may see it. Named field by field, so nothing is added by accident. */
export function orderView(
  row: OrderRow,
  me: string,
  ledger: Ledger,
  reports?: ReportFacts[],
): OrderFacts {
  const { mine, shipper, addresses } = placesOf(row, me);
  // The shipper sees every try. Anyone else sees the ones that its own address stands on.
  const trips = row.trips.filter((t) => shipper || partiesOf(t).some((a) => addresses.has(a)));
  return {
    me,
    ref: row.ref,
    role: shipper ? "shipper" : "member",
    shipper: row.shipper,
    revision: row.revision,
    trips,
    ledger,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    expiresAt: row.expiresAt,
    mine: mine.map(mySeat),
    ...(reports && { reports: reports.filter((r) => trips.some((t) => t.waybillId === r.waybillId)) }),
    ...(reports &&
      shipper && {
        seats: row.seats.map((s) => ({
          slot: s.slot,
          round: s.round,
          expiresAt: s.expiresAt,
          pageRevision: s.pageRevision,
          company: s.company,
          signs: s.signs,
          reply: s.reply,
          acceptedAt: s.acceptedAt,
          removedAt: s.removedAt,
        })),
        fullRevision: row.fullRevision,
      }),
  };
}
/** What a full link shows the server's part of. It names no company behind an address that was made for the order. */
export const fullView = (
  row: OrderRow,
  box: string,
  ledger: Ledger,
  reports: ReportFacts[],
): FullFacts => ({
  ref: row.ref,
  box,
  revision: row.fullRevision,
  trips: row.trips,
  reports,
  ledger,
  updatedAt: row.updatedAt,
});

/** signer is the address on the waybill. Which company stands behind it is in the table and in no answer. */
export async function reportsOf({ scope }: Context, q: Query, ref: string): Promise<ReportFacts[]> {
  const raw = await q<Raw>(sql`SELECT id, position, attempt, waybill_id, signer, box, created_at
    FROM steed_private_report WHERE scope = ${scope} AND ref = ${ref} ORDER BY created_at, id`);
  return raw.map((r) => ({
    id: String(r.id),
    position: Number(r.position),
    attempt: Number(r.attempt),
    waybillId: String(r.waybill_id),
    signer: String(r.signer),
    box: String(r.box),
    createdAt: Number(r.created_at),
  }));
}

/**
 * All that a result link says besides its box. trips is how many the shipper said that the order has. Whatever is not
 * known to have gone well is not called proven.
 */
export function outcomeOf(
  trips: number,
  tries: readonly Pick<TripFacts, "position" | "attempt" | "state" | "pickedAt" | "deliveredAt">[],
): Outcome {
  const count = Math.max(trips, ...tries.map((t) => t.position));
  const last = Array.from({ length: count }, (_, n) =>
    tries
      .filter((t) => t.position === n + 1)
      .reduce<(typeof tries)[number] | undefined>(
        (a, b) => (a && a.attempt > b.attempt ? a : b),
        undefined,
      ),
  );
  const ended = last.every((t) => t && ["cold", "warm", "refunded"].includes(t.state ?? ""));
  if (!ended) return "open";
  if (last.at(-1)?.deliveredAt == null) return "not-arrived";
  const cold = last.every((t) => t?.state === "cold");
  return cold && !tries.some((t) => t.pickedAt !== null && t.state !== "cold") ? "proven" : "not-proven";
}
