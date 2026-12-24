import {
  type Execute,
  type ExecutionResult,
  type ReceiptValidator,
  ServiceError,
  type Store,
} from "@steed/db";

export { createDeliveryApp, signDelivery } from "./delivery.ts";

export interface WorkerOptions<State, Bundle> {
  store: Store;
  execute: Execute<State, Bundle>;
  validateReceipt?: ReceiptValidator;
}

async function pause(signal: AbortSignal, ms: number) {
  if (signal.aborted) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

function staleLease(error: unknown) {
  return error instanceof ServiceError && error.code === "STALE_REVISION";
}

// Both writes check the token and deadline, then consume the lease atomically.
// Retry only the same write once. A lost commit reply can return stale on retry.
async function persist(write: () => Promise<unknown>) {
  for (let attempt = 0; ; attempt++) {
    try {
      await write();
      return;
    } catch (error) {
      if (staleLease(error)) return;
      if (error instanceof ServiceError && error.code !== "SERVICE_UNAVAILABLE") throw error;
      if (attempt) throw new ServiceError("SERVICE_UNAVAILABLE");
    }
  }
}

/** The outbox owns job identity and retries. No transaction spans external I/O. */
export function createWorker<State = unknown, Bundle = unknown>({
  store,
  execute,
  validateReceipt,
}: WorkerOptions<State, Bundle>) {
  async function runOnce(operationId?: string): Promise<boolean> {
    const job = await store.take<State>(operationId);
    if (!job) return false;
    const { context, lease } = job;
    let lost = false;
    let renewing = false;
    const timer = setInterval(
      async () => {
        if (renewing) return;
        renewing = true;
        try {
          await store.heartbeat(lease);
        } catch (error) {
          // A connection failure does not determine ownership. The next heartbeat
          // or final write must still pass the database's lease check.
          if (staleLease(error)) {
            lost = true;
            clearInterval(timer);
          }
        } finally {
          renewing = false;
        }
      },
      Math.max(250, Math.floor((store.leaseSeconds * 1000) / 3)),
    );
    try {
      let output: ExecutionResult<State, Bundle>;
      try {
        if (job.rejectedClaim || job.rejectedClose) throw new ServiceError("PROCESSING_FAILED");
        output = await execute(context);
      } catch (error) {
        const code = error instanceof ServiceError ? error.code : "PROCESSING_FAILED";
        if (!lost) await persist(() => store.fail(lease, code));
        return true;
      }
      if (lost) return true;
      try {
        await persist(() => store.complete(lease, output));
      } catch (error) {
        // Only a definitive domain rejection can turn completion into failure.
        // On an unknown database outcome leave the outbox to reconcile after expiry.
        if (!(error instanceof ServiceError) || error.code === "SERVICE_UNAVAILABLE") throw error;
        await persist(() => store.fail(lease, error.code));
      }
    } finally {
      clearInterval(timer);
    }
    return true;
  }

  async function drain(limit = 20): Promise<number> {
    let processed = 0;
    while (processed < limit && (await runOnce())) processed++;
    return processed;
  }

  /** Retention and receipt recovery need neither a network connection nor a job lease. */
  async function maintain(signal: AbortSignal, onFailure?: () => void): Promise<void> {
    while (!signal.aborted) {
      try {
        const removed = await store.purge();
        if (signal.aborted) return;
        const page = store.saturated()
          ? null
          : await store.recoverReceipts({ validate: validateReceipt });
        if (page?.conflicts)
          console.warn("Steed receipt recovery left conflicting records untouched", page.conflicts);
        await pause(signal, removed > 0 || page?.more ? 1000 : 60_000);
      } catch {
        onFailure?.();
        await pause(signal, 10_000);
      }
    }
  }

  /** A maintenance failure must never prevent due work from being leased. */
  async function poll(signal: AbortSignal, pauseMs = 500, onFailure?: () => void): Promise<void> {
    const cleanup = maintain(signal, onFailure);
    while (!signal.aborted) {
      try {
        if (await runOnce()) continue;
      } catch {
        onFailure?.();
      }
      await pause(signal, pauseMs);
    }
    await cleanup;
  }

  return { runOnce, drain, poll, maintain };
}

export type Worker = ReturnType<typeof createWorker>;
