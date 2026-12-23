import { ServiceError } from "@steed/db";
import { TERMS } from "@steed/schema";
import { type Assessment, reconcile } from "./assessment.ts";
import { type Action, type Mode, type Planner, selectAction } from "./planner.ts";
import { authorizeTransfer, limits, type SpendingPolicy } from "./policy.ts";

export { type Assessment, invoice, reconcile } from "./assessment.ts";
export {
  type Action,
  createGatewayPlanner,
  createLocalPlanner,
  type Mode,
  type Planner,
  type PlannerView,
} from "./planner.ts";
export { authorizeTransfer, checkScope, type SpendingPolicy, type TransferIntent } from "./policy.ts";

export interface AgentStep {
  action: Action;
  ticket?: number;
  mode: Mode;
  detail: string;
}
export interface AgentOptions extends SpendingPolicy {
  now: () => number;
  planner?: Planner;
  timeoutMs?: number;
  /** Resolve only after confirmation. An unresolved journal entry must throw PENDING_CHAIN. */
  dispatch: (index: number) => Promise<void>;
  /** Obtain the case report or reuse the original entitlement. */
  report: (confirmed: number[]) => Promise<void>;
  onStep?: (step: AgentStep) => void | Promise<void>;
}
export interface AgentResult {
  steps: AgentStep[];
  confirmed: number[];
  assessment: Assessment;
}

export async function runAgent(options: AgentOptions): Promise<AgentResult> {
  const timeoutMs = options.timeoutMs ?? 2500;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 10000)
    throw new ServiceError("BAD_REQUEST");
  const confirmed = [...options.confirmed];
  const plan = limits(options, options.now());
  // The required report is part of the same mandate. Reject an underfunded case before dispatch.
  if (BigInt(plan.maxToolStroops) < TERMS.maxTool) throw new ServiceError("LIMIT_EXCEEDED");
  const policy = { ...options, mandate: plan, confirmed };
  let planner = options.planner;
  const steps: AgentStep[] = [];
  const goal = options.phase === "finish" ? 3 : 4;
  let inspected = false,
    reported = false,
    proposed = false;
  while (true) {
    const eligible: Action[] = [];
    if (confirmed.length < goal) eligible.push("dispatch");
    else {
      if (!reported) eligible.push("report");
      if (!inspected) eligible.push("inspect");
      if (reported && inspected)
        eligible.push(goal === 3 && !proposed ? "propose-repair" : "prepare-proof");
    }
    const { mode, action } = await selectAction(
      planner,
      {
        step: crypto.randomUUID(),
        confirmedCount: confirmed.length,
        remainingStroops: (BigInt(plan.quantity - confirmed.length) * TERMS.beneficiary).toString(),
        toolLimitStroops: plan.maxToolStroops,
        actions: eligible.map((action) => ({ action, id: crypto.randomUUID() })),
      },
      timeoutMs,
    );
    if (mode === "Deterministic fallback") planner = undefined;
    let step: AgentStep;
    switch (action) {
      case "dispatch": {
        const ticket = confirmed.length;
        authorizeTransfer(
          policy,
          { ticket, commitment: plan.ticketCommitments[ticket] ?? "", amountStroops: TERMS.beneficiary },
          options.now(),
        );
        await options.dispatch(ticket);
        confirmed.push(ticket);
        step = {
          mode,
          action,
          ticket,
          detail: `Payment 0${ticket + 1} completed within the 10 XLM limit.`,
        };
        break;
      }
      case "report": {
        limits(policy, options.now());
        await options.report([...confirmed]);
        reported = true;
        step = {
          mode,
          action,
          detail:
            goal === 3
              ? "Retrieved the reconciliation report."
              : "Refreshed the report under the original case.",
        };
        break;
      }
      case "inspect": {
        inspected = true;
        const discrepancy = reconcile(confirmed);
        step = {
          mode,
          action,
          detail: discrepancy.duplicateRows.length
            ? "Rows 03 and 04 both refer to payment 03."
            : "All four rows match distinct payments.",
        };
        break;
      }
      case "propose-repair":
        proposed = true;
        step = { mode, action, detail: "Payment 04 is missing. Awaiting approval to resume." };
        break;
      case "prepare-proof":
        step = { mode, action, detail: `Ready to prove ${confirmed.length} distinct payments.` };
        break;
    }
    steps.push(step);
    await options.onStep?.({ ...step });
    if (action === "prepare-proof") return { steps, confirmed, assessment: reconcile(confirmed) };
  }
}
