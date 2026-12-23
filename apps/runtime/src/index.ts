import { createApi } from "@steed/api";
import { ServiceError, type Store } from "@steed/db";
import {
  checkClaimReplay,
  createEngine,
  type Disbursements,
  type Ledger,
  type SavedState,
} from "@steed/engine";
import type { NetworkStatus } from "@steed/engine/desk";
import { runAgent } from "@steed/payment-agent";
import { type Receipt, receipt } from "@steed/schema";
import { createWorker } from "@steed/worker";
import type { Env, Hono } from "hono";

export function assemble<A extends Env = Env, P extends Env = Env>({
  store,
  ledger,
  payments,
  auth,
  paid,
  origins,
  queue,
  enabled = true,
  beforeExecute,
}: {
  store: Store;
  ledger: Ledger;
  payments?: Disbursements;
  auth?: Hono<A>;
  paid?: Hono<P>;
  origins?: string[];
  enabled?: boolean;
  beforeExecute?: () => Promise<void>;
  queue?: (operationId: string) => Promise<void>;
}) {
  const d = ledger.deployment;
  if (store.network !== d.network || store.epoch !== d.epoch)
    throw new Error("Ledger and database must use the same epoch");
  const { execute: run, draft, projectState } = createEngine(ledger, { clock: store.now, payments });
  // Reclaimed work reuses journaled transfers and any previously committed steps.
  // Planning a second time would spend another model allowance on the same command.
  const recover = payments
    ? createEngine(ledger, {
        clock: store.now,
        payments: { ...payments, run: (input) => runAgent(input) },
      }).execute
    : run;
  const execute: typeof run = async (context) => {
    if (!enabled) throw new ServiceError("SPONSOR_PAUSED");
    await beforeExecute?.();
    return context.resuming ? recover(context) : run(context);
  };
  const worker = createWorker({ store, execute });
  const app = createApi<SavedState, Receipt, A, P>({
    store,
    auth,
    paid,
    origins,
    draft,
    projectState,
    checkRepeat: (state, publicId) =>
      checkClaimReplay(ledger, state, publicId, () => store.getReceipt(publicId), store.now()),
    ...(queue ? { onEnqueued: queue } : { execute }),
    networkStatus: async (): Promise<NetworkStatus> => ({
      network: d.network,
      epoch: d.epoch,
      core: d.core,
      paused: !enabled || (await store.health()).paused,
      passkeys: enabled && !!auth,
      wallet: enabled && !!auth,
      rails: payments?.rails ?? [],
      now: store.now(),
    }),
    deployment: (version) => {
      if (version !== d.epoch && version !== "current") throw new ServiceError("NOT_FOUND");
      return d;
    },
    projectReceipt: (bundle, format) => {
      const parsed = receipt.parse(bundle);
      if (format === "bundle") return parsed;
      const { proof: _, ...summary } = parsed;
      return summary;
    },
  });
  return { app, worker, execute };
}
export { localPayments } from "./agent";
