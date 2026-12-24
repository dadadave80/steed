import { sql } from "drizzle-orm";
import { atomicStore } from "./cas.ts";
import { commandMethods } from "./commands.ts";
import { indexerMethods } from "./indexer.ts";
import { jobMethods } from "./jobs.ts";
import { type ReceiptValidator, recoverReceipts } from "./receipts.ts";
import { quarantinedReport, type ReportResolution, resolveQuarantinedReport } from "./reports.ts";
import { Scope, type StoreOptions } from "./scope.ts";
import { sessionMethods } from "./sessions.ts";
import { reserveXlm, sponsorshipBalance } from "./sponsorship.ts";
import { viewMethods } from "./views.ts";

export type { AtomicStore, Change } from "./cas.ts";
export type { ChainRecord } from "./indexer.ts";
export { equalToken } from "./private.ts";
export type { ReceiptValidator } from "./receipts.ts";
export { type ReportResolution, reportWindowElapsed } from "./reports.ts";
export type { StoreOptions } from "./scope.ts";
export { publicSponsorship, type Sponsorship } from "./sponsorship.ts";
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
      return scope.db.read(async (q) => {
        const [row] = await q<{ paused: number; sponsorship: string | null }>(
          sql`SELECT paused, sponsorship FROM steed_epoch WHERE epoch = ${scope.epoch}`,
        );
        let paused = row?.paused !== 0;
        if (!paused && row && row.sponsorship !== null) {
          const remaining = await sponsorshipBalance(q, row.sponsorship, scope.epoch, scope.now());
          paused =
            Math.min(remaining.global, remaining.workspace) <
            Math.min(reserveXlm.mission, reserveXlm.payments);
        }
        return { available: Boolean(row), paused };
      });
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
