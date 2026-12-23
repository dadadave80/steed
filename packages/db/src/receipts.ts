import { sql } from "drizzle-orm";
import type { Query } from "./connection.ts";
import { advance, position, receiptCursor } from "./indexer.ts";
import { digest } from "./private.ts";
import type { Scope } from "./scope.ts";
import { isPublicId, ServiceError } from "./types.ts";

type Projection = {
  public_id: string;
  run_id: string;
  // This is the service operation revision, which can differ from the settlement revision.
  revision: number;
  created_at: number | string;
  bundle: string;
  bundle_digest: string;
};
type PageRow = (Projection | { public_id: string; run_id: null }) &
  (
    | { record_box: null }
    | { run_key: string; logged_revision: number; record_box: string; row_digest: string }
  );
export type ReceiptValidator = (bundle: unknown, publicId: string) => boolean;

const runKey = (epoch: string, r: Projection) => digest(JSON.stringify(["receipt.v1", epoch, r.run_id]));

function checksum(epoch: string, r: Projection) {
  return digest(
    JSON.stringify([runKey(epoch, r), r.revision, r.public_id, Number(r.created_at), r.bundle_digest]),
  );
}

function checked(epoch: string, r: Projection, validate?: ReceiptValidator) {
  if (
    typeof r.public_id !== "string" ||
    !isPublicId(r.public_id) ||
    typeof r.run_id !== "string" ||
    !r.run_id ||
    !Number.isSafeInteger(r.revision) ||
    r.revision < 1 ||
    !Number.isSafeInteger(Number(r.created_at)) ||
    typeof r.bundle !== "string" ||
    digest(r.bundle) !== r.bundle_digest
  )
    throw new ServiceError("ARTIFACT_MISMATCH");
  const parsed = JSON.parse(r.bundle);
  if (
    !parsed ||
    typeof parsed !== "object" ||
    Array.isArray(parsed) ||
    ("publicId" in parsed && parsed.publicId !== r.public_id) ||
    (validate && validate(parsed, r.public_id) !== true)
  )
    throw new ServiceError("ARTIFACT_MISMATCH");
  return checksum(epoch, r);
}

/** Public reads can detect a conflicting projection without opening the recovery box. */
export async function readReceipt<T>(q: Query, epoch: string, publicId: string, latest: boolean) {
  const target = latest
    ? sql`p.run_id = (SELECT run_id FROM steed_receipt WHERE epoch = ${epoch} AND public_id = ${publicId})`
    : sql`p.public_id = ${publicId}`;
  const [row] = await q<Projection & { row_digest: string | null; newer: boolean }>(sql`
    SELECT p.public_id, p.run_id, p.revision, p.created_at, p.bundle, p.bundle_digest, l.row_digest, EXISTS (
      SELECT 1 FROM steed_receipt_log newer WHERE newer.epoch=p.epoch AND newer.run_key=l.run_key
        AND newer.revision>p.revision
    ) AS newer FROM steed_receipt p
    LEFT JOIN steed_receipt_log l ON p.epoch = l.epoch AND p.public_id = l.public_id
    WHERE p.epoch = ${epoch} AND ${target} ORDER BY p.revision DESC LIMIT 1`);
  if (!row) throw new ServiceError("NOT_FOUND");
  if (
    digest(row.bundle) !== row.bundle_digest ||
    (row.row_digest !== null && checksum(epoch, row) !== row.row_digest)
  )
    throw new ServiceError("ARTIFACT_MISMATCH");
  // A known later settlement may still be waiting for the next rebuild page.
  if (latest && row.newer) throw new ServiceError("SERVICE_UNAVAILABLE");
  return JSON.parse(row.bundle) as T;
}

/** Append only the serving row. Never serialize a lease, run state, event, command or effect. */
async function append(scope: Scope, q: Query, row: Projection) {
  const { epoch, vault } = scope;
  const record: Projection = {
    public_id: row.public_id,
    run_id: row.run_id,
    revision: row.revision,
    created_at: Number(row.created_at),
    bundle: row.bundle,
    bundle_digest: row.bundle_digest,
  };
  const box = vault.seal("receipt-log.v1", record.public_id, record);
  const [added] = await q(sql`INSERT INTO steed_receipt_log
    (epoch, public_id, run_key, revision, row_digest, record_box)
    VALUES (${epoch}, ${record.public_id}, ${runKey(epoch, record)}, ${record.revision}, ${checksum(epoch, record)}, ${box})
    ON CONFLICT DO NOTHING RETURNING public_id`);
  return Boolean(added);
}

async function project(q: Query, epoch: string, r: Projection) {
  // A log alone cannot create a run, revive private data or reassign a projection.
  const [added] = await q(sql`INSERT INTO steed_receipt
    (epoch, public_id, run_id, revision, bundle, bundle_digest, created_at)
    SELECT ${epoch}, ${r.public_id}, ${r.run_id}, ${r.revision}, ${r.bundle}, ${r.bundle_digest}, ${r.created_at}
    WHERE EXISTS (SELECT 1 FROM steed_run WHERE epoch=${epoch} AND id=${r.run_id} AND revision>=${r.revision})
    ON CONFLICT DO NOTHING RETURNING public_id`);
  return Boolean(added);
}

export async function publishReceipt(
  scope: Scope,
  q: Query,
  runId: string,
  revision: number,
  time: number,
  receipt: { publicId: string; bundle: unknown },
) {
  const bundle = JSON.stringify(receipt.bundle);
  if (!bundle) throw new ServiceError("PROCESSING_FAILED");
  const row: Projection = {
    public_id: receipt.publicId,
    run_id: runId,
    revision,
    bundle,
    bundle_digest: digest(bundle),
    created_at: time,
  };
  checked(scope.epoch, row);
  if (!(await append(scope, q, row)) || !(await project(q, scope.epoch, row))) {
    throw new ServiceError("ALREADY_APPLIED");
  }
}

/** One bounded pass. Only the trusted worker can approve legacy rows for backfill.
 * A conflict is counted and left intact so one damaged record cannot starve later repairs. */
export function recoverReceipts(
  scope: Scope,
  { limit = 20, validate }: { limit?: number; validate?: ReceiptValidator } = {},
) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) throw new ServiceError("BAD_REQUEST");
  const { epoch, vault } = scope;
  return scope.write(async (q) => {
    const after = (await position(q, epoch, receiptCursor)) ?? "";
    // Keyset pages on both primary keys bound the union even with a large backlog.
    const rows = await q<PageRow>(sql`WITH ids AS (
      SELECT public_id FROM (SELECT public_id FROM steed_receipt
        WHERE epoch=${epoch} AND public_id > ${after} ORDER BY public_id LIMIT ${limit + 1}) AS p
      UNION
      SELECT public_id FROM (SELECT public_id FROM steed_receipt_log
        WHERE epoch=${epoch} AND public_id > ${after} ORDER BY public_id LIMIT ${limit + 1}) AS l
      ORDER BY public_id LIMIT ${limit + 1}
    )
    SELECT ids.public_id, p.run_id, p.revision, p.created_at, p.bundle, p.bundle_digest,
      l.run_key, l.revision AS logged_revision, l.row_digest, l.record_box FROM ids
    LEFT JOIN steed_receipt p ON p.epoch=${epoch} AND p.public_id=ids.public_id
    LEFT JOIN steed_receipt_log l ON l.epoch=${epoch} AND l.public_id=ids.public_id
    ORDER BY ids.public_id`);
    const more = rows.length > limit;
    const page = rows.slice(0, limit);
    const report = { inspected: page.length, backfilled: 0, restored: 0, conflicts: 0, more };
    for (const r of page) {
      const projected = r.run_id !== null;
      let logged: Projection | undefined;
      try {
        const actual = projected ? checked(epoch, r, validate) : null;
        if (r.record_box !== null) {
          logged = vault.open<Projection>("receipt-log.v1", r.public_id, r.record_box);
          if (
            logged.public_id !== r.public_id ||
            runKey(epoch, logged) !== r.run_key ||
            logged.revision !== r.logged_revision ||
            checked(epoch, logged, validate) !== r.row_digest ||
            (projected && actual !== r.row_digest)
          )
            throw new ServiceError("ARTIFACT_MISMATCH");
        } else if (!validate || !projected) throw new ServiceError("ARTIFACT_MISMATCH");
      } catch {
        report.conflicts++;
        continue;
      }
      // A SQL failure must roll the page and its cursor back together.
      if (!logged && projected) {
        if (await append(scope, q, r)) report.backfilled++;
        else report.conflicts++;
      } else if (logged && !projected) {
        if (await project(q, epoch, logged)) report.restored++;
        else report.conflicts++;
      }
    }
    const next = more ? page.at(-1)!.public_id : "";
    if (next !== after) await advance(q, epoch, receiptCursor, next);
    return report;
  });
}
