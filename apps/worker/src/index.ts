import { type Execute, type ReceiptValidator, ServiceError, type Store } from "@steed/db";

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
    let expired = false;
    const timer = setInterval(
      () => {
        store.heartbeat(lease).catch(() => {
          expired = true;
        });
      },
      Math.max(250, Math.floor((store.leaseSeconds * 1000) / 3)),
    );
    try {
      if (job.rejectedClaim || job.rejectedClose) throw new ServiceError("PROCESSING_FAILED");
      const output = await execute(context);
      if (!expired) await store.complete(lease, output);
    } catch (error) {
      if (!expired) {
        // Do not persist a provider's exception text or expose it in public responses.
        const code = error instanceof ServiceError ? error.code : "PROCESSING_FAILED";
        try {
          await store.fail(lease, code);
        } catch (stale) {
          if (!(stale instanceof ServiceError && stale.code === "STALE_REVISION")) throw stale;
        }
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
