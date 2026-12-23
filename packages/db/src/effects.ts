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
};

export function journal(scope: Scope, lease: Lease): EffectJournal {
  const { epoch, vault, now } = scope;
  const { operationId, runId } = lease;
  const boxId = (effect: Effect) => JSON.stringify([runId, effect.name]);

  async function read(q: Query, effect: Effect): Promise<EffectState | null> {
    await checkLease(scope, q, lease);
    if (!/^[a-zA-Z0-9_.:-]{1,128}$/.test(effect.name) || !effect.source || !effect.fingerprint) {
      throw new ServiceError("BAD_REQUEST");
    }
    const [row] =
      await q<EffectRow>(sql`SELECT operation_id, fingerprint, source, phase, attempt_box, result_box
      FROM steed_effect WHERE epoch = ${epoch} AND run_id = ${runId} AND name = ${effect.name}`);
    if (!row) return null;
    if (row.fingerprint !== digest(effect.fingerprint) || row.source !== digest(effect.source)) {
      throw new ServiceError("IDEMPOTENCY_CONFLICT");
    }
    if (row.operation_id !== operationId && row.phase !== "confirmed" && row.phase !== "rejected") {
      throw new ServiceError("OPERATION_PENDING");
    }
    const state: EffectState = { operationId: row.operation_id, phase: row.phase };
    if (row.attempt_box) state.attempt = vault.open("attempt", boxId(effect), row.attempt_box);
    if (row.result_box) state.result = vault.open("effect", boxId(effect), row.result_box);
    return state;
  }

  return {
    reserve(effect) {
      return scope.write(async (q) => {
        const existing = await read(q, effect);
        if (existing) return existing;
        const source = digest(effect.source);
        const [busy] = await q(sql`SELECT operation_id FROM steed_effect
          WHERE epoch = ${epoch} AND source = ${source} AND phase IN ('reserved','prepared','broadcast')`);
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
        // The provider hash and outcome are enough for future reconciliation.
        await q(sql`UPDATE steed_effect SET phase = ${phase}, attempt_box = NULL,
          result_box = ${vault.seal("effect", boxId(effect), result)}, updated_at = ${now()}
          WHERE epoch = ${epoch} AND run_id = ${runId} AND name = ${effect.name}`);
      });
    },
  };
}
