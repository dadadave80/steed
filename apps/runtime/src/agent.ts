import type { Disbursements } from "@steed/engine";
import { rehearsalReceipt } from "@steed/paid-service";
import { checkScope, type Planner, runAgent } from "@steed/payment-agent";
export function localPayments(planner?: Planner): Disbursements {
  return {
    rails: ["x402", "mpp"],
    run: (input) => runAgent({ ...input, planner }),
    deny: checkScope,
    buy: async ({ rail }) => rehearsalReceipt(rail),
  };
}
