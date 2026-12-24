import { sql } from "drizzle-orm";
import type { Query } from "./connection.ts";
import { canonicalInput, digest } from "./private.ts";
import { visibleRun } from "./retention.ts";
import type { Scope } from "./scope.ts";
import { reserveXlm, sponsorshipBalance } from "./sponsorship.ts";
import {
  type Actor,
  type Command,
  type ErrorCode,
  type ExecutionInput,
  type FundingRoute,
  isRequestKey,
  type JobStatus,
  type Operation,
  type RunKind,
  ServiceError,
  type StartInput,
} from "./types.ts";

type OperationRow = {
  id: string;
  run_id: string;
  status: JobStatus;
  revision: number;
  error_code: ErrorCode | null;
  request_digest: string;
};

function operationFields(time: number) {
  return sql`o.id, o.run_id, o.revision, o.error_code, o.request_digest,
    CASE WHEN o.status = 'running' AND (b.lease_token IS NULL OR b.due_at <= ${time})
      THEN 'pending' ELSE o.status END AS status`;
}

const operationSource = sql`steed_operation o
  JOIN steed_run r ON r.epoch = o.epoch AND r.id = o.run_id AND r.workspace_id = o.workspace_id
  LEFT JOIN steed_outbox b ON b.epoch = o.epoch AND b.operation_id = o.id`;

function view(row: OperationRow): Operation {
  return {
    operationId: row.id,
    runId: row.run_id,
    status: row.status,
    revision: row.revision,
    ...(row.error_code ? { error: new ServiceError(row.error_code).asFailure() } : {}),
  };
}

type Enqueue = ExecutionInput & { key: string; runId?: string; expectedRevision?: number };

interface Intent {
  workspaceId: string;
  principalId: string | null;
  runId: string;
  kind: Command;
  input: object;
  fundingRoute?: FundingRoute;
  commandKey: string;
  requestDigest: string;
  revision: number;
}

// Legacy/direct commands are plain base64. A distinct authenticated purpose keeps an older
// worker from interpreting a pinned command as a direct start, even if its prefix is lost.
const gatewayPrefix = "gateway.v1:";
const gatewayPurpose = "input.gateway.v1";

export function readStart(scope: Scope, id: string, box: string) {
  if (!box.startsWith(gatewayPrefix)) {
    return { input: scope.vault.open<StartInput>("input", id, box), fundingRoute: null };
  }
  return scope.vault.open<{ input: StartInput; fundingRoute: FundingRoute }>(
    gatewayPurpose,
    id,
    box.slice(gatewayPrefix.length),
  );
}

async function record(scope: Scope, q: Query, intent: Intent): Promise<Operation> {
  const { epoch, vault } = scope;
  const time = scope.now();
  const id = crypto.randomUUID();
  const inputBox = intent.fundingRoute
    ? gatewayPrefix +
      vault.seal(gatewayPurpose, id, { input: intent.input, fundingRoute: intent.fundingRoute })
    : vault.seal("input", id, intent.input);
  await q(sql`INSERT INTO steed_operation
    (epoch, id, run_id, workspace_id, principal, kind, command_key, request_digest, input_box,
      revision, status, created_at, updated_at)
    VALUES (${epoch}, ${id}, ${intent.runId}, ${intent.workspaceId}, ${intent.principalId},
      ${intent.kind}, ${intent.commandKey}, ${intent.requestDigest}, ${inputBox},
      ${intent.revision}, 'queued', ${time}, ${time})`);
  await q(sql`INSERT INTO steed_outbox(epoch, operation_id, due_at) VALUES (${epoch}, ${id}, ${time})`);
  return { operationId: id, runId: intent.runId, status: "queued", revision: intent.revision };
}

// Only the scheduler writes a literal system/ key. Client keys are always hashed.
// A due finish or refund must not consume its owner's remaining claim allowance.
export async function commandCapacity(scope: Scope, q: Query, workspaceId: string, time: number) {
  const [volume] = await q<{
    total: string | number;
  }>(sql`SELECT COUNT(*) AS total FROM steed_operation
    WHERE epoch = ${scope.epoch} AND workspace_id = ${workspaceId} AND created_at > ${time - 60}
      AND command_key NOT LIKE 'system/%'`);
  return Number(volume?.total) < scope.limits.commandsPerMinute;
}

export async function startCapacity(scope: Scope, q: Query, workspaceId: string, time: number) {
  const { epoch, limits } = scope;
  const since = time - 3600;
  type Counts = { active: number; starts: number; own_active: number; own_starts: number };
  const [counts] = await q<Counts>(sql`SELECT
    COUNT(*) FILTER (WHERE terminal = 0) AS active,
    COUNT(*) FILTER (WHERE created_at > ${since}) AS starts,
    COUNT(*) FILTER (WHERE terminal = 0 AND workspace_id = ${workspaceId}) AS own_active,
    COUNT(*) FILTER (WHERE created_at > ${since} AND workspace_id = ${workspaceId}) AS own_starts
    FROM steed_run WHERE epoch = ${epoch} AND (terminal = 0 OR created_at > ${since})`);
  return (
    !!counts &&
    Number(counts.active) < limits.activeGlobal &&
    Number(counts.starts) < limits.globalStartsPerHour &&
    Number(counts.own_active) < limits.activePerWorkspace &&
    Number(counts.own_starts) < limits.startsPerHour
  );
}

export async function scheduleDue(scope: Scope, q: Query, time: number, runId?: string) {
  const target = runId ? sql`AND r.id = ${runId}` : sql.empty();
  const { epoch } = scope;
  // One automatic replacement after a verified expiry. A second expiry leaves
  // explicit close available, including adoption of an external refund.
  const retryLimit =
    scope.network === "testnet"
      ? sql`AND NOT EXISTS (
          SELECT 1 FROM steed_effect e
          JOIN steed_operation o ON o.epoch = e.epoch AND o.run_id = e.run_id AND o.id = e.operation_id
          WHERE e.epoch = r.epoch AND e.run_id = r.id AND o.kind = 'close' AND o.status = 'failed'
            AND e.phase = 'rejected' AND e.name LIKE ('core.%.close.expired.' || e.operation_id)
          LIMIT 1 OFFSET 1
        )`
      : sql.empty();
  const [run] = await q<{
    id: string;
    workspace_id: string;
    revision: number;
    action: "close" | "finish";
  }>(sql`SELECT id, workspace_id, revision, CASE WHEN close_at <= ${time} THEN 'close' ELSE 'finish' END AS action
    FROM steed_run r WHERE epoch = ${epoch} ${target} AND terminal = 0
    AND ((close_at <= ${time} ${retryLimit}) OR
      ((close_at IS NULL OR close_at > ${time}) AND finish_at <= ${time}))
    AND NOT EXISTS (SELECT id FROM steed_operation o WHERE o.epoch = r.epoch AND o.run_id = r.id
      AND o.status IN ('queued','running','pending'))
    ORDER BY CASE WHEN close_at <= ${time} THEN 0 ELSE 1 END, close_at, finish_at, id LIMIT 1`);
  if (!run) return;
  // The durable outbox now owns retries. Scheduling a second finish could repeat a payment.
  await q(sql`UPDATE steed_run SET finish_at = NULL WHERE epoch = ${epoch} AND id = ${run.id}`);
  await record(scope, q, {
    workspaceId: run.workspace_id,
    principalId: null,
    runId: run.id,
    kind: run.action,
    input: {},
    revision: run.revision,
    commandKey: `system/${crypto.randomUUID()}`,
    requestDigest: digest(`${run.action}/${run.id}`),
  });
}

export function commandMethods(scope: Scope) {
  const { epoch, db, now } = scope;
  return {
    enqueue(actor: Actor, request: Enqueue, fundingRoute?: FundingRoute): Promise<Operation> {
      // The request digest, reservation and encrypted worker input must refer to the same
      // immutable snapshot even while another replica holds the epoch lock.
      const command = structuredClone(request);
      if (!isRequestKey(command.key)) throw new ServiceError("BAD_REQUEST");
      if (fundingRoute && (scope.network !== "testnet" || command.kind !== "start")) {
        throw new ServiceError("BAD_REQUEST");
      }
      // Snapshot the operator's choice separately. A retry under another configuration
      // must find the original operation without changing its route or request digest.
      const route = fundingRoute ? { ...fundingRoute } : undefined;
      const { workspaceId, principalId } = actor;
      const key = digest(command.key);
      const requestDigest = digest(
        canonicalInput([command.kind, command.runId, command.input, command.expectedRevision]),
      );
      return scope.write(async (q, paused, sponsorship) => {
        await scope.authorize(q, actor);
        const time = now();
        const [existing] = await q<OperationRow & { visible: number }>(sql`
          SELECT ${operationFields(time)}, CASE WHEN ${visibleRun(actor, time)} THEN 1 ELSE 0 END AS visible
          FROM ${operationSource}
          WHERE o.epoch = ${epoch} AND o.workspace_id = ${workspaceId} AND o.command_key = ${key}`);
        if (existing) {
          // An expired key still prevents a replacement but discloses no private identifiers.
          if (!existing.visible) throw new ServiceError("NOT_FOUND");
          if (existing.request_digest !== requestDigest) throw new ServiceError("IDEMPOTENCY_CONFLICT");
          return view(existing);
        }
        if (!(await commandCapacity(scope, q, workspaceId, time)))
          throw new ServiceError("LIMIT_EXCEEDED");
        let runId = command.runId;
        let revision = 0;
        if (command.kind === "start") {
          if (runId) throw new ServiceError("BAD_REQUEST");
          // The sponsor pause gates admission. Already accepted starts retain their
          // original authorization, recovery path and position in the durable queue.
          if (paused) throw new ServiceError("SPONSOR_PAUSED");
          const approval = command.input.approval;
          if ((approval?.owner ?? null) !== principalId) throw new ServiceError("NOT_AUTHORIZED");
          if (approval && approval.expires <= time) throw new ServiceError("EXPIRED");
          const nonce = approval ? digest(approval.nonce) : null;
          if (nonce) {
            const [used] = await q(
              sql`SELECT id FROM steed_run WHERE epoch = ${epoch} AND approval_nonce = ${nonce}`,
            );
            if (used) throw new ServiceError("ALREADY_APPLIED");
          }
          if (!(await startCapacity(scope, q, workspaceId, time)))
            throw new ServiceError("LIMIT_EXCEEDED");
          if (sponsorship !== null) {
            const remaining = await sponsorshipBalance(q, sponsorship, epoch, time, workspaceId);
            const cost = reserveXlm[command.input.kind];
            if (cost > remaining.global || cost > remaining.workspace)
              throw new ServiceError("LIMIT_EXCEEDED");
          }
          runId = crypto.randomUUID();
          await q(sql`INSERT INTO steed_run(epoch, id, workspace_id, kind, created_at, updated_at, approval_nonce)
            VALUES (${epoch}, ${runId}, ${workspaceId}, ${command.input.kind}, ${time}, ${time}, ${nonce})`);
        } else {
          if (!runId) throw new ServiceError("BAD_REQUEST");
          if (command.kind === "revoke" && Boolean(command.input.func) !== Boolean(principalId)) {
            throw new ServiceError("NOT_AUTHORIZED");
          }
          const [run] = await q<{ revision: number; terminal: number; kind: RunKind }>(
            sql`SELECT revision, terminal, kind FROM steed_run r
              WHERE epoch = ${epoch} AND id = ${runId} AND ${visibleRun(actor, time)}`,
          );
          if (!run) throw new ServiceError("NOT_FOUND");
          if (run.terminal) throw new ServiceError("ALREADY_APPLIED");
          revision = run.revision;
          if (command.expectedRevision !== undefined && command.expectedRevision !== revision) {
            throw new ServiceError("STALE_REVISION");
          }
          if (
            (command.kind === "deviation" && run.kind !== "mission") ||
            (["repair", "check-scope"].includes(command.kind) && run.kind !== "payments")
          ) {
            throw new ServiceError("BAD_REQUEST");
          }
          const [pending] = await q(sql`SELECT id FROM steed_operation WHERE epoch = ${epoch}
            AND run_id = ${runId} AND status IN ('queued','running','pending')`);
          if (pending) throw new ServiceError("OPERATION_PENDING");
        }
        return record(scope, q, {
          workspaceId,
          principalId,
          runId,
          revision,
          commandKey: key,
          requestDigest,
          kind: command.kind,
          input: command.input,
          fundingRoute: route,
        });
      });
    },

    async findStart(actor: Actor, requestKey: string): Promise<Operation | null> {
      if (!isRequestKey(requestKey)) throw new ServiceError("BAD_REQUEST");
      return db.read(async (q) => {
        await scope.authorize(q, actor);
        const time = now();
        const [row] = await q<OperationRow>(sql`SELECT ${operationFields(time)} FROM ${operationSource}
          WHERE o.epoch = ${epoch} AND o.workspace_id = ${actor.workspaceId}
          AND o.command_key = ${digest(requestKey)} AND o.kind = 'start' AND ${visibleRun(actor, time)}`);
        return row ? view(row) : null;
      });
    },

    /** A signed delivery may be retried only for an existing intent, a scheduled finish or a due close. */
    async readyOperation(actor: Actor, runId: string): Promise<string | null> {
      if (!runId) throw new ServiceError("NOT_FOUND");
      return scope.write(async (q) => {
        await scope.authorize(q, actor);
        const time = now();
        const [run] = await q(
          sql`SELECT id FROM steed_run r WHERE epoch=${epoch} AND id=${runId} AND ${visibleRun(actor, time)}`,
        );
        if (!run) throw new ServiceError("NOT_FOUND");
        await scheduleDue(scope, q, time, runId);
        const [due] = await q<{ id: string }>(sql`SELECT o.id FROM steed_operation o JOIN steed_outbox b
          ON o.epoch=b.epoch AND o.id=b.operation_id
          WHERE o.epoch=${epoch} AND o.workspace_id=${actor.workspaceId} AND o.run_id=${runId} AND b.due_at<=${time}
          ORDER BY b.due_at LIMIT 1`);
        return due?.id ?? null;
      });
    },
    async getOperation(actor: Actor, id: string): Promise<Operation> {
      return db.read(async (q) => {
        await scope.authorize(q, actor);
        const time = now();
        const [operation] =
          await q<OperationRow>(sql`SELECT ${operationFields(time)} FROM ${operationSource}
          WHERE o.epoch = ${epoch} AND o.id = ${id} AND ${visibleRun(actor, time)}`);
        if (!operation) throw new ServiceError("NOT_FOUND");
        return view(operation);
      });
    },

    async setPaused(paused: boolean): Promise<void> {
      await scope.write(async (q) => {
        await q(sql`UPDATE steed_epoch SET paused = ${paused ? 1 : 0} WHERE epoch = ${epoch}`);
      });
    },
  };
}
