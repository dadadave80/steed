import { sql } from "drizzle-orm";
import type { Query } from "./connection.ts";
import { digest } from "./private.ts";
import type { Scope } from "./scope.ts";
import { type Effect, type EffectJournal, type EffectState, type Lease, ServiceError } from "./types.ts";

export async function checkLease(scope: Scope, q: Query, lease: Lease) {
  const [current] = await q(sql`SELECT o.id FROM steed_operation o JOIN steed_outbox b
    ON o.epoch = b.epoch AND o.id = b.operation_id
    WHERE o.epoch = ${scope.epoch} AND o.id = ${lease.operationId} AND o.run_id = ${lease.runId}
    AND o.workspace_id = ${lease.workspaceId} AND o.revision = ${lease.revision}
    AND b.lease_token = ${lease.token} AND b.due_at > ${scope.now()} AND o.status = 'running'`);
  if (!current) throw new ServiceError("STALE_REVISION");
}

type EffectRow = {
  operation_id: string;
  fingerprint: string;
  source: string;
  phase: EffectState["phase"];
  attempt_box: string | null;
  result_box: string | null;
  report_quarantine_box: string | null;
};

const unused = "EXPIRED_UNUSED_SEQUENCE";
const claimName = (name: string, prior: number) =>
  /^core\.[0-9a-f]{64}\.claim\.(0|[1-9][0-9]*)$/.test(name) && name.endsWith(`.${prior}`);

/** The relay verifies non-inclusion and the unused source sequence. The journal
 * independently binds that decision to this claim and both expired windows. */
async function checkUnusedClaim(
  scope: Scope,
  q: Query,
  lease: Lease,
  prior: number | undefined,
  effect: Effect,
  state: EffectState,
  result: Record<string, unknown>,
) {
  const { hash, ledger, createdAt } = result;
  if (
    scope.network !== "testnet" ||
    prior === undefined ||
    !claimName(effect.name, prior) ||
    !state.attempt ||
    state.operationId !== lease.operationId ||
    typeof hash !== "string" ||
    !/^[a-f0-9]{64}$/.test(hash) ||
    hash !== state.attempt.reference ||
    typeof ledger !== "number" ||
    !Number.isSafeInteger(ledger) ||
    ledger < 1 ||
    ledger > 0xffff_ffff ||
    typeof createdAt !== "number" ||
    !Number.isSafeInteger(createdAt) ||
    createdAt <= state.attempt.validUntil ||
    createdAt > scope.now()
  )
    throw new ServiceError("PENDING_CHAIN");
  const [match] = await q(sql`SELECT r.id FROM steed_run r JOIN steed_effect e
    ON e.epoch = r.epoch AND e.run_id = r.id
    WHERE r.epoch = ${scope.epoch} AND r.id = ${lease.runId} AND r.terminal = 0
      AND r.close_at <= ${createdAt} AND e.operation_id = ${lease.operationId}
      AND e.name = ${effect.name} AND e.reference = ${hash} AND e.phase = 'broadcast'`);
  if (!match) throw new ServiceError("PENDING_CHAIN");
}

/** A crash after the relay's durable rejection can leave a command unacknowledged.
 * Only its failure remains to be recorded, without invoking the handler again. */
export async function rejectedExpiredClaim(scope: Scope, q: Query, lease: Lease, prior: number) {
  if (scope.network !== "testnet" || lease.attempt < 2) return false;
  const rows = await q<{ name: string; phase: string; result_box: string | null; reference: string }>(
    sql`SELECT name, phase, result_box, reference FROM steed_effect
      WHERE epoch = ${scope.epoch} AND run_id = ${lease.runId} AND operation_id = ${lease.operationId}
      LIMIT 2`,
  );
  const row = rows[0];
  if (rows.length !== 1 || row?.phase !== "rejected" || !row.result_box || !claimName(row.name, prior))
    return false;
  const result = scope.vault.open<{ hash?: string; reason?: string }>(
    "effect",
    JSON.stringify([lease.runId, row.name]),
    row.result_box,
  );
  return result?.reason === unused && result.hash === row.reference;
}

export function journal(scope: Scope, lease: Lease, claimPrior?: number): EffectJournal {
  const { epoch, vault, now } = scope;
  const { operationId, runId } = lease;
  const boxId = (effect: Effect) => JSON.stringify([runId, effect.name]);

  async function read(q: Query, effect: Effect): Promise<EffectState | null> {
    await checkLease(scope, q, lease);
    if (!/^[a-zA-Z0-9_.:-]{1,128}$/.test(effect.name) || !effect.source || !effect.fingerprint) {
      throw new ServiceError("BAD_REQUEST");
    }
    const [row] =
      await q<EffectRow>(sql`SELECT operation_id, fingerprint, source, phase, attempt_box, result_box, report_quarantine_box
      FROM steed_effect WHERE epoch = ${epoch} AND run_id = ${runId} AND name = ${effect.name}`);
    if (!row) return null;
    if (row.fingerprint !== digest(effect.fingerprint) || row.source !== digest(effect.source)) {
      throw new ServiceError("IDEMPOTENCY_CONFLICT");
    }
    if (row.report_quarantine_box !== null) throw new ServiceError("PENDING_CHAIN");
    if (row.operation_id !== operationId && row.phase !== "confirmed" && row.phase !== "rejected") {
      throw new ServiceError("OPERATION_PENDING");
    }
    const state: EffectState = { operationId: row.operation_id, phase: row.phase };
    if (row.attempt_box) state.attempt = vault.open("attempt", boxId(effect), row.attempt_box);
    if (row.result_box) state.result = vault.open("effect", boxId(effect), row.result_box);
    return state;
  }

  return {
    progress() {
      return scope.write(async (q) => {
        await checkLease(scope, q, lease);
        const rows = await q<Pick<EffectRow, "phase" | "result_box"> & { name: string }>(
          sql`SELECT name, phase, result_box FROM steed_effect
            WHERE epoch = ${epoch} AND run_id = ${runId} AND operation_id = ${operationId}
            ORDER BY name`,
        );
        return rows.map(({ name, phase, result_box }) => {
          if (phase !== "confirmed" || !result_box) return { name, phase };
          const id = JSON.stringify([runId, name]);
          return { name, phase, result: vault.open("effect", id, result_box) };
        });
      });
    },
    reserve(effect) {
      return scope.write(async (q) => {
        const existing = await read(q, effect);
        if (existing) return existing;
        const source = digest(effect.source);
        const [busy] = await q(sql`SELECT operation_id FROM steed_effect
          WHERE epoch = ${epoch} AND source = ${source} AND phase IN ('reserved','prepared','broadcast')
          AND report_quarantine_box IS NULL`);
        if (busy) throw new ServiceError("OPERATION_PENDING");
        await q(sql`INSERT INTO steed_effect
          (epoch, run_id, name, fingerprint, source, operation_id, phase, updated_at)
          VALUES (${epoch}, ${runId}, ${effect.name}, ${digest(effect.fingerprint)}, ${source},
            ${operationId}, 'reserved', ${now()})`);
        return { phase: "reserved", operationId };
      });
    },

    prepare(effect, attempt) {
      return scope.write(async (q) => {
        const state = await read(q, effect);
        if (!state) throw new ServiceError("NOT_AUTHORIZED");
        if (state.phase !== "reserved") return state;
        if (!attempt.reference || !attempt.material || !Number.isSafeInteger(attempt.validUntil)) {
          throw new ServiceError("BAD_REQUEST");
        }
        if (attempt.validUntil <= now()) throw new ServiceError("EXPIRED");
        const [seen] = await q(sql`SELECT reference FROM steed_effect
          WHERE epoch = ${epoch} AND reference = ${attempt.reference}`);
        if (seen) throw new ServiceError("ALREADY_APPLIED");
        await q(sql`UPDATE steed_effect SET phase = 'prepared', reference = ${attempt.reference},
          attempt_box = ${vault.seal("attempt", boxId(effect), attempt)}, updated_at = ${now()}
          WHERE epoch = ${epoch} AND run_id = ${runId} AND name = ${effect.name}`);
        return { operationId, phase: "prepared", attempt };
      });
    },

    beginBroadcast(effect) {
      return scope.write(async (q) => {
        const state = await read(q, effect);
        if (state?.phase !== "prepared" || !state.attempt) return false;
        if (state.attempt.validUntil <= now()) throw new ServiceError("EXPIRED");
        await q(sql`UPDATE steed_effect SET phase = 'broadcast', updated_at = ${now()}
          WHERE epoch = ${epoch} AND run_id = ${runId} AND name = ${effect.name}`);
        return true;
      });
    },

    settle(effect, phase, result) {
      return scope.write(async (q) => {
        const state = await read(q, effect);
        if (state?.phase === phase) return;
        if (state?.phase !== "broadcast" || !["confirmed", "rejected"].includes(phase)) {
          throw new ServiceError("STALE_REVISION");
        }
        if (result && typeof result === "object" && "reason" in result && result.reason === unused) {
          if (phase !== "rejected") throw new ServiceError("PENDING_CHAIN");
          await checkUnusedClaim(scope, q, lease, claimPrior, effect, state, result);
        }
        // The provider hash and outcome are enough for future reconciliation.
        await q(sql`UPDATE steed_effect SET phase = ${phase}, attempt_box = NULL,
          result_box = ${vault.seal("effect", boxId(effect), result)}, updated_at = ${now()}
          WHERE epoch = ${epoch} AND run_id = ${runId} AND name = ${effect.name}`);
      });
    },
  };
}

/** A permanently rejected refund must not monopolize the fixed close slot forever.
 * Keep the rejected hash unique and its audit record encrypted under a per-command name.
 * No replacement is allowed for a submitted transaction with an unknown outcome. */
export async function archiveRejectedClose(scope: Scope, q: Query, lease: Lease) {
  const { epoch, vault } = scope;
  const { operationId, runId } = lease;
  const [row] = await q<{ name: string; reference: string; result_box: string }>(
    sql`SELECT name, reference, result_box FROM steed_effect WHERE epoch = ${epoch}
      AND run_id = ${runId} AND operation_id = ${operationId} AND phase = 'rejected'
      AND EXISTS (SELECT id FROM steed_operation WHERE epoch = ${epoch}
        AND id = ${operationId} AND kind = 'close')`,
  );
  if (
    !row?.result_box ||
    !/^core\.[0-9a-f]{64}\.close$/.test(row.name) ||
    !/^[a-f0-9]{64}$/.test(row.reference)
  )
    return;
  const identity = (name: string) => JSON.stringify([runId, name]);
  const outcome = vault.open<{ hash?: string; reason?: string }>(
    "effect",
    identity(row.name),
    row.result_box,
  );
  if (
    outcome?.hash !== row.reference ||
    typeof outcome.reason !== "string" ||
    !/^tx[A-Z][a-zA-Z0-9]{1,63}$/.test(outcome.reason) ||
    outcome.reason.endsWith("Success")
  )
    return;
  const archived = `${row.name}.${operationId}`;
  const box = vault.seal("effect", identity(archived), outcome);
  await q(sql`UPDATE steed_effect SET name = ${archived}, result_box = ${box}
    WHERE epoch = ${epoch} AND run_id = ${runId} AND operation_id = ${operationId}
      AND name = ${row.name} AND phase = 'rejected'`);
}
