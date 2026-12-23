import { type Execute, ServiceError, type Store } from "@steed/db";

export { createDeliveryApp, signDelivery } from "./delivery.ts";

export interface WorkerOptions<State, Bundle> {
  store: Store;
  execute: Execute<State, Bundle>;
}

/** The outbox owns job identity and retries. No transaction spans external I/O. */
export function createWorker<State = unknown, Bundle = unknown>({
  store,
  execute,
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

  /** For a standalone local worker. Hosted processes use one authenticated delivery at a time. */
  async function poll(signal: AbortSignal, pauseMs = 500, onFailure?: () => void): Promise<void> {
    let purgeAt = 0;
    while (!signal.aborted) {
      try {
        if (purgeAt <= store.now()) {
          await store.purge();
          purgeAt = store.now() + 3600;
        }
        if (await runOnce()) continue;
      } catch {
        onFailure?.();
      }
      await Bun.sleep(pauseMs);
    }
  }

  return { runOnce, drain, poll };
}

export type Worker = ReturnType<typeof createWorker>;
