import { ServiceError } from "@steed/db";
import { type Mandate, mandate, TERMS } from "@steed/schema";
import { validTicket } from "./assessment.ts";

export type Phase = "finish" | "repair";
export interface SpendingPolicy {
  phase: Phase;
  /** Reconstruct from funded terms. No field here comes from the model. */
  mandate: Mandate;
  confirmed: readonly number[];
  pending?: readonly number[];
  revoked: boolean;
  judgeApproved?: boolean;
}

export function limits(policy: SpendingPolicy, now: number) {
  const parsed = mandate.safeParse(policy.mandate);
  if (
    !parsed.success ||
    new Set(parsed.data.ticketCommitments).size !== TERMS.count ||
    BigInt(parsed.data.maxToolStroops) > TERMS.maxTool
  )
    throw new ServiceError("NOT_AUTHORIZED");
  if (policy.revoked) throw new ServiceError("REVOKED");
  if (!Number.isSafeInteger(now) || now < 0 || now >= parsed.data.expiresAt)
    throw new ServiceError("EXPIRED");
  if (policy.pending?.length) throw new ServiceError("PENDING_CHAIN");
  // The executor only issues the next ticket in the confirmed prefix. A gap requires reconciliation.
  if (
    policy.confirmed.length > TERMS.count ||
    policy.confirmed.some((ticket, index) => !validTicket(ticket) || ticket !== index)
  )
    throw new ServiceError("UNTRUSTED_EVIDENCE");
  if (policy.phase === "repair") {
    if (!policy.judgeApproved) throw new ServiceError("NOT_AUTHORIZED");
    if (policy.confirmed.length < 3) throw new ServiceError("EVIDENCE_INCOMPLETE");
  } else if (policy.phase !== "finish" || policy.confirmed.length > 3)
    throw new ServiceError("ALREADY_APPLIED");
  return parsed.data;
}

export interface TransferIntent {
  ticket: number;
  commitment: string;
  amountStroops: bigint;
}

/** The chain adapter must recompute this commitment from the actual destination, job and nonce. */
export function authorizeTransfer(policy: SpendingPolicy, intent: TransferIntent, now: number): void {
  const plan = limits(policy, now);
  const budget = BigInt(plan.transferStroops) * BigInt(plan.quantity);
  const spent = BigInt(plan.transferStroops) * BigInt(policy.confirmed.length);
  if (intent.amountStroops !== TERMS.beneficiary || spent + intent.amountStroops > budget)
    throw new ServiceError("LIMIT_EXCEEDED");
  if (!validTicket(intent.ticket) || plan.ticketCommitments[intent.ticket] !== intent.commitment)
    throw new ServiceError("NOT_AUTHORIZED");
  if (policy.confirmed.includes(intent.ticket)) throw new ServiceError("ALREADY_APPLIED");
  if (intent.ticket !== policy.confirmed.length || (intent.ticket === 3) !== (policy.phase === "repair"))
    throw new ServiceError("NOT_AUTHORIZED");
}

/** A harmless policy probe, evaluated through the same decision as a real transfer. */
export function checkScope(plan: Mandate) {
  try {
    authorizeTransfer(
      { phase: "finish", mandate: plan, confirmed: [], revoked: false },
      { ticket: 0, commitment: plan.ticketCommitments[0] ?? "", amountStroops: TERMS.beneficiary + 1n },
      0,
    );
  } catch (error) {
    if (error instanceof ServiceError && error.code === "LIMIT_EXCEEDED") {
      return {
        allowed: false,
        code: error.code,
        detail: "Denied 10.0000001 XLM. The per-payment limit is 10 XLM. No signature was requested.",
      } as const;
    }
    throw error;
  }
  throw new Error("The spending policy accepted an over-limit payment");
}
