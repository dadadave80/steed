import { sql } from "drizzle-orm";
import type { Scope } from "./scope.ts";
import type { Actor } from "./types.ts";

export const recoverySeconds = 24 * 60 * 60;

/** Use with steed_run AS r. Scope and expiry are checked in the statement returning
 * private data, even when another process is handling logout or delaying cleanup. */
export function visibleRun(actor: Actor, time: number) {
  return sql`r.workspace_id = ${actor.workspaceId} AND r.purged_at IS NULL
    AND (r.terminal = 0 OR r.updated_at > ${time - recoverySeconds})
    AND EXISTS (SELECT 1 FROM steed_session s WHERE s.epoch = r.epoch
      AND s.workspace_id = r.workspace_id AND s.id = ${actor.sessionId} AND s.expires_at > ${time})`;
}

/** Bounded, set-based cleanup under the epoch lock. Leave public receipts, command
 * tombstones and unresolved report authorizations intact for later reconciliation. */
export function purgePrivate(scope: Scope) {
  const { epoch } = scope;
  return scope.write(async (q) => {
    const time = scope.now();
    await q(sql`DELETE FROM steed_session WHERE epoch = ${epoch} AND id IN (
      SELECT id FROM steed_session WHERE epoch = ${epoch} AND expires_at <= ${time}
      ORDER BY expires_at, id LIMIT 1000)`);
    const expired = await q<{
      id: string;
    }>(sql`UPDATE steed_run SET state_box = NULL, purged_at = ${time}
      WHERE epoch = ${epoch} AND id IN (
        SELECT id FROM steed_run WHERE epoch = ${epoch} AND terminal = 1
          AND purged_at IS NULL AND updated_at <= ${time - recoverySeconds}
          ORDER BY updated_at, id LIMIT 100
      ) RETURNING id`);
    if (!expired.length) return 0;
    const ids = sql.join(
      expired.map(({ id }) => sql`${id}`),
      sql`, `,
    );
    await q(sql`DELETE FROM steed_event WHERE epoch = ${epoch} AND run_id IN (${ids})`);
    await q(sql`UPDATE steed_effect SET result_box = NULL, attempt_box = NULL
      WHERE epoch = ${epoch} AND run_id IN (${ids}) AND phase IN ('confirmed','rejected')`);
    return expired.length;
  });
}

/** An account with no session, run or operation holds nothing, and its next sign-in makes a new one.
 * Passkey accounts stay. unfinished names the workspaces with a passkey action still under way. */
export async function purgeAccounts(scope: Scope, unfinished: () => Promise<string[]>) {
  const { epoch } = scope;
  const keep = await unfinished();
  const kept = sql.join(
    ["", ...keep].map((id) => sql`${id}`),
    sql`, `,
  );
  await scope.write((q) =>
    q(sql`DELETE FROM steed_workspace WHERE epoch = ${epoch} AND id IN (
      SELECT w.id FROM steed_workspace w
      WHERE w.epoch = ${epoch} AND w.created_at <= ${scope.now() - recoverySeconds}
        AND (w.principal IS NULL OR w.principal LIKE 'G%')
        AND w.id NOT IN (${kept})
        AND NOT EXISTS (SELECT 1 FROM steed_session s WHERE s.epoch = w.epoch AND s.workspace_id = w.id)
        AND NOT EXISTS (SELECT 1 FROM steed_run r WHERE r.epoch = w.epoch AND r.workspace_id = w.id)
        AND NOT EXISTS (SELECT 1 FROM steed_operation o WHERE o.epoch = w.epoch AND o.workspace_id = w.id)
      ORDER BY w.created_at, w.id LIMIT 1000)`),
  );
}
