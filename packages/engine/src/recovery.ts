import {
  type EffectJournal,
  type EffectProgress,
  type ExecutionContext,
  type ReportExpiry,
  reportWindowElapsed,
  ServiceError,
} from "@steed/db";
import { reconcile } from "@steed/payment-agent/assessment";
import type { AgentRun, Disbursements } from "./actions";
import type { Rail, Step } from "./desk";

/** Reopening a lease grants authority to reconcile a sent effect, never to submit a replacement. */
export async function priorWork(ctx: ExecutionContext) {
  const journal = ctx.effects;
  if (!ctx.resuming || !journal.progress) return;
  const records = await journal.progress();
  const live = new Map<string, EffectProgress>();
  const unused: string[] = [];
  for (const row of records) {
    if (row.phase === "broadcast" || row.phase === "confirmed") live.set(row.name, row);
    if (row.phase === "reserved" || row.phase === "prepared") unused.push(row.name);
  }
  const expired = async (): Promise<never> => {
    throw new ServiceError("EXPIRED");
  };
  const effects: EffectJournal = {
    async reserve(effect) {
      if (!live.has(effect.name)) throw new ServiceError("EXPIRED");
      // The real journal still checks source, fingerprint, lease and operation identity.
      const state = await journal.reserve(effect);
      if (
        state.operationId !== ctx.operationId ||
        (state.phase !== "broadcast" && state.phase !== "confirmed")
      )
        throw new ServiceError("PENDING_CHAIN");
      return state;
    },
    prepare: expired,
    beginBroadcast: expired,
    async settle(effect, phase, result) {
      if (live.get(effect.name)?.phase !== "broadcast") throw new ServiceError("NOT_AUTHORIZED");
      await journal.settle(effect, phase, result);
    },
  };
  return { live, unused, effects };
}
export type PriorWork = NonNullable<Awaited<ReturnType<typeof priorWork>>>;

export const ticketEffect = (id: string, index: number) => `core.${id}.pay_once.${index}`;
export const reportEffect = "report.v1";

/** Give the paid-service adapter a read of this one historical credential, never signing,
 * settlement or a grant to reserve a second effect. Bind its response to the same attempt. */
export async function expiredReport(
  check: NonNullable<Disbursements["reportExpiry"]>,
  work: PriorWork,
  caseId: string,
  rail: Rail,
  deadline: number,
  clock: () => number,
): Promise<ReportExpiry> {
  let original: { reference: string; validUntil: number } | undefined;
  const observed = await check({
    caseId,
    rail,
    effects: {
      async reserve(effect) {
        if (effect.name !== reportEffect) throw new ServiceError("NOT_AUTHORIZED");
        const state = await work.effects.reserve(effect);
        if (state.phase !== "broadcast" || !state.attempt) throw new ServiceError("PENDING_CHAIN");
        const { reference, validUntil } = state.attempt;
        original = { reference, validUntil };
        return state;
      },
    },
  });
  if (
    !original ||
    original.reference !== observed.reference ||
    original.validUntil !== observed.validUntil ||
    !reportWindowElapsed(observed, deadline, clock())
  )
    throw new ServiceError("PENDING_CHAIN");
  return observed;
}

/** Rebuild private evidence from the contiguous, verified prefix. No planner or new service charge. */
export async function restorePayments(
  work: PriorWork,
  id: string,
  input: AgentRun,
  filingClosed: boolean,
) {
  const confirmed = [...input.confirmed];
  const pending = new Set(work.live.keys());
  const goal = input.phase === "repair" ? 4 : 3;
  for (let i = confirmed.length; i < goal; i++) {
    if (!pending.delete(ticketEffect(id, i))) break;
    await input.dispatch(i);
    confirmed.push(i);
  }
  const report = pending.delete(reportEffect);
  if (pending.size || (report && confirmed.length !== goal)) throw new ServiceError("PENDING_CHAIN");
  if (confirmed.length === input.confirmed.length) throw new ServiceError("EXPIRED");
  if (report) await input.report(confirmed);
  const count = confirmed.length;
  const detail = filingClosed
    ? "Filing closed. Unused funds are due back to the sponsor."
    : "The confirmed work is ready to prove.";
  const steps: Step[] = [
    {
      action: filingClosed ? "inspect" : "prepare-proof",
      mode: "Deterministic fallback",
      detail: `Recovered ${count} confirmed payment${count === 1 ? "" : "s"}. ${detail}`,
    },
  ];
  return { confirmed, steps, assessment: reconcile(confirmed) };
}
