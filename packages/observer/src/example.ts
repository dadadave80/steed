import type { Action } from "@steed/chain";
import { type EffectJournal, ServiceError } from "@steed/db";
import { type ProofBundle as GeneratedBundle, type ProofRequest, proofInputs } from "@steed/prover";
import { type ProofBundle, proofBundle } from "@steed/schema";
import type { createClassicPayer, createObserver, ObserverPlan, PaymentReference } from "./index.ts";

export interface ObserverPhase {
  phase: "initial" | "repair";
  plan: ObserverPlan;
  payer: ReturnType<typeof createClassicPayer>;
  observer: ReturnType<typeof createObserver>;
  effects: EffectJournal;
  /** Idempotent, privately authorized contract adapter. Resolve only after ledger confirmation. */
  submit: (action: Action) => Promise<unknown>;
  previous?: readonly PaymentReference[];
  judgeApproved?: boolean;
  /** Opt in before funding. Repair reuses the unrelated hash, never a new authorization. */
  mixed?: { approved: true } | { previous: PaymentReference };
}

/** Keep plan and returned facts private. Reuse one plan and journal across both phases. */
export async function collectObserverPhase(input: ObserverPhase) {
  const { plan, payer, observer, effects, previous, phase, submit, judgeApproved } = input;
  const repair = phase === "repair";
  const { mixed } = input;
  if (
    Boolean(mixed) !== Boolean(payer.program) ||
    payer.program?.reportBuyer !== observer.program?.reportBuyer ||
    (payer.program && plan.recipients.includes(payer.program.reportBuyer))
  )
    throw new ServiceError("SOURCE_MISMATCH");
  let unrelated: PaymentReference | undefined;
  if (repair) {
    if (
      !judgeApproved ||
      previous?.length !== 3 ||
      previous.some((r, i) => r.index !== i || r.operationIndex !== 0) ||
      new Set(previous.map((r) => r.hash)).size !== 3
    )
      throw new ServiceError("NOT_AUTHORIZED");
    if (mixed) {
      if (!("previous" in mixed) || "approved" in mixed) throw new ServiceError("NOT_AUTHORIZED");
      unrelated = mixed.previous;
    }
    await payer.verifyPrior(plan, previous, unrelated);
  } else {
    if (phase !== "initial" || previous?.length) throw new ServiceError("BAD_REQUEST");
    if (mixed && (!("approved" in mixed) || mixed.approved !== true || "previous" in mixed))
      throw new ServiceError("NOT_AUTHORIZED");
    await submit(plan.funding);
  }
  const references = [...(previous ?? [])];
  for (let index = references.length; index < (repair ? 4 : 3); index++) {
    if (mixed && index === 2) unrelated = await payer.payUnrelated({ plan, effects, approved: true });
    references.push(await payer.pay({ plan, index, effects, judgeApproved }));
  }
  const observation = await observer.observe({
    plan,
    references: unrelated ? [...references, unrelated] : references,
  });
  if (observation.revision !== (repair ? 2 : 1)) throw new ServiceError("STALE_REVISION");
  await submit(observation.action);
  return { references, observation, ...(unrelated ? { unrelated } : {}) };
}

/** The second proof covers the cumulative observations. Only the earned delta is released. */
export async function runObserverPhase(
  input: ObserverPhase & { prove: (request: ProofRequest) => Promise<ProofBundle | GeneratedBundle> },
) {
  const phase = await collectObserverPhase(input);
  const { observation } = phase;
  const request = { context: observation.context, witness: observation.witness };
  const expected = proofInputs(request).publicSignals;
  const bundle = proofBundle.parse(await input.prove(request));
  if (bundle.policy !== "payments" || bundle.publicSignals.some((s, i) => s !== expected[i]))
    throw new ServiceError("INVALID_PROOF");
  await input.submit({ method: "claim", id: input.plan.id, prior: observation.revision - 1, bundle });
  return { ...phase, bundle };
}
