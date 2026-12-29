import { sql } from "drizzle-orm";
import { readReceipt } from "./receipts.ts";
import { purgeAccounts, purgePrivate, recoverySeconds, visibleRun } from "./retention.ts";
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
  settling: Run["settling"] | null;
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
      ...(row.terminal === 1 ? { privateUntil: Number(row.updated_at) + recoverySeconds } : {}),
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
        const payment = sql`r.kind = 'payments' AND o.kind IN ('finish','repair')`;
        const [row] = await q<DetailRow>(sql`
          SELECT r.id, r.kind, r.revision, r.state_box, r.created_at, r.updated_at, r.terminal,
            CASE WHEN ${payment} THEN o.kind END AS action,
            CASE WHEN o.kind = 'finish' AND r.kind = 'mission' THEN 'handoff'
              WHEN o.kind = 'close' THEN 'refund'
              WHEN o.kind = 'claims' THEN 'claim' END AS settling,
            CASE WHEN o.status = 'running' AND (b.lease_token IS NULL OR b.due_at <= ${time})
              THEN 'pending' ELSE o.status END AS status,
            (SELECT string_agg(e.name, ',') FROM steed_effect e
              WHERE ${payment} AND e.epoch = o.epoch AND e.run_id = o.run_id AND e.phase = 'confirmed'
                AND e.name LIKE 'core.%.pay_once._' AND e.result_box IS NOT NULL) AS tickets,
            (SELECT e.phase FROM steed_effect e
              WHERE ${payment} AND e.epoch = o.epoch AND e.run_id = o.run_id AND e.name = 'report.v1'
                AND e.report_quarantine_box IS NULL AND (
                  (e.phase = 'broadcast' AND e.attempt_box IS NOT NULL) OR
                  (e.phase = 'confirmed' AND e.result_box IS NOT NULL)
                )) AS report_phase
          FROM steed_run r
          LEFT JOIN steed_operation o ON o.epoch = r.epoch AND o.run_id = r.id
            AND o.workspace_id = r.workspace_id AND o.revision = r.revision
            AND o.status IN ('queued','running','pending') AND o.kind IN ('finish','repair','claims','close')
            AND r.terminal = 0 AND ${scope.network} = 'testnet'
          LEFT JOIN steed_outbox b ON b.epoch = o.epoch AND b.operation_id = o.id
          WHERE r.epoch = ${epoch} AND r.id = ${id}
            AND ${visibleRun(actor, time)}`);
        if (!row) throw new ServiceError("NOT_FOUND");
        const result = view<T>(row);
        if (row.settling) result.settling = row.settling;
        const progress = paymentProgress(row);
        if (progress) result.progress = progress;
        return result;
      });
    },

    async listRuns<T = unknown>(actor: Actor): Promise<Run<T>[]> {
      return db.read(async (q) => {
        await scope.authorize(q, actor);
        const rows = await q<RunRow>(
          sql`SELECT id, kind, revision, state_box, created_at, updated_at, terminal FROM steed_run r
          WHERE epoch = ${epoch} AND ${visibleRun(actor, scope.now())}
          ORDER BY updated_at DESC, created_at DESC, id DESC LIMIT 50`,
        );
        return rows.map((row) => view<T>(row));
      });
    },

    async getEvents(actor: Actor, runId: string, after = 0): Promise<RunEvent[]> {
      if (!Number.isSafeInteger(after) || after < 0) throw new ServiceError("BAD_REQUEST");
      return db.read(async (q) => {
        await scope.authorize(q, actor);
        const events =
          await q<EventRow>(sql`SELECT e.id, e.sequence, e.operation_id, e.occurred_at, e.payload_box
          FROM steed_run r LEFT JOIN steed_event e
            ON e.epoch = r.epoch AND e.run_id = r.id AND e.sequence > ${after}
          WHERE r.epoch = ${epoch} AND r.id = ${runId} AND ${visibleRun(actor, scope.now())}
          ORDER BY e.sequence LIMIT 100`);
        if (!events.length) throw new ServiceError("NOT_FOUND");
        if (!events[0]?.id) return [];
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
      return db.read((q) => readReceipt<T>(q, epoch, publicId, version === "latest"));
    },

    /** Old empty accounts go only when the caller can say which have a passkey action under way. */
    async purge(unfinished?: () => Promise<string[]>): Promise<number> {
      const removed = await purgePrivate(scope);
      if (unfinished) await purgeAccounts(scope, unfinished);
      return removed;
    },
  };
}
