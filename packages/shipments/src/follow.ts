import { tripNonce } from "@steed/sdk/shipment";
import type { Ledger } from "@steed/sdk/shipment-wire";
import { sql } from "drizzle-orm";
import { type Entry, isFinal, type LedgerReader, lockedTerms } from "./ledger.ts";
import { loadOne, note } from "./rows.ts";
import type { Context, ShipmentRow, TripRow } from "./types.ts";

/** How long a shipment is kept after its last waybill can close. The ledger keeps a waybill about as long. */
export const KEEP = 30 * 86_400;

/** A trip whose waybill can still change, or has not been seen yet. */
export const isWatched = (t: TripRow): t is TripRow & { waybillId: string } =>
  t.waybillId !== null && !isFinal(t.state);

/** Is this waybill the one this shipper would open for this try of this trip, between these companies? */
const belongs = (row: ShipmentRow, t: TripRow, e: Entry) =>
  e.id === t.waybillId &&
  e.terms.sponsor === row.shipper &&
  e.terms.carrier === t.carrier &&
  e.terms.giver === t.giver &&
  e.terms.receiver === t.receiver &&
  e.terms.nonce === tripNonce(row.key ?? "", row.shipmentId ?? "", t.position, t.attempt);
export const isNews = (
  t: Pick<TripRow, "seenLedger" | "state" | "pickedAt" | "deliveredAt" | "closedAt">,
  e: Entry,
) =>
  // Stellar's address has several machines behind it, and a slow one must not turn a trip back.
  e.ledger > (t.seenLedger ?? 0) &&
  (e.state !== t.state ||
    e.pickedAt !== t.pickedAt ||
    e.deliveredAt !== t.deliveredAt ||
    e.closedAt !== t.closedAt);

/** Brings stored trips up to date with the ledger. This is the only code that writes a trip's state. */
export function follower(ctx: Context, read: LedgerReader) {
  const { db, scope, vault } = ctx;

  const save = (id: string, entries: Map<string, Entry>, at: number | null) =>
    db.write(async (q) => {
      await q(
        sql`UPDATE steed_ship_shipment SET revision = revision WHERE scope = ${scope} AND id = ${id}`,
      );
      const row = await loadOne(ctx, q, id, sql`TRUE`, true);
      if (!row) return;
      for (const t of row.trips.filter(isWatched)) {
        const e = entries.get(t.waybillId);
        if (!e || !isNews(t, e)) continue;
        if (!t.state && !belongs(row, t, e)) {
          await q(
            sql`UPDATE steed_ship_trip SET waybill_id = NULL WHERE scope = ${scope} AND id = ${t.id}`,
          );
          await note(ctx, q, row, row.shipper, "waybill.refused", t.position);
          continue;
        }
        t.state = e.state;
        t.box = { ...t.box, locked: lockedTerms(e.terms), logger: e.terms.logger };
        const { pickupBy, deliverBy } = lockedTerms(e.terms);
        await q(sql`UPDATE steed_ship_trip SET state = ${e.state}, picked_at = ${e.pickedAt},
            delivered_at = ${e.deliveredAt}, closed_at = ${e.closedAt}, root = ${e.root},
            pickup_by = ${pickupBy}, deliver_by = ${deliverBy}, terms_box = ${vault.seal("ship-trip", t.id, t.box)},
            seen_ledger = ${e.ledger}, seen_at = ${at ?? ctx.now()}
          WHERE scope = ${scope} AND id = ${t.id}`);
      }
      const ends = row.trips.flatMap(({ state, box: { locked } }) =>
        state && locked ? [locked.deliverBy + locked.proveSecs + KEEP] : [],
      );
      await q(sql`UPDATE steed_ship_shipment SET updated_at = ${ctx.now()},
          expires_at = ${ends.length ? Math.max(...ends) : row.expiresAt}
        WHERE scope = ${scope} AND id = ${id}`);
    });

  /** changed says that rows are out of date and must be read again. */
  return async function follow(rows: ShipmentRow[], fresh = false) {
    const watched = rows.flatMap((row) => row.trips.filter(isWatched));
    // Never inside a transaction: this can take seconds.
    const { entries, ...answer } = await read(
      watched.map((t) => t.waybillId),
      fresh,
    );
    let changed = false;
    for (const row of rows) {
      const news = row.trips.filter(isWatched).some((t) => {
        const e = entries.get(t.waybillId);
        return e && isNews(t, e);
      });
      if (!news) continue;
      await save(row.id, entries, answer.at);
      changed = true;
    }
    // A waybill that was there and is not found now keeps its last state.
    const lost = watched.some((t) => t.state && !entries.has(t.waybillId));
    const ledger: Ledger = { ...answer, stale: answer.stale || lost };
    return { ledger, changed };
  };
}
export type Follow = ReturnType<typeof follower>;
