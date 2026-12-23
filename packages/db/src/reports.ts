import { sql } from "drizzle-orm";
import type { Query } from "./connection.ts";
import { digest } from "./private.ts";
import { recoverySeconds } from "./retention.ts";
import type { Scope } from "./scope.ts";
import {
  type Attempt,
  type Effect,
  type Lease,
  type QuarantinedReport,
  type ReportExpiry,
  ServiceError,
} from "./types.ts";

const positive = (n: number) => Number.isSafeInteger(n) && n > 0;

/** A wall-clock challenge expiring says nothing about a still-usable ledger authorization. */
export function reportWindowElapsed(observation: ReportExpiry, deadline: number, now: number) {
  const { reference, validUntil, signatureExpirationLedger, observedLedger, observedAt } = observation;
  return (
    /^report:[a-f0-9]{64}$/.test(reference) &&
    [deadline, now, validUntil, observedAt, signatureExpirationLedger, observedLedger].every(positive) &&
    observedLedger <= 0xffff_ffff &&
    observedLedger > signatureExpirationLedger &&
    observedAt > validUntil &&
    observedAt >= deadline &&
    now >= observedAt
  );
}

const identity = (run: string, operation: string) => JSON.stringify([run, operation]);

/** Called only in complete(), under the epoch lock and current lease. Any other unresolved
 * effect will roll this update back with the rest of the run, before the lane can be reused. */
export async function quarantineExpiredReport(
  scope: Scope,
  q: Query,
  lease: Lease,
  observation: ReportExpiry,
  deadline?: number | null,
) {
  const { epoch, vault } = scope;
  const { operationId, runId } = lease;
  const now = scope.now();
  if (scope.network !== "testnet" || lease.attempt < 2 || !lease.revision)
    throw new ServiceError("NOT_AUTHORIZED");
  if (!deadline || !reportWindowElapsed(observation, deadline, now))
    throw new ServiceError("PENDING_CHAIN");
  const [row] = await q<{ attempt_box: string; reference: string }>(sql`SELECT e.attempt_box, e.reference
    FROM steed_effect e
    JOIN steed_operation o ON e.epoch = o.epoch AND e.operation_id = o.id AND e.run_id = o.run_id
    JOIN steed_run r ON r.epoch = o.epoch AND r.id = o.run_id
    JOIN steed_outbox b ON b.epoch = o.epoch AND b.operation_id = o.id AND b.attempts > 1
    WHERE e.epoch = ${epoch} AND e.run_id = ${runId} AND e.operation_id = ${operationId}
      AND e.name = 'report.v1' AND e.phase = 'broadcast' AND e.report_quarantine_box IS NULL
      AND e.attempt_box IS NOT NULL AND e.result_box IS NULL
      AND o.kind IN ('finish','repair') AND r.kind = 'payments' AND r.close_at = ${deadline}`);
  if (!row || row.reference !== observation.reference) throw new ServiceError("PENDING_CHAIN");
  const attempt = vault.open<Attempt>("attempt", JSON.stringify([runId, "report.v1"]), row.attempt_box);
  if (
    attempt.reference !== row.reference ||
    attempt.validUntil !== observation.validUntil ||
    !attempt.material
  )
    throw new ServiceError("PENDING_CHAIN");
  const record: QuarantinedReport = {
    operationId,
    quarantinedAt: now,
    reference: row.reference,
    validUntil: attempt.validUntil,
    signatureExpirationLedger: observation.signatureExpirationLedger,
    observedLedger: observation.observedLedger,
    observedAt: observation.observedAt,
  };
  const sealed = vault.seal("report-quarantine", identity(runId, operationId), record);
  await q(sql`UPDATE steed_effect SET report_quarantine_box = ${sealed}, updated_at = ${now}
    WHERE epoch = ${epoch} AND run_id = ${runId} AND operation_id = ${operationId}
      AND name = 'report.v1' AND phase = 'broadcast' AND report_quarantine_box IS NULL`);
}

/** A trusted reconciler can correlate this unknown outcome after the private run expires.
 * No caller gets the signed credential, and this read grants no right to charge. */
export function quarantinedReport(scope: Scope, runId: string) {
  const { epoch, vault } = scope;
  return scope.db.read(async (q) => {
    const [row] = await q<{ operation_id: string; report_quarantine_box: string }>(sql`
      SELECT operation_id, report_quarantine_box FROM steed_effect
        WHERE epoch = ${epoch} AND run_id = ${runId} AND name = 'report.v1'
          AND phase = 'broadcast' AND report_quarantine_box IS NOT NULL`);
    if (!row) return null;
    return vault.open<QuarantinedReport>(
      "report-quarantine",
      identity(runId, row.operation_id),
      row.report_quarantine_box,
    );
  });
}

export interface ReportResolution {
  runId: string;
  effect: Effect;
  reference: string;
  /** Trusted, synchronous verification against an already confirmed merchant receipt.
   * No signing, external I/O or returning the authorization from this callback. */
  verify(
    attempt: Attempt,
    record: QuarantinedReport,
  ): {
    status: "confirmed";
    hash: string;
    ledger: number;
  };
}

/** Retire only an expired broadcast quarantined by a completed job. Unresolved live
 * broadcasts still belong to their lease. Replays leave the existing tombstone alone. */
export function resolveQuarantinedReport(scope: Scope, resolution: ReportResolution) {
  const { epoch, vault } = scope;
  const { runId, effect, reference } = resolution;
  if (scope.network !== "testnet" || effect.name !== "report.v1")
    throw new ServiceError("NOT_AUTHORIZED");
  return scope.write(async (q) => {
    const [row] = await q<{
      operation_id: string;
      source: string;
      fingerprint: string;
      reference: string;
      attempt_box: string;
      report_quarantine_box: string;
      terminal: number;
      updated_at: number | string;
      purged_at: number | string | null;
    }>(sql`SELECT e.operation_id, e.source, e.fingerprint, e.reference, e.attempt_box,
      e.report_quarantine_box, r.terminal, r.updated_at, r.purged_at
      FROM steed_effect e
      JOIN steed_operation o ON o.epoch = e.epoch AND o.run_id = e.run_id AND o.id = e.operation_id
      JOIN steed_run r ON r.epoch = e.epoch AND r.id = e.run_id
      WHERE e.epoch = ${epoch} AND e.run_id = ${runId} AND e.name = 'report.v1'
        AND e.phase = 'broadcast' AND e.report_quarantine_box IS NOT NULL
        AND o.kind IN ('finish','repair') AND o.status = 'succeeded' AND r.kind = 'payments'`);
    if (!row) return false;
    if (
      row.reference !== reference ||
      row.source !== digest(effect.source) ||
      row.fingerprint !== digest(effect.fingerprint)
    )
      throw new ServiceError("NOT_AUTHORIZED");
    const id = JSON.stringify([runId, effect.name]);
    const saved = vault.open<Attempt>("attempt", id, row.attempt_box);
    const record = vault.open<QuarantinedReport>(
      "report-quarantine",
      identity(runId, row.operation_id),
      row.report_quarantine_box,
    );
    if (
      record.operationId !== row.operation_id ||
      record.reference !== reference ||
      saved.reference !== reference ||
      saved.validUntil !== record.validUntil ||
      !reportWindowElapsed(record, saved.validUntil, record.quarantinedAt)
    )
      throw new ServiceError("NOT_AUTHORIZED");
    const receipt = resolution.verify(saved, record);
    if (
      receipt.status !== "confirmed" ||
      !/^[0-9a-f]{64}$/.test(receipt.hash) ||
      !positive(receipt.ledger) ||
      receipt.ledger > record.signatureExpirationLedger
    )
      throw new ServiceError("NOT_AUTHORIZED");

    // Use the original terminal time, even if periodic cleanup has not run yet.
    const now = scope.now();
    const keep =
      row.purged_at === null && (row.terminal === 0 || Number(row.updated_at) > now - recoverySeconds);
    const result = keep ? vault.seal("effect", id, receipt) : null;
    await q(sql`UPDATE steed_effect SET phase = 'confirmed', attempt_box = NULL,
      report_quarantine_box = NULL, result_box = ${result}, updated_at = ${now}
      WHERE epoch = ${epoch} AND run_id = ${runId} AND operation_id = ${row.operation_id}
        AND name = 'report.v1' AND phase = 'broadcast' AND reference = ${reference}
        AND report_quarantine_box IS NOT NULL`);
    return true;
  });
}
