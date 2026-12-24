import { sql } from "drizzle-orm";
import { readStart, scheduleDue } from "./commands.ts";
import type { Query } from "./connection.ts";
import { archiveRejectedClose, checkLease, journal, rejectedExpiredSettlement } from "./effects.ts";
import { opaque } from "./private.ts";
import { publishReceipt } from "./receipts.ts";
import { quarantineExpiredReport } from "./reports.ts";
import type { Scope } from "./scope.ts";
import {
  type Command,
  type ErrorCode,
  type ExecutionContext,
  type ExecutionInput,
  type ExecutionResult,
  type Lease,
  type Operation,
  ServiceError,
} from "./types.ts";

interface JobRow extends Record<string, unknown> {
  id: string;
  run_id: string;
  workspace_id: string;
  principal: string | null;
  revision: number;
  kind: Command;
  attempts: number;
  input_box: string;
  state_box: string | null;
}

async function commitOperation(
  scope: Scope,
  q: Query,
  lease: Lease,
  status: "succeeded" | "failed",
  error?: ErrorCode,
) {
  const { epoch, now } = scope;
  const { operationId, runId } = lease;
  const revision = lease.revision + (status === "succeeded" ? 1 : 0);
  await q(sql`UPDATE steed_operation SET status = ${status}, revision = ${revision}, input_box = NULL,
    error_code = ${error ?? null}, updated_at = ${now()} WHERE epoch = ${epoch} AND id = ${operationId}`);
  await q(sql`DELETE FROM steed_outbox WHERE epoch = ${epoch} AND operation_id = ${operationId}`);
  return {
    operationId,
    runId,
    status,
    revision,
    ...(error ? { error: new ServiceError(error).asFailure() } : {}),
  };
}

export function jobMethods(scope: Scope) {
  const { epoch, now, vault, leaseSeconds } = scope;
  // This poller's ordering preference is advisory. Every fifth lease remains FIFO
  // so a steady stream of active work cannot indefinitely strand accepted starts.
  let preferredLeases = 0;

  return {
    /** Lease a command. The owner token changes on every delivery, including crash recovery. */
    take<State = unknown>(
      operationId?: string,
    ): Promise<{
      lease: Lease;
      context: ExecutionContext<State>;
      rejectedClaim?: true;
      rejectedClose?: true;
    } | null> {
      return scope.write(async (q) => {
        const time = now();
        if (!operationId) await scheduleDue(scope, q, time);
        const target = operationId ? sql`AND o.id = ${operationId}` : sql.empty();
        // A backlog of unsent starts must not delay a deadline or a known transaction.
        // Explicit signed deliveries still lease only the named operation.
        const priority =
          operationId || preferredLeases === 4
            ? sql.empty()
            : sql`CASE
          WHEN o.kind IN ('claims', 'close', 'revoke') THEN 0
          WHEN b.attempts > 0 AND EXISTS (SELECT 1 FROM steed_effect e
            WHERE e.epoch = o.epoch AND e.run_id = o.run_id AND e.operation_id = o.id
              AND e.phase IN ('broadcast','confirmed')) THEN 0
          WHEN o.kind = 'start' THEN 2 ELSE 1 END,`;
        const [job] =
          await q<JobRow>(sql`SELECT o.id, o.run_id, o.workspace_id, o.principal, o.kind, o.revision,
          o.input_box, r.state_box, b.attempts FROM steed_outbox b
          JOIN steed_operation o ON o.epoch = b.epoch AND o.id = b.operation_id
          JOIN steed_run r ON r.epoch = o.epoch AND r.id = o.run_id AND r.revision = o.revision
          WHERE b.epoch = ${epoch} AND b.due_at <= ${time} ${target}
          ORDER BY ${priority} b.due_at, o.created_at, o.id LIMIT 1`);
        if (!operationId) preferredLeases = job && preferredLeases < 4 ? preferredLeases + 1 : 0;
        if (!job) return null;
        const lease: Lease = {
          operationId: job.id,
          runId: job.run_id,
          workspaceId: job.workspace_id,
          revision: job.revision,
          token: opaque(),
          attempt: job.attempts + 1,
          expiresAt: time + leaseSeconds,
        };
        await q(sql`UPDATE steed_outbox SET due_at = ${lease.expiresAt}, lease_token = ${lease.token},
          attempts = ${lease.attempt} WHERE epoch = ${epoch} AND operation_id = ${job.id}`);
        await q(sql`UPDATE steed_operation SET status = 'running', error_code = NULL, updated_at = ${time}
          WHERE epoch = ${epoch} AND id = ${job.id}`);
        const command =
          job.kind === "start" && scope.network === "testnet"
            ? { kind: job.kind, ...readStart(scope, job.id, job.input_box) }
            : ({ kind: job.kind, input: vault.open("input", job.id, job.input_box) } as ExecutionInput);
        const settlement =
          command.kind === "claims"
            ? { kind: command.kind, prior: command.input.revision }
            : command.kind === "close"
              ? { kind: command.kind }
              : undefined;
        const context: ExecutionContext<State> = {
          ...command,
          runId: job.run_id,
          workspaceId: job.workspace_id,
          principalId: job.principal,
          operationId: job.id,
          revision: job.revision,
          current: job.state_box ? vault.open<State>("run", job.run_id, job.state_box) : null,
          now: time,
          resuming: job.attempts > 0,
          effects: journal(scope, lease, settlement),
        };
        if (settlement && (await rejectedExpiredSettlement(scope, q, lease, settlement))) {
          return settlement.kind === "close"
            ? { lease, context, rejectedClose: true as const }
            : { lease, context, rejectedClaim: true as const };
        }
        return { lease, context };
      });
    },

    async heartbeat(lease: Lease): Promise<void> {
      await scope.write(async (q) => {
        await checkLease(scope, q, lease);
        await q(sql`UPDATE steed_outbox SET due_at = ${now() + leaseSeconds}
          WHERE epoch = ${epoch} AND operation_id = ${lease.operationId}`);
      });
    },

    async complete(lease: Lease, result: ExecutionResult): Promise<Operation> {
      const { operationId, runId } = lease;
      if (
        result.state == null ||
        (result.finishAt != null && !Number.isSafeInteger(result.finishAt)) ||
        (result.closeAt != null && !Number.isSafeInteger(result.closeAt))
      ) {
        throw new ServiceError("PROCESSING_FAILED");
      }
      const state = vault.seal("run", runId, result.state);
      const revision = lease.revision + 1;
      return scope.write(async (q) => {
        await checkLease(scope, q, lease);
        if (result.quarantineReport) {
          if (
            result.terminal ||
            result.receipt ||
            result.abandonUnsent?.length ||
            result.finishAt !== null
          )
            throw new ServiceError("NOT_AUTHORIZED");
          await quarantineExpiredReport(scope, q, lease, result.quarantineReport, result.closeAt);
        }
        if (result.abandonUnsent?.length) {
          if (lease.attempt < 2 || lease.revision === 0) throw new ServiceError("NOT_AUTHORIZED");
          for (const name of result.abandonUnsent) {
            // If any state changed since the recovery read, roll back the entire commit.
            const [removed] = await q(sql`DELETE FROM steed_effect WHERE epoch = ${epoch}
              AND run_id = ${runId} AND operation_id = ${operationId} AND name = ${name}
              AND phase IN ('reserved','prepared') AND EXISTS (
                SELECT id FROM steed_operation WHERE epoch = ${epoch} AND id = ${operationId}
                AND kind IN ('finish','repair')
              ) RETURNING name`);
            if (!removed) throw new ServiceError("PENDING_CHAIN");
          }
        }
        // A rejected refund cannot publish a receipt in its own operation.
        // A later verified external close must enter through a fresh journal.
        const [unresolved] = await q<{
          phase: string;
        }>(sql`SELECT phase FROM steed_effect WHERE epoch = ${epoch}
          AND operation_id = ${operationId} AND report_quarantine_box IS NULL
          AND (phase IN ('reserved','prepared','broadcast') OR (phase = 'rejected'
            AND EXISTS(SELECT id FROM steed_operation WHERE epoch = ${epoch}
              AND id = ${operationId} AND kind = 'close')))`);
        if (unresolved)
          throw new ServiceError(
            unresolved.phase === "rejected" ? "PROCESSING_FAILED" : "PENDING_CHAIN",
          );
        const time = now();
        const events = result.events ?? [];
        const closeAt = result.terminal ? null : result.closeAt;
        const finishAt = result.terminal ? null : result.finishAt;
        const due = finishAt === undefined ? sql`finish_at` : sql`${finishAt}`;
        const deadline = closeAt === undefined ? sql`close_at` : sql`${closeAt}`;
        const [row] = await q<{ sequence: number }>(sql`UPDATE steed_run SET state_box = ${state},
          close_at = ${deadline}, finish_at = ${due}, revision = ${revision}, updated_at = ${time},
          terminal = ${result.terminal ? 1 : 0}, sequence = sequence + ${events.length}
          WHERE epoch = ${epoch} AND id = ${runId} AND revision = ${lease.revision} AND terminal = 0
          RETURNING sequence`);
        if (!row) throw new ServiceError("STALE_REVISION");
        // An early ledger clock can produce a nonterminal close. Throttle only that command.
        if (!result.terminal) {
          await q(sql`UPDATE steed_run SET close_at = ${time + 30} WHERE epoch = ${epoch} AND id = ${runId}
            AND close_at <= ${time} AND EXISTS (SELECT id FROM steed_operation WHERE epoch = ${epoch}
              AND id = ${operationId} AND kind = 'close')`);
        }
        for (const [index, event] of events.entries()) {
          const id = crypto.randomUUID();
          const sequence = row.sequence - events.length + index + 1;
          await q(sql`INSERT INTO steed_event(epoch, id, run_id, sequence, operation_id, occurred_at, payload_box)
            VALUES (${epoch}, ${id}, ${runId}, ${sequence}, ${operationId},
              ${time}, ${vault.seal("event", id, event)})`);
        }
        if (result.receipt) {
          await publishReceipt(scope, q, runId, revision, time, result.receipt);
        }
        return commitOperation(scope, q, lease, "succeeded");
      });
    },

    async fail(lease: Lease, error: ErrorCode): Promise<Operation> {
      return scope.write(async (q) => {
        await checkLease(scope, q, lease);
        const time = now();
        const { operationId, runId, revision, attempt } = lease;
        const sent = await q<{
          name: string;
          phase: string;
        }>(sql`SELECT name, phase FROM steed_effect WHERE epoch = ${epoch}
          AND operation_id = ${operationId} AND phase IN ('broadcast','confirmed')`);
        let uncertain = sent.length > 0 || error === "PENDING_CHAIN";
        const approvalId =
          revision === 0 && sent.length === 1 && sent[0]?.phase === "confirmed"
            ? /^core\.([0-9a-f]{64})\.approve$/.exec(sent[0].name)?.[1]
            : undefined;
        if (approvalId && error === "SPONSOR_PAUSED") {
          // A stale policy can block funding after the owner's approval. Release only the
          // empty sponsor reservation under this lease. Signed attempts retain their lane.
          await q(sql`DELETE FROM steed_effect WHERE epoch = ${epoch} AND run_id = ${runId}
            AND operation_id = ${operationId} AND name = ${`core.${approvalId}.fund`} AND phase = 'reserved'`);
        }
        // A temporary owner approval moves no funds. Only a verified, expired approval with
        // no other transmitted effect may release the failed start's workspace capacity.
        if (approvalId && error === "EXPIRED") {
          const [start] = await q<{ input_box: string; principal: string }>(
            sql`SELECT input_box, principal FROM steed_operation WHERE epoch = ${epoch}
              AND id = ${operationId} AND kind = 'start' AND principal IS NOT NULL`,
          );
          if (start) {
            const { approval } = readStart(scope, operationId, start.input_box).input;
            if (approval?.owner === start.principal && approval.expires <= time) uncertain = false;
          }
        }
        const retry = ["OPERATION_PENDING", "SERVICE_UNAVAILABLE"].includes(error) && attempt < 5;
        if (uncertain || retry) {
          const code = uncertain ? "PENDING_CHAIN" : error;
          const delay = Math.min(120, 2 ** Math.min(attempt, 7));
          await q(sql`UPDATE steed_outbox SET lease_token = NULL, due_at = ${time + delay}
            WHERE epoch = ${epoch} AND operation_id = ${operationId}`);
          await q(sql`UPDATE steed_operation SET status = 'pending', error_code = ${code}, updated_at = ${time}
            WHERE epoch = ${epoch} AND id = ${operationId}`);
          return {
            operationId,
            runId,
            status: "pending",
            revision,
            error: new ServiceError(code).asFailure(),
          };
        }
        await q(sql`DELETE FROM steed_effect WHERE epoch = ${epoch} AND operation_id = ${operationId}
          AND phase IN ('reserved','prepared')`);
        // Release the gross reserve and active slot. The start still counts toward the fee allowance.
        if (revision === 0) {
          await q(
            sql`UPDATE steed_run SET terminal = 1, updated_at = ${time} WHERE epoch = ${epoch} AND id = ${runId}`,
          );
        } else {
          await archiveRejectedClose(scope, q, lease);
          // A too-early time check or temporary ledger error must not create a tight refund loop.
          await q(sql`UPDATE steed_run SET close_at = ${time + 30} WHERE epoch = ${epoch}
            AND id = ${runId} AND close_at <= ${time}
            AND EXISTS (SELECT id FROM steed_operation WHERE epoch = ${epoch}
              AND id = ${operationId} AND kind = 'close')`);
        }
        return commitOperation(scope, q, lease, "failed", error);
      });
    },
  };
}
