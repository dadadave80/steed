import { ServiceError } from "@steed/db";
import type { Query } from "@steed/db/connection";
import { digest } from "@steed/db/private";
import { parseReport } from "@steed/sdk/shipment";
import type { Report } from "@steed/sdk/shipment-wire";
import { reportSigner } from "@steed/sdk/statement";
import { sql } from "drizzle-orm";
import { SIZES } from "./limits.ts";
import type { Context, ShipmentRow } from "./types.ts";

type Signed = Pick<Report, "text" | "signature" | "note">;
type Filed = Omit<Report, "signer"> & { signer: string };
const CLOCK_SECS = 600;

/**
 * What can be checked without the shipment: the text rebuilds to the same bytes, and the sender signed it. For a company
 * with a passkey that is a passkey's own signature. Whether that passkey owns the company, a reader asks the ledger.
 */
export async function signedReport(report: Signed, me: string) {
  const fields = parseReport(report.text);
  if (!fields || !(await reportSigner(report.text, report.signature)))
    throw new ServiceError("INVALID_PROOF");
  if (fields.stop !== me) throw new ServiceError("NOT_AUTHORIZED");
  if (fields.note !== (report.note ? digest(report.note) : "0".repeat(64)))
    throw new ServiceError("INVALID_PROOF");
  return fields;
}

/** Keeps a signed report. It is the stop's word beside the trip, and it changes nothing about the trip. */
export async function fileReport(
  ctx: Context,
  q: Query,
  row: ShipmentRow,
  me: string,
  report: Signed,
): Promise<{ filed: Filed; position: number; again: boolean }> {
  const fields = await signedReport(report, me);
  // row holds only the trips this company is on. state says the ledger has the waybill.
  const trip = row.trips.find((t) => t.waybillId === fields.waybill && t.state);
  if (!trip) throw new ServiceError("SOURCE_MISMATCH");
  if (trip[fields.role] !== me) throw new ServiceError("INVALID_PROOF");
  const id = digest(report.text);
  const all = await reportsOf(ctx, q, row);
  const first = all.find((r) => r.id === id);
  if (first) return { filed: first, position: trip.position, again: true };
  if (Math.abs(fields.time - ctx.now()) > CLOCK_SECS) throw new ServiceError("INVALID_PROOF");
  const [held] = await q<{ n: number }>(sql`SELECT COUNT(*) AS n FROM steed_ship_report
    WHERE scope = ${ctx.scope} AND shipment_id = ${row.id}`);
  const mine = all.filter((r) => r.waybillId === fields.waybill && r.signer === me).length;
  if (Number(held?.n) >= SIZES.reports || mine >= SIZES.reportsByOneStop)
    throw new ServiceError("LIMIT_EXCEEDED");
  const { text, signature, note } = report;
  const createdAt = ctx.now();
  await q(sql`INSERT INTO steed_ship_report(scope, id, shipment_id, waybill_id, signer, report_box, created_at)
    VALUES (${ctx.scope}, ${id}, ${row.id}, ${fields.waybill}, ${me},
      ${ctx.vault.seal("ship-report", id, { text, signature, note })}, ${createdAt})`);
  const filed = { id, waybillId: fields.waybill, signer: me, text, signature, note, createdAt };
  return { filed, position: trip.position, again: false };
}

/** The reports on the trips in row. A member's row holds only its own trips. */
export async function reportsOf(ctx: Context, q: Query, row: ShipmentRow): Promise<Filed[]> {
  const waybills = new Set(row.trips.map((t) => t.waybillId));
  const raw = await q<{
    id: string;
    waybill_id: string;
    signer: string;
    report_box: string;
    created_at: number;
  }>(sql`SELECT id, waybill_id, signer, report_box, created_at FROM steed_ship_report
    WHERE scope = ${ctx.scope} AND shipment_id = ${row.id} ORDER BY created_at, id`);
  return raw
    .filter((r) => waybills.has(r.waybill_id))
    .map((r) => ({
      id: r.id,
      waybillId: r.waybill_id,
      signer: r.signer,
      ...ctx.vault.open<Signed>("ship-report", r.id, r.report_box),
      createdAt: Number(r.created_at),
    }));
}
