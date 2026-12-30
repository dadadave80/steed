import type { Query } from "@steed/db/connection";
import type {
  Company,
  InvitePreview,
  Ledger,
  SharedShipment,
  Shipment,
  Trip,
} from "@steed/sdk/shipment-wire";
import { type SQL, sql } from "drizzle-orm";
import { SIZES } from "./limits.ts";
import { reportsOf } from "./report.ts";
import type {
  Context,
  InviteRow,
  LedgerState,
  Order,
  OrderBox,
  ShipmentRow,
  TripBox,
  TripRow,
} from "./types.ts";

type Raw = Record<string, string | number | null>;
const text = (value: unknown) => (value === null || value === undefined ? null : String(value));
const number = (value: unknown) => (value === null || value === undefined ? null : Number(value));
export const list = (values: readonly string[]) =>
  sql.join(
    values.map((value) => sql`${value}`),
    sql`, `,
  );

/** Who may see a shipment. The rule is part of the query that reads it, so no code path can skip it. */
export const seen = {
  /** The shipper sees every trip. Anyone else sees only the trips it is on. */
  by: (me: string) => sql`(s.shipper = ${me} OR ${me} IN (t.carrier, t.giver, t.receiver))`,
  byShipper: (me: string) => sql`s.shipper = ${me}`,
  /** The reader must still check the read token against readDigest. */
  byLink: (shipmentId: string) => sql`s.shipment_id = ${shipmentId}`,
};

function tripOf(ctx: Context, r: Raw): TripRow {
  const id = String(r.trip);
  return {
    id,
    position: Number(r.position),
    attempt: Number(r.attempt),
    live: Number(r.live) === 1,
    carrier: text(r.carrier),
    giver: text(r.giver),
    receiver: text(r.receiver),
    box: ctx.vault.open<TripBox>("ship-trip", id, String(r.terms_box)),
    waybillId: text(r.waybill_id),
    state: text(r.state) as LedgerState | null,
    pickedAt: number(r.picked_at),
    deliveredAt: number(r.delivered_at),
    closedAt: number(r.closed_at),
    root: text(r.root),
    seenLedger: number(r.seen_ledger),
    seenAt: number(r.seen_at),
  };
}

/** The one way to read a shipment. rule is one of seen, narrowed to ids. Newest shipment first.
 * Only the clean-up asks for expired ones. */
export async function load(ctx: Context, q: Query, rule: SQL, expired = false): Promise<ShipmentRow[]> {
  const raw =
    await q<Raw>(sql`SELECT s.id, s.shipper, s.shipment_id, s.read_digest, s.key_box, s.order_box,
      s.revision, s.sequence, s.created_at, s.updated_at, s.expires_at,
      t.id AS trip, t.position, t.attempt, t.live, t.carrier, t.giver, t.receiver, t.terms_box, t.waybill_id,
      t.state, t.picked_at, t.delivered_at, t.closed_at, t.root, t.seen_ledger, t.seen_at
    FROM steed_ship_shipment s
    LEFT JOIN steed_ship_trip t ON t.scope = s.scope AND t.shipment_id = s.id
    WHERE s.scope = ${ctx.scope} ${expired ? sql`` : sql`AND s.expires_at > ${ctx.now()}`} AND ${rule}
    ORDER BY s.created_at DESC, s.id DESC, t.position, t.attempt`);
  const rows = new Map<string, ShipmentRow>();
  for (const r of raw) {
    const id = String(r.id);
    const row = rows.get(id) ?? {
      id,
      shipper: String(r.shipper),
      shipmentId: text(r.shipment_id),
      readDigest: text(r.read_digest),
      key: r.key_box === null ? null : ctx.vault.open<string>("ship-key", id, String(r.key_box)),
      order: ctx.vault.open<OrderBox>("ship-order", id, String(r.order_box)),
      revision: Number(r.revision),
      sequence: Number(r.sequence),
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
      expiresAt: Number(r.expires_at),
      trips: [],
    };
    if (r.trip !== null) row.trips.push(tripOf(ctx, r));
    rows.set(id, row);
  }
  return [...rows.values()];
}
export const loadOne = async (ctx: Context, q: Query, id: string, rule: SQL, expired = false) =>
  (await load(ctx, q, sql`s.id = ${id} AND ${rule}`, expired))[0];

export async function invitesOf(ctx: Context, q: Query, ids: string[]): Promise<InviteRow[]> {
  if (!ids.length) return [];
  const raw = await q<Raw>(sql`SELECT shipment_id, slot, label_box, expires_at, accepted_by
    FROM steed_ship_invite WHERE scope = ${ctx.scope} AND shipment_id IN (${list(ids)}) ORDER BY slot`);
  return raw.map((r) => ({
    shipmentId: String(r.shipment_id),
    slot: String(r.slot),
    label: ctx.vault.open<string>("ship-invite", `${r.shipment_id}|${r.slot}`, String(r.label_box)),
    expiresAt: Number(r.expires_at),
    acceptedBy: text(r.accepted_by),
  }));
}
/** The company that accepted a place, if any. */
export const holder = (invites: readonly InviteRow[], slot: string) =>
  invites.find((i) => i.slot === slot)?.acceptedBy ?? null;

/** What companies say about themselves. The address always stands beside the name. */
export async function companies(ctx: Context, q: Query, addresses: Iterable<string | null>) {
  const wanted = [...new Set(addresses)].filter((a) => a !== null);
  const names = new Map<string, string>();
  if (wanted.length)
    for (const r of await q<Raw>(sql`SELECT address, profile_box FROM steed_ship_company
        WHERE scope = ${ctx.scope} AND address IN (${list(wanted)})`)) {
      const address = String(r.address);
      const { name } = ctx.vault.open<{ name: string }>("ship-company", address, String(r.profile_box));
      names.set(address, name);
    }
  const known = (address: string): Company => ({ address, name: names.get(address) ?? null });
  return Object.assign(known, {
    maybe: (address: string | null) => (address === null ? null : known(address)),
  });
}
type Known = Awaited<ReturnType<typeof companies>>;

export const insertTrip = (ctx: Context, q: Query, shipment: string, t: TripRow) =>
  q(sql`INSERT INTO steed_ship_trip(scope, id, shipment_id, position, attempt, live, carrier, giver, receiver,
      pickup_by, deliver_by, terms_box)
    VALUES (${ctx.scope}, ${t.id}, ${shipment}, ${t.position}, ${t.attempt}, 1, ${t.carrier}, ${t.giver},
      ${t.receiver}, ${t.box.plan.pickupBy}, ${t.box.plan.deliverBy},
      ${ctx.vault.seal("ship-trip", t.id, t.box)})`);

/** One line of the activity log. A full log stops growing, and the change itself still works. */
export async function note(
  ctx: Context,
  q: Query,
  shipment: Pick<ShipmentRow, "id" | "sequence">,
  actor: string,
  kind: string,
  position: number | null = null,
) {
  if (shipment.sequence >= SIZES.log) return;
  shipment.sequence++;
  await q(sql`INSERT INTO steed_ship_log(scope, shipment_id, sequence, at, actor, kind, position)
    VALUES (${ctx.scope}, ${shipment.id}, ${shipment.sequence}, ${ctx.now()}, ${actor}, ${kind}, ${position})`);
  await q(sql`UPDATE steed_ship_shipment SET sequence = ${shipment.sequence}
    WHERE scope = ${ctx.scope} AND id = ${shipment.id}`);
}
async function logOf(ctx: Context, q: Query, row: ShipmentRow): Promise<NonNullable<Shipment["log"]>> {
  const raw = await q<Raw>(sql`SELECT at, actor, kind, position FROM steed_ship_log
    WHERE scope = ${ctx.scope} AND shipment_id = ${row.id} ORDER BY sequence`);
  const lines = raw.map((r) => ({
    at: Number(r.at),
    actor: String(r.actor),
    kind: String(r.kind),
    position: number(r.position),
  }));
  // These three come from the ledger's own times on every read, so they cannot disagree with it.
  for (const t of row.trips) {
    const line = (at: number | null, actor: string | null, kind: string) => {
      if (at && actor) lines.push({ at, actor, kind, position: t.position });
    };
    line(t.pickedAt, t.carrier, "trip.picked");
    line(t.deliveredAt, t.receiver, "trip.delivered");
    // Anyone may close a trip. The company named here is the one the last money went to.
    line(t.closedAt, t.state === "cold" ? t.carrier : row.shipper, "trip.closed");
  }
  return lines.sort((a, b) => a.at - b.at).map((line, n) => ({ sequence: n + 1, ...line }));
}

function tripView(t: TripRow, known: Known): Trip {
  const { plan, locked, logger, mode } = t.box;
  const changed =
    locked && (Object.keys(locked) as (keyof typeof locked)[]).some((k) => locked[k] !== plan[k]);
  return {
    position: t.position,
    attempt: t.attempt,
    live: t.live,
    mode,
    carrier: known.maybe(t.carrier),
    giver: known.maybe(t.giver),
    receiver: known.maybe(t.receiver),
    terms: locked ?? plan,
    ...(changed ? { planned: plan } : {}),
    logger: logger ?? null,
    waybillId: t.waybillId,
    status: t.state ?? (t.waybillId ? "waiting" : "planned"),
    pickedAt: t.pickedAt,
    deliveredAt: t.deliveredAt,
    closedAt: t.closedAt,
    root: t.root,
    hashes: {},
    seenLedger: t.seenLedger,
    seenAt: t.seenAt,
  };
}
const order = (row: ShipmentRow) => {
  const { number, goods } = JSON.parse(row.order.file) as Order;
  return { number, goods };
};
const parties = (row: ShipmentRow) => row.trips.flatMap((t) => [t.carrier, t.giver, t.receiver]);

/** One shipment as me may see it. row must come from load with me's own rule. */
export async function shipmentView(
  ctx: Context,
  q: Query,
  row: ShipmentRow,
  me: string,
  ledger: Ledger,
): Promise<Shipment> {
  const shipper = row.shipper === me;
  const invites = await invitesOf(ctx, q, [row.id]);
  const on = new Set(parties(row));
  const near = new Set(row.trips.flatMap((t) => [t.position - 1, t.position]));
  const known = await companies(ctx, q, [row.shipper, ...on, ...invites.map((i) => i.acceptedBy)]);
  const reports = await reportsOf(ctx, q, row);
  return {
    id: row.id,
    shipmentId: row.shipmentId,
    me,
    role: shipper ? "shipper" : "member",
    revision: row.revision,
    ...order(row),
    shipper: known(row.shipper),
    tripCount: row.order.stops.length - 1,
    stops: row.order.stops.flatMap((stop, position) => {
      if (!shipper && !near.has(position)) return [];
      const company = holder(invites, `stop:${position}`);
      // A company that left a trip's stops, or joined them later, is not this member's business.
      return [{ position, ...stop, company: shipper || on.has(company) ? known.maybe(company) : null }];
    }),
    trips: row.trips.map((t) => tripView(t, known)),
    reports: reports.map((r) => ({ ...r, signer: known(r.signer) })),
    ledger,
    ...(shipper
      ? {
          orderFile: row.order.file,
          ...(row.key ? { key: row.key } : {}),
          invites: invites.map((i) => ({
            slot: i.slot,
            label: i.label,
            expiresAt: i.expiresAt,
            acceptedBy: known.maybe(i.acceptedBy),
          })),
          log: await logOf(ctx, q, row),
        }
      : {}),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    expiresAt: row.expiresAt,
  };
}

export async function summaries(ctx: Context, q: Query, rows: ShipmentRow[], me: string) {
  const known = await companies(
    ctx,
    q,
    rows.flatMap((row) => [row.shipper, ...parties(row)]),
  );
  return rows.map((row) => ({
    id: row.id,
    number: order(row).number,
    role: row.shipper === me ? ("shipper" as const) : ("member" as const),
    shipper: known(row.shipper),
    tripCount: row.order.stops.length - 1,
    trips: row.trips.map((t) => tripView(t, known)),
    updatedAt: row.updatedAt,
  }));
}

/** What a shared link shows. Named field by field, so nothing private is added by accident. */
export async function sharedView(
  ctx: Context,
  q: Query,
  row: ShipmentRow,
  ledger: Ledger,
): Promise<SharedShipment> {
  const all = await shipmentView(ctx, q, row, row.shipper, ledger);
  const { shipmentId, number, goods, shipper, stops, trips, reports } = all;
  return {
    shipmentId,
    number,
    goods,
    shipper,
    stops,
    trips,
    reports,
    ledger,
    orderFile: row.order.file,
  };
}

export async function previewView(
  ctx: Context,
  q: Query,
  row: ShipmentRow,
  invite: InviteRow,
): Promise<InvitePreview> {
  const [kind, place] = invite.slot.split(":");
  const position = Number(place);
  const trip = row.trips.find((t) => t.live && t.position === position);
  const carrier = kind === "carrier";
  const known = await companies(ctx, q, [row.shipper]);
  return {
    shipper: known(row.shipper),
    label: invite.label,
    role: carrier ? "carrier" : "stop",
    position,
    tripCount: row.order.stops.length - 1,
    from: row.order.stops[position - 1] ?? null,
    to: row.order.stops[carrier ? position : position + 1] ?? null,
    terms: carrier && trip ? trip.box.plan : null,
    shipperSigns: carrier && trip?.receiver ? trip.receiver === row.shipper : null,
    expiresAt: invite.expiresAt,
  };
}
