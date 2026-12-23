import { sql } from "drizzle-orm";
import { atomicStore } from "./cas.ts";
import { commandMethods } from "./commands.ts";
import { indexerMethods } from "./indexer.ts";
import { jobMethods } from "./jobs.ts";
import { type ReceiptValidator, recoverReceipts } from "./receipts.ts";
import { quarantinedReport, type ReportResolution, resolveQuarantinedReport } from "./reports.ts";
import { Scope, type StoreOptions } from "./scope.ts";
import { sessionMethods } from "./sessions.ts";
import { viewMethods } from "./views.ts";

export type { AtomicStore, Change } from "./cas.ts";
export type { ChainRecord } from "./indexer.ts";
export { equalToken } from "./private.ts";
export type { ReceiptValidator } from "./receipts.ts";
export { type ReportResolution, reportWindowElapsed } from "./reports.ts";
export type { StoreOptions } from "./scope.ts";
export * from "./types.ts";

export async function openStore(options: StoreOptions = {}) {
  const scope = new Scope(options);
  await scope.initialize();
  return {
    epoch: scope.epoch,
    network: scope.network,
    dialect: scope.db.dialect,
    saturated: scope.db.saturated,
    leaseSeconds: scope.leaseSeconds,
    now: scope.now,
    async health() {
      const [row] = await scope.db.read((q) =>
        q<{ paused: number }>(sql`SELECT paused FROM steed_epoch WHERE epoch = ${scope.epoch}`),
      );
      return { available: Boolean(row), paused: row?.paused !== 0 };
    },
    close: () => scope.db.close(),
    recoverReceipts: (options?: { limit?: number; validate?: ReceiptValidator }) =>
      recoverReceipts(scope, options),
    cas: <T = unknown>(namespace: string) => atomicStore<T>(scope, namespace),
    /** Trusted operations only. Never expose the original payment reference on a public route. */
    quarantinedReport: (runId: string) => quarantinedReport(scope, runId),
    resolveQuarantinedReport: (resolution: ReportResolution) =>
      resolveQuarantinedReport(scope, resolution),
    ...sessionMethods(scope),
    ...commandMethods(scope),
    ...jobMethods(scope),
    ...viewMethods(scope),
    ...indexerMethods(scope),
  };
}

export type Store = Awaited<ReturnType<typeof openStore>>;
