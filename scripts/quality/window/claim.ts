// SPDX-License-Identifier: GPL-3.0-only
import { Database } from "bun:sqlite";
import type { Actor, ClaimInput, Store } from "@steed/db";
import { canonicalInput, digest, vault } from "../../../packages/db/src/private";
import { check } from "./case";

export type Unlanded = {
  hash: string;
  reason: "EXPIRED_UNUSED_SEQUENCE";
  ledger: number;
  createdAt: number;
};

type Row = {
  id: string;
  command_key: string;
  request_digest: string;
  name: string | null;
  source: string | null;
  phase: string | null;
  reference: string | null;
  rejection: string | null;
};

export type OriginalClaim = {
  actor: Actor;
  runId: string;
  jobId: string;
  key: string;
  input: ClaimInput | null;
};
export type ClaimReader = ReturnType<typeof claimReader>;

export function checkDecision(
  decision: Omit<Unlanded, "reason"> & { reason: string },
  reference: string,
  now: number,
) {
  check(
    decision.reason === "EXPIRED_UNUSED_SEQUENCE" &&
      decision.hash === reference &&
      Number.isSafeInteger(decision.createdAt) &&
      decision.createdAt > 0 &&
      decision.createdAt <= now &&
      Number.isSafeInteger(decision.ledger) &&
      decision.ledger > 0 &&
      decision.ledger <= 0xffff_ffff,
    "Unverified claim expiry",
  );
}

// Early window cases persisted the input and the idempotency key, but not
// the operation ID. Never use enqueue as a lookup. Read no signed envelopes.
export function claimReader(path: string, encryptionKey: Uint8Array, signer: string) {
  return async (store: Store, query: OriginalClaim) => {
    const { actor, runId, jobId, key, input } = query;
    const db = new Database(path, { readonly: true });
    let row: Row | undefined;
    try {
      const rows = db
        .query<Row, [string, string, string]>(
          `SELECT o.id, o.command_key, o.request_digest, e.name, e.source, e.phase, e.reference,
           CASE WHEN e.phase='rejected' THEN e.result_box END AS rejection
           FROM steed_operation o LEFT JOIN steed_effect e
           ON e.epoch=o.epoch AND e.run_id=o.run_id AND e.operation_id=o.id
           WHERE o.epoch=? AND o.workspace_id=? AND o.run_id=? AND o.kind='claims' LIMIT 2`,
        )
        .all(store.epoch, actor.workspaceId, runId);
      check(rows.length <= 1, "Ambiguous original claim");
      row = rows[0];
    } finally {
      db.close();
    }
    if (!row) return null;
    const name = `core.${jobId}.claim.0`;
    check(
      input?.revision === 0 &&
        row.command_key === digest(key) &&
        row.request_digest === digest(canonicalInput(["claims", runId, input, undefined])) &&
        (!row.name || (row.name === name && row.source === digest(signer))),
      "Original claim differs from the case",
    );
    const op = await store.getOperation(actor, row.id);
    check(op.runId === runId, "Different payment run");
    if (op.status !== "failed" && row.phase !== "rejected")
      return { op, phase: row.phase, unlanded: null };
    check(
      row.phase === "rejected" && row.rejection && row.reference && /^[a-f0-9]{64}$/.test(row.reference),
      "Claim failure lacks a definitive relay rejection",
    );
    const decision = vault(encryptionKey, store.epoch).open<Unlanded>(
      "effect",
      JSON.stringify([runId, name]),
      row.rejection,
    );
    checkDecision(decision, row.reference, store.now());
    // A process can exit between the durable effect and the failed operation.
    // The original leased worker must finish that transition before we proceed.
    if (op.status !== "failed") return { op, phase: row.phase, unlanded: null };
    check(op.error?.code === "PROCESSING_FAILED", "Claim failure is not definitive");
    return { op, phase: row.phase, unlanded: decision };
  };
}

// A retry leases only the operation previously elected by this guest. Running the
// generic scheduler after a failed claim would let it issue the application's close.
export async function recoverClaim(
  inspect: ClaimReader,
  store: Store,
  query: OriginalClaim,
  runOnce: (id: string) => Promise<boolean>,
  filingEnd: number,
  allowUnlanded: boolean,
) {
  const saved = await inspect(store, query);
  if (!saved) {
    check(store.now() < filingEnd, "The filing deadline passed without an original claim");
    return null;
  }
  if (saved.unlanded) {
    check(allowUnlanded, "A confirmed claim is required for external-after-claim");
    check(saved.unlanded.createdAt >= filingEnd, "Relay decision predates the filing deadline");
    return saved.unlanded;
  }
  check(saved.op.status !== "succeeded", "Claim confirmation is absent from the case");
  check(
    store.now() < filingEnd ||
      saved.phase === "broadcast" ||
      saved.phase === "confirmed" ||
      saved.phase === "rejected",
    "No transmitted claim to reconcile",
  );
  if (!(await runOnce(saved.op.operationId))) await Bun.sleep(1100);
  return "resuming" as const;
}
