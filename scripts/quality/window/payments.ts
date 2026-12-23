// SPDX-License-Identifier: GPL-3.0-only
import { createApi } from "@steed/api";
import type { Store } from "@steed/db";
import { type Disbursements, derive } from "@steed/engine";
import { createPaidService, type Rail } from "@steed/paid-service";
import { checkScope, runAgent } from "@steed/payment-agent";
import type { TestnetRelease } from "@steed/provision";
import { selectPlanner } from "../../../apps/runtime/src/guard";

type ReportVisit = {
  status: number;
  challenge: boolean;
  authorized: boolean;
  dropped: boolean;
  count?: number;
  hash?: string;
};
export function visits(store: Store) {
  return store.cas<ReportVisit[]>("window.report");
}

/** Observe only the HTTP status, header presence and already-public charge hash. */
export function measurePayments(store: Store, release: TestnetRelease, rail: Rail, apple: boolean) {
  const { accounts, authorities } = release;
  const logs = visits(store);
  const origin = "https://localhost";
  let send: (req: Request) => Promise<Response>;
  const service = createPaidService({
    store,
    origin,
    buyer: accounts.reportBuyer,
    seller: accounts.reportSeller.publicKey(),
    mppFeePayer: accounts.mppPayer,
    secret: Buffer.from(derive(authorities.secret, "window.report", store.epoch, rail), "hex"),
    async transport(req) {
      const response = await send(req);
      const row: ReportVisit = {
        status: response.status,
        authorized: req.headers.has(rail === "x402" ? "payment-signature" : "authorization"),
        challenge:
          response.status === 402 &&
          response.headers.has(rail === "x402" ? "payment-required" : "www-authenticate"),
        dropped: false,
      };
      if (response.ok) {
        const data = (await response.clone().json()) as {
          assessment: { qualified: number };
          receipt: { hash: string };
        };
        if (!/^[a-f0-9]{64}$/.test(data.receipt.hash) || ![3, 4].includes(data.assessment.qualified))
          throw Error();
        row.hash = data.receipt.hash;
        row.count = data.assessment.qualified;
      }
      const drop = await logs.update("http", (rows) => {
        // Drop one successful x402 response, after the seller has persisted the debit.
        row.dropped = rail === "x402" && row.authorized && response.ok && !rows?.some((r) => r.dropped);
        return { op: "set", value: [...(rows ?? []), row], result: row.dropped };
      });
      if (drop) throw Error("Simulated response loss");
      return response;
    },
  });
  const api = createApi({ store, paid: service.router, origins: [origin] });
  send = async (req) => api.fetch(req);
  const device = selectPlanner(store, { writing: true, apple });
  const payments: Disbursements = {
    rails: [rail],
    deny: checkScope,
    run: async (input) => {
      // Let the first action use the real local model, then simulate provider loss.
      let offered = false;
      return runAgent({
        ...input,
        planner: device
          ? async (view, signal) => {
              if (offered) return null;
              offered = true;
              return device(view, signal);
            }
          : undefined,
      });
    },
    reportExpiry: service.reportExpiry,
    buy: async (request) => {
      const result = await service.buy(request);
      // A second read of the same entitlement must reuse the exact original debit.
      const duplicate = await service.buy(request);
      if (duplicate.hash !== result.hash || duplicate.chargedStroops !== result.chargedStroops)
        throw Error();
      return result;
    },
  };
  return payments;
}
