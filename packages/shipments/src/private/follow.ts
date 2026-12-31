import type { TripFacts } from "@steed/sdk/private-wire";
import type { Ledger } from "@steed/sdk/shipment-wire";
import { sql } from "drizzle-orm";
import { isNews, KEEP } from "../follow.ts";
import { type Entry, isFinal, type LedgerReader, lockedTerms } from "../ledger.ts";
import type { Context } from "../types.ts";
import { load, type OrderRow } from "./rows.ts";

/** A try whose waybill can still change, or has not been seen yet. */
export const isWatched = (t: TripFacts) => !isFinal(t.state);

/** Is this the waybill that was registered? Its nonce says more, but only a browser has the key to check that. */
const belongs = (shipper: string, t: TripFacts, e: Entry) =>
  e.id === t.waybillId &&
  e.terms.sponsor === shipper &&
  e.terms.carrier === t.carrier &&
  e.terms.giver === t.giver &&
  e.terms.receiver === t.receiver;

/** Brings registered tries up to date with the ledger. This is the only code that writes a try's state. */
export function follower(ctx: Context, read: LedgerReader) {
  const { db, scope, now } = ctx;

  const save = (ref: string, entries: Map<string, Entry>, at: number | null) =>
    db.write(async (q) => {
      await q(
        sql`UPDATE steed_private_order SET revision = revision WHERE scope = ${scope} AND ref = ${ref}`,
      );
      const [row] = await load(ctx, q, [ref], { ended: true });
      if (!row) return;
      const ends: number[] = [];
      let changed = false;
      for (const t of row.trips) {
        const e = entries.get(t.waybillId);
        const here = sql`scope = ${scope} AND ref = ${ref} AND position = ${t.position} AND attempt = ${t.attempt}`;
        let terms = t.terms;
        if (e && isWatched(t) && isNews(t, e)) {
          changed = true;
          if (!t.state && !belongs(row.shipper, t, e)) {
            await q(sql`DELETE FROM steed_private_trip WHERE ${here}`);
            continue;
          }
          terms = lockedTerms(e.terms);
          await q(sql`UPDATE steed_private_trip SET state = ${e.state}, terms = ${JSON.stringify(terms)},
              logger = ${e.terms.logger}, picked_at = ${e.pickedAt}, delivered_at = ${e.deliveredAt},
              closed_at = ${e.closedAt}, root = ${e.root}, seen_ledger = ${e.ledger}, seen_at = ${at ?? now()}
            WHERE ${here}`);
        }
        if (terms) ends.push(terms.deliverBy + terms.proveSecs + KEEP);
      }
      // Another request may have stored the same news a moment ago.
      if (!changed) return;
      await q(sql`UPDATE steed_private_order SET updated_at = ${now()}, revision = revision + 1,
          expires_at = ${ends.length ? Math.max(...ends) : row.expiresAt}
        WHERE scope = ${scope} AND ref = ${ref}`);
    });

  /** changed says that rows are out of date and must be read again. */
  return async function follow(rows: Pick<OrderRow, "ref" | "trips">[], fresh = false) {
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
      await save(row.ref, entries, answer.at);
      changed = true;
    }
    // A waybill that was there and is not found now keeps its last state.
    const lost = watched.some((t) => t.state && !entries.has(t.waybillId));
    const ledger: Ledger = { ...answer, stale: answer.stale || lost };
    return { ledger, changed };
  };
}
