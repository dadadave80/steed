import { AccountError } from "@steed/accounts/protocol";
import type { LastSent, Sponsor } from "@steed/auth-service";
import { ServiceError, type Store } from "@steed/db";
import { createGatewayPlanner, createLocalPlanner, type Planner } from "@steed/payment-agent";
import { signDelivery } from "@steed/worker";
import { applePlanner } from "./apple";
import type { RuntimeConfig } from "./config";

export function gatewayBudget(store: Pick<Store, "cas">, limit: number) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000)
    throw new RangeError("Invalid planner allowance");
  const quota = store.cas<number>("planner.allowance.v1");
  return () =>
    quota.update<boolean>("requests", (n) => {
      const used = n ?? 0;
      if (!Number.isSafeInteger(used) || used < 0 || used >= limit) return { op: "noop", result: false };
      return { op: "set", value: used + 1, result: true };
    });
}
export function selectPlanner(
  store: Store,
  config: Pick<RuntimeConfig, "writing" | "gateway" | "localModel" | "apple">,
): Planner | undefined {
  if (!config.writing) return;
  if (config.apple) return applePlanner();
  if (config.gateway) {
    const { model, key, limit } = config.gateway;
    return createGatewayPlanner({ model, apiKey: key, allowRequest: gatewayBudget(store, limit) });
  }
  if (config.localModel)
    return createLocalPlanner({ origin: "http://127.0.0.1:11434", model: config.localModel });
}
/** What the fee payer sent last, beside its lock: every API replica knows it, also after a restart. */
export function lastSent(store: Pick<Store, "cas">, payer: string) {
  const sent = store.cas<LastSent>("account.payer.sent.v1");
  return { get: () => sent.get(payer), put: (last: LastSent) => sent.put(payer, last) };
}
// Credential registration has its own fee payer. Share its sequence lock between API replicas.
export function serializedSponsor(
  store: Store,
  payer: string,
  sponsor: Sponsor,
  /** Milliseconds to wait for the turn. */
  patience = 20_000,
): Sponsor {
  const leases = store.cas<{ token: string; until: number }>("account.payer.v1");
  return async (request) => {
    // The old demos' pause stops nobody here. The auth router has already counted this change against the passkeys'
    // own daily limits, and the runtime builds no sponsor at all while Testnet writes are disabled.
    if (!(await store.health()).available) throw new ServiceError("SERVICE_UNAVAILABLE");
    const token = crypto.randomUUID();
    const take = () =>
      leases.update<boolean>(payer, (prior) => {
        const now = store.now();
        return prior && prior.until > now
          ? { op: "noop", result: false }
          : { op: "set", value: { token, until: now + 160 }, result: true };
      });
    const until = performance.now() + patience;
    while (!(await take())) {
      if (performance.now() >= until) throw new AccountError("BUSY");
      await Bun.sleep(500);
    }
    try {
      return await sponsor(request);
    } finally {
      await leases.update<void>(payer, (entry) => ({
        op: entry?.token === token ? "delete" : "noop",
        result: undefined,
      }));
    }
  };
}
export function healthGuard(check: () => Promise<unknown>, now: () => number, seconds = 30) {
  let inflight: Promise<void> | null = null;
  let goodUntil = 0;
  return async () => {
    if (now() < goodUntil) return;
    if (!inflight)
      inflight = Promise.resolve()
        .then(check)
        .then(() => {
          goodUntil = now() + seconds;
        })
        .catch(() => {
          throw new ServiceError("SERVICE_UNAVAILABLE");
        })
        .finally(() => {
          inflight = null;
        });
    await inflight;
  };
}
export function sendDelivery(
  url: URL,
  store: Pick<Store, "epoch" | "now">,
  secret: Uint8Array,
  send: (request: Request) => Promise<Response> = fetch,
) {
  return async (operationId: string) => {
    const init = signDelivery(operationId, store.epoch, secret, store.now());
    const response = await send(
      new Request(url, { ...init, redirect: "error", signal: AbortSignal.timeout(175_000) }),
    );
    if (!response.ok) throw new ServiceError("SERVICE_UNAVAILABLE");
    const result = (await response.json()) as { processed?: unknown };
    if (typeof result.processed !== "boolean") throw new ServiceError("SERVICE_UNAVAILABLE");
  };
}
