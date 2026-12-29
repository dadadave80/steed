import { type ApiOptions, createApi } from "@steed/api";
import { type FundingRoute, ServiceError, type Store } from "@steed/db";
import {
  checkClaimReplay,
  createEngine,
  type Disbursements,
  derive,
  type Ledger,
  type SavedState,
} from "@steed/engine";
import type { NetworkStatus } from "@steed/engine/desk";
import { runAgent } from "@steed/payment-agent";
import { type Receipt, receipt } from "@steed/schema";
import { createWorker } from "@steed/worker";
import type { Env, Hono } from "hono";
import { matchesFundingRoute } from "./config";

export function assemble<A extends Env = Env, P extends Env = Env>({
  store,
  ledger,
  fundingRoute,
  payments,
  auth,
  paid,
  origins,
  queue,
  enabled = true,
  beforeExecute,
  mount,
  shared,
  unfinishedAccounts,
}: {
  store: Store;
  ledger: Ledger;
  fundingRoute?: FundingRoute;
  payments?: Disbursements;
  auth?: Hono<A>;
  paid?: Hono<P>;
  origins?: string[];
  enabled?: boolean;
  beforeExecute?: () => Promise<void>;
  queue?: (operationId: string) => Promise<void>;
} & Pick<ApiOptions, "mount" | "shared" | "unfinishedAccounts">) {
  const d = ledger.deployment;
  if (store.network !== d.network || store.epoch !== d.epoch)
    throw new Error("Ledger and database must use the same epoch");
  const configured = fundingRoute
    ? Object.freeze({
        address: fundingRoute.address,
        wasmHash: fundingRoute.wasmHash,
        policyHash: fundingRoute.policyHash,
      })
    : undefined;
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
    const start = d.network === "testnet" && context.kind === "start";
    if (start && !matchesFundingRoute(context.fundingRoute, configured)) {
      // During a rollout, a matching worker may still lease a fresh start on retry.
      // Already sent effects need the ledger's reconciliation-only path on the original route.
      const prior = context.resuming ? await context.effects.progress?.() : undefined;
      if (!prior?.some(({ phase }) => phase === "broadcast" || phase === "confirmed")) {
        throw new ServiceError("SERVICE_UNAVAILABLE");
      }
    }
    await beforeExecute?.();
    try {
      return await (context.resuming ? recover(context) : run(context));
    } catch (error) {
      if (
        start &&
        context.fundingRoute &&
        error instanceof ServiceError &&
        error.code === "ARTIFACT_MISMATCH"
      ) {
        throw new ServiceError("SPONSOR_PAUSED");
      }
      throw error;
    }
  };
  const worker = createWorker({
    store,
    execute,
    // Legacy backfill only accepts the same public schema, deployment and opaque IDs
    // issued by this service. No request body or network lookup enters maintenance.
    validateReceipt(bundle, publicId) {
      const r = receipt.parse(bundle);
      const a = r.agreement;
      const id = (revision: number) =>
        derive(ledger.authorities.secret, "receipt", d.epoch, a.id, String(revision)).slice(0, 38);
      return (
        a.network === d.network &&
        a.epoch === d.epoch &&
        a.core === d.core &&
        a.sponsor === d.sponsor &&
        a.payee === d.payee &&
        a.asset === d.asset &&
        a.verifier === d[a.kind].verifier &&
        r.keyHash === d[a.kind].keyHash &&
        r.publicId === publicId &&
        r.publicId === id(r.revision) &&
        r.previous === (r.revision === 1 ? null : id(r.revision - 1))
      );
    },
  });
  const app = createApi<SavedState, Receipt, A, P>({
    store,
    fundingRoute: configured,
    auth,
    paid,
    mount,
    shared,
    unfinishedAccounts,
    origins,
    draft,
    projectState,
    checkRepeat: (state, publicId) =>
      checkClaimReplay(ledger, state, publicId, () => store.getReceipt(publicId), store.now()),
    ...(queue ? { onEnqueued: queue } : { execute }),
    writesPaused: !enabled,
    networkStatus: async (actor): Promise<NetworkStatus> => {
      const health = enabled
        ? await store.health(d.network === "testnet" ? { admissionFor: actor ?? null } : undefined)
        : null;
      return {
        network: d.network,
        ...(d.network === "testnet"
          ? {
              fundingRoute: configured ?? null,
              admission: health?.admission ?? { mission: false, payments: false },
            }
          : {}),
        epoch: d.epoch,
        core: d.core,
        paused: !health?.available || health.paused,
        ...(d.network === "testnet" && health?.available && health.paused
          ? { admissionPausedOnly: true }
          : {}),
        passkeys: !!health?.available && !!auth,
        wallet: !!health?.available && !!auth,
        rails: payments?.rails ?? [],
        now: store.now(),
      };
    },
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
