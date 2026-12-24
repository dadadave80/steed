import type { StartInput } from "@steed/api/client";
import type { NetworkStatus } from "@steed/engine/desk";

type Capacity = Pick<NetworkStatus, "paused" | "admission">;

export function fundingIssue(status: Capacity | undefined, kind: StartInput["kind"]) {
  if (status?.paused) return "Sponsorship is paused.";
  if (status?.admission?.[kind] !== false) return null;
  return kind === "mission"
    ? "This workspace can’t start another 100 XLM flight right now."
    : "This workspace can’t start another 44 XLM payment run right now.";
}

// Check again with the current session before an owner sees a signing prompt.
// Capacity is advisory. The server still reserves it in the enqueue transaction.
export function reviewIssue(expected: NetworkStatus, live: NetworkStatus, input: StartInput) {
  if (live.network !== expected.network || live.epoch !== expected.epoch || live.core !== expected.core)
    return "The settlement deployment changed. Reload and review the agreement again.";
  if (live.paused !== false) return "Sponsorship is unavailable. Check again before funding.";
  if (input.kind === "payments" && (!input.rail || !live.rails.includes(input.rail)))
    return "This payment method is unavailable. Select another method before funding.";
  return fundingIssue(live, input.kind);
}
