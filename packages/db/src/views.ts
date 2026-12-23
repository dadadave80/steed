import { sql } from "drizzle-orm";
import { digest } from "./private.ts";
import type { Scope } from "./scope.ts";
import {
  type Actor,
  type PaymentProgress,
  type PrivateEvent,
  type Run,
  type RunEvent,
  type RunKind,
  ServiceError,
} from "./types.ts";

type RunRow = {
  id: string;
  kind: RunKind;
  revision: number;
  state_box: string | null;
  created_at: number | string;
  updated_at: number | string;
  terminal: number;
};

type DetailRow = RunRow & {
  action: PaymentProgress["action"] | null;
  status: PaymentProgress["status"] | null;
  tickets: string | null;
  report_phase: string | null;
};

function paymentProgress(row: DetailRow): PaymentProgress | undefined {
  if (row.kind !== "payments" || row.terminal || !row.action || !row.status) return;
  const transfers = new Set<number>();
  for (const name of row.tickets?.split(",") ?? []) {
    const ticket = /^core\.[0-9a-f]{64}\.pay_once\.([0-3])$/.exec(name);
    if (ticket) transfers.add(Number(ticket[1]));
  }
  return {
    action: row.action,
    status: row.status,
    transfers: [...transfers].sort((a, b) => a - b),
    report:
      row.report_phase === "confirmed"
        ? "confirmed"
        : row.report_phase === "broadcast"
          ? "confirming"
          : "awaiting",
  };
}

type EventRow = {
  id: string;
  sequence: number;
  operation_id: string;
  occurred_at: number | string;
  payload_box: string;
};

export function viewMethods(scope: Scope) {
  const { epoch, db, vault } = scope;
  function view<T>(row: RunRow): Run<T> {
    return {
      runId: row.id,
      kind: row.kind,
      revision: row.revision,
      state: row.state_box ? vault.open<T>("run", row.id, row.state_box) : null,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
      terminal: row.terminal === 1,
    };
  }

  return {
    async getRun<T = unknown>(actor: Actor, id: string): Promise<Run<T>> {
      return db.read(async (q) => {
        await scope.authorize(q, actor);
        // One statement keeps the published revision and the active command in the same
        // snapshot. A poll cannot pair an old operation with the worker's committed state.
        // Journal names exclude commas. Never read the signed material or effect results.
        const time = scope.now();
        const [row] = await q<DetailRow>(sql`
          SELECT r.id, r.kind, r.revision, r.state_box, r.created_at, r.updated_at, r.terminal,
            o.kind AS action,
            CASE WHEN o.status = 'running' AND (b.lease_token IS NULL OR b.due_at <= ${time})
              THEN 'pending' ELSE o.status END AS status,
            (SELECT string_agg(e.name, ',') FROM steed_effect e
              WHERE e.epoch = o.epoch AND e.run_id = o.run_id AND e.phase = 'confirmed'
                AND e.name LIKE 'core.%.pay_once._' AND e.result_box IS NOT NULL) AS tickets,
            (SELECT e.phase FROM steed_effect e
              WHERE e.epoch = o.epoch AND e.run_id = o.run_id AND e.name = 'report.v1'
                AND e.report_quarantine_box IS NULL AND (
                  (e.phase = 'broadcast' AND e.attempt_box IS NOT NULL) OR
                  (e.phase = 'confirmed' AND e.result_box IS NOT NULL)
                )) AS report_phase
          FROM steed_run r
          JOIN steed_session s ON s.epoch = r.epoch AND s.workspace_id = r.workspace_id
            AND s.id = ${actor.sessionId} AND s.expires_at > ${time}
          LEFT JOIN steed_operation o ON o.epoch = r.epoch AND o.run_id = r.id
            AND o.workspace_id = r.workspace_id AND o.revision = r.revision
            AND o.status IN ('queued','running','pending') AND o.kind IN ('finish','repair')
            AND r.kind = 'payments' AND r.terminal = 0 AND ${scope.network} = 'testnet'
          LEFT JOIN steed_outbox b ON b.epoch = o.epoch AND b.operation_id = o.id
          WHERE r.epoch = ${epoch} AND r.id = ${id}
            AND r.workspace_id = ${actor.workspaceId} AND r.purged_at IS NULL`);
        if (!row) throw new ServiceError("NOT_FOUND");
        const result = view<T>(row);
        const progress = paymentProgress(row);
        if (progress) result.progress = progress;
        return result;
      });
    },

    async listRuns<T = unknown>(actor: Actor): Promise<Run<T>[]> {
      return db.read(async (q) => {
        await scope.authorize(q, actor);
        const rows = await q<RunRow>(
          sql`SELECT id, kind, revision, state_box, created_at, updated_at, terminal FROM steed_run
          WHERE epoch = ${epoch} AND workspace_id = ${actor.workspaceId} AND purged_at IS NULL
          ORDER BY updated_at DESC, created_at DESC, id DESC LIMIT 50`,
        );
        return rows.map((row) => view<T>(row));
      });
    },

    async getEvents(actor: Actor, runId: string, after = 0): Promise<RunEvent[]> {
      if (!Number.isSafeInteger(after) || after < 0) throw new ServiceError("BAD_REQUEST");
      return db.read(async (q) => {
        await scope.authorize(q, actor);
        const [run] = await q(sql`SELECT id FROM steed_run WHERE epoch = ${epoch} AND id = ${runId}
          AND workspace_id = ${actor.workspaceId} AND purged_at IS NULL`);
        if (!run) throw new ServiceError("NOT_FOUND");
        const events = await q<EventRow>(sql`SELECT id, sequence, operation_id, occurred_at, payload_box
          FROM steed_event WHERE epoch = ${epoch} AND run_id = ${runId}
          AND sequence > ${after} ORDER BY sequence LIMIT 100`);
        return events.map((event) => {
          const { type, payload } = vault.open<PrivateEvent>("event", event.id, event.payload_box);
          return {
            type,
            payload: payload ?? null,
            version: 1,
            eventId: event.id,
            sequence: event.sequence,
            operationId: event.operation_id,
            aggregateId: runId,
            occurredAt: Number(event.occurred_at),
            visibility: "private",
            network: scope.network,
          };
        });
      });
    },

    async getReceipt<T = unknown>(publicId: string, version: "exact" | "latest" = "exact"): Promise<T> {
      // Public reads never touch a private run, actor, event, or operation row.
      return db.read(async (q) => {
        const [row] = await q<{ bundle: string; bundle_digest: string }>(
          version === "exact"
            ? sql`SELECT bundle, bundle_digest FROM steed_receipt WHERE epoch = ${epoch} AND public_id = ${publicId}`
            : sql`SELECT bundle, bundle_digest FROM steed_receipt WHERE epoch = ${epoch}
                AND run_id = (SELECT run_id FROM steed_receipt WHERE epoch = ${epoch} AND public_id = ${publicId})
                ORDER BY revision DESC LIMIT 1`,
        );
        if (!row) throw new ServiceError("NOT_FOUND");
        if (digest(row.bundle) !== row.bundle_digest) throw new ServiceError("ARTIFACT_MISMATCH");
        return JSON.parse(row.bundle) as T;
      });
    },

    async purge(): Promise<number> {
      const time = scope.now();
      return scope.write(async (q) => {
        await q(sql`DELETE FROM steed_session WHERE epoch = ${epoch} AND expires_at <= ${time}`);
        const rows = await q<{ id: string }>(sql`SELECT id FROM steed_run WHERE epoch = ${epoch}
          AND terminal = 1 AND purged_at IS NULL AND updated_at <= ${time - 86400} LIMIT 100`);
        for (const row of rows) {
          await q(sql`DELETE FROM steed_event WHERE epoch = ${epoch} AND run_id = ${row.id}`);
          await q(sql`UPDATE steed_run SET state_box = NULL, purged_at = ${time}
            WHERE epoch = ${epoch} AND id = ${row.id}`);
          await q(sql`UPDATE steed_effect SET result_box = NULL, attempt_box = NULL
            WHERE epoch = ${epoch} AND run_id = ${row.id} AND phase IN ('confirmed','rejected')`);
        }
        return rows.length;
      });
    },
  };
}
