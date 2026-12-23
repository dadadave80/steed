import type { PaymentProgress, Run } from "@steed/api/client";
import type { DeskState, PaymentView } from "@steed/engine/desk";

type WindowState = Pick<DeskState, "stage" | "revoked"> & {
  agreement: Pick<DeskState["agreement"], "claimEnd" | "workEnd">;
};

export function missionWindow(
  state:
    | (Pick<DeskState, "stage" | "revoked"> & {
        mission: Pick<NonNullable<DeskState["mission"]>, "dockSignature" | "endsAt"> | null;
      })
    | undefined,
  now: number,
) {
  const mission = state?.mission;
  const reached = !!mission?.dockSignature;
  // A revocation that confirmed after the scheduled handoff leaves its evidence claimable.
  const live = !!mission && state?.stage === "executing";
  return {
    live,
    reached,
    availableToRevoke: live && !state.revoked && now > 0 && now < mission.endsAt,
    planOnly: !!mission && !live && !reached,
  };
}

export function paymentWindow(state: WindowState | undefined, now: number) {
  const workExpired = !!state && now >= state.agreement.workEnd;
  const expired =
    !!state && state.stage !== "paid" && state.stage !== "returned" && now >= state.agreement.claimEnd;
  const ready = state?.stage === "provable" && !expired;
  const canRepair = state?.stage === "held" && !state.revoked && !workExpired;
  return { workExpired, expired, ready, canRepair };
}

export function visibleTransfers(
  payment?: Pick<PaymentView, "transfers"> | null,
  progress?: PaymentProgress,
) {
  const tickets = new Set(payment?.transfers.map((transfer) => transfer.index));
  for (const ticket of progress?.transfers ?? []) {
    if (Number.isInteger(ticket) && ticket >= 0 && ticket < 4) tickets.add(ticket);
  }
  return tickets;
}

const pendingLabels = {
  handoff: "Checking signed handoff…",
  claim: "Confirming fee claim…",
  refund: "Returning unearned funds…",
} satisfies Record<NonNullable<Run["settling"]>, string>;

export function pendingLabel(action: Run["settling"]) {
  return action ? pendingLabels[action] : null;
}

export function activityLabel(progress: PaymentProgress, count: number) {
  if (progress.status === "pending") return "Checking the last transaction";
  if (progress.status === "queued") return "Waiting for the agent";
  if (progress.action === "repair") return count === 4 ? "Updating the invoice" : "Sending stipend 04";
  if (progress.report === "confirming") return "Confirming the report charge";
  if (progress.report === "confirmed") return "Reconciling the invoice";
  if (count >= 3) return "Requesting the report";
  return count ? "Transferring stipends" : "Checking the mandate";
}
export function toolStatus(
  payment: Pick<PaymentView, "reportStatus" | "report">,
  progress?: PaymentProgress,
) {
  if (payment.reportStatus === "unresolved") return "Unresolved";
  if (payment.report) return payment.report.status === "rehearsal" ? "Unpaid rehearsal" : "Paid";
  if (progress?.report === "confirmed") return "Confirmed";
  if (progress?.report === "confirming") return "Confirming";
  return "Pending";
}
