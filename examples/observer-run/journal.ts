// SPDX-License-Identifier: GPL-3.0-only
import {
  type Actor,
  type EffectJournal,
  type ExecutionContext,
  ServiceError,
  type Store,
} from "@steed/db";
import {
  createObserverPlan,
  type MixedProgram,
  type Observation,
  type ObserverPlan,
} from "@steed/observer";
import type { TestnetRelease } from "@steed/provision";
import type { ProofBundle } from "@steed/schema";
import type { State } from "./receipt";

export type Command = "initial" | "repair" | "close" | "status";
export type Step =
  | { kind: "fund" }
  | { kind: "pay"; index: number }
  | { kind: "unrelated" }
  | { kind: "observe"; snapshot: Observation }
  | { kind: "claim"; bundle: ProofBundle }
  | { kind: "close" };
export type Slot = { actor: Actor; plan: ObserverPlan; mixed?: MixedProgram };
export type Intent = { key: string; command: Command; step: Step };

// Once a transaction may have reached Stellar, recovery can only read that same
// operation and hash. A "close" command cannot acquire a fresh payment authorization.
function reconcileOnly(ctx: ExecutionContext<State>, name: string): EffectJournal {
  const journal = ctx.effects;
  const blocked = async (): Promise<never> => {
    throw new ServiceError("PENDING_CHAIN");
  };
  return {
    async reserve(effect) {
      if (effect.name !== name) return blocked();
      const state = await journal.reserve(effect);
      if (
        state.operationId !== ctx.operationId ||
        (state.phase !== "broadcast" && state.phase !== "confirmed")
      )
        return blocked();
      return state;
    },
    prepare: blocked,
    beginBroadcast: blocked,
    settle: (effect, phase, result) =>
      effect.name === name ? journal.settle(effect, phase, result) : blocked(),
  };
}

export async function journal(
  store: Store,
  release: TestnetRelease,
  run: string,
  command: Command,
  mixed = false,
) {
  if (!/^[a-z0-9][a-z0-9_-]{0,39}$/.test(run)) throw new ServiceError("BAD_REQUEST");
  const slots = store.cas<Slot>("observer.cli.slots.v1");
  const intents = store.cas<Intent>("observer.cli.intent.v1");
  const { deployment, authorities } = release;
  if (deployment.epoch !== store.epoch || store.network !== "testnet")
    throw new ServiceError("WRONG_NETWORK");
  let slot = await slots.get(run);
  if (!slot) {
    if (command !== "initial") throw new ServiceError("NOT_FOUND");
    const plan = createObserverPlan(deployment, authorities.recipients);
    const { actor } = await store.createSession();
    slot = {
      actor,
      plan,
      ...(mixed ? { mixed: { reportBuyer: release.accounts.reportBuyer.publicKey() } } : {}),
    };
    await slots.put(run, slot);
  }
  const { actor, plan } = slot;
  if (
    Boolean(slot.mixed) !== mixed ||
    (slot.mixed && slot.mixed.reportBuyer !== release.accounts.reportBuyer.publicKey()) ||
    plan.funding.plan.source !== "observer" ||
    plan.recipients.length !== 4 ||
    !plan.recipients.every((addr, i) => authorities.recipients[i] === addr)
  )
    throw new ServiceError("SOURCE_MISMATCH");

  async function current() {
    // A failed unsent start may leave a retired row. Only one funded run can own this slot.
    const live = (await store.listRuns<State>(actor)).filter((s) => s.state || !s.terminal);
    if (live.length > 1) throw new ServiceError("OPERATION_PENDING");
    const [saved] = live;
    const state = saved?.state ?? null;
    const version = saved?.revision ?? 0;
    const key = `${plan.id}:${version}`;
    return {
      state,
      version,
      key,
      runId: saved?.runId,
      pending: await intents.get(key),
    };
  }

  // Every operation contains exactly one external effect. The encrypted intent (including
  // a randomized Groth16 proof) is committed before the lease can reserve a signing source.
  async function execute(
    entry: Awaited<ReturnType<typeof current>>,
    step: Step,
    submit: (context: ExecutionContext<State>, step: Step, sent: boolean) => Promise<State>,
  ) {
    const { key, version, runId, pending } = entry;
    if (!pending) await intents.put(key, { step, command, key: crypto.randomUUID() });
    const intent = await intents.get(key);
    if (!intent) throw new ServiceError("PROCESSING_FAILED");
    const operation = await store.enqueue(
      actor,
      intent.step.kind === "fund"
        ? { kind: "start", input: { kind: "payments" }, key: intent.key }
        : {
            runId,
            key: intent.key,
            expectedRevision: version,
            input: {},
            kind:
              intent.step.kind === "close" ? "close" : intent.command === "repair" ? "repair" : "finish",
          },
    );
    if (operation.status === "failed") {
      await intents.delete(key);
      throw new ServiceError(operation.error?.code ?? "PROCESSING_FAILED");
    }
    const leased = await store.take<State>(operation.operationId);
    if (!leased) throw new ServiceError("PENDING_CHAIN");
    const { lease, context } = leased;
    const timer = setInterval(() => {
      void store.heartbeat(lease).catch(() => {});
    }, 10000);
    try {
      const prior = await context.effects.progress!();
      if (prior.length > 1) throw new ServiceError("PENDING_CHAIN");
      const sent = prior.find((item) => item.phase === "broadcast" || item.phase === "confirmed");
      if (!sent && intent.command !== command) throw new ServiceError("EXPIRED");
      const guarded = sent ? { ...context, effects: reconcileOnly(context, sent.name) } : context;
      const state = await submit(guarded, intent.step, Boolean(sent));
      const r = state.receipts.at(-1);
      await store.complete(lease, {
        state,
        terminal: r?.fees.held === "0",
        receipt:
          r && r.revision > (context.current?.receipts.length ?? 0)
            ? { publicId: r.publicId, bundle: r }
            : undefined,
      });
    } catch (error) {
      const progress = await context.effects.progress!();
      const sent = progress.some((item) => item.phase === "broadcast" || item.phase === "confirmed");
      const failure = await store.fail(lease, sent ? "PENDING_CHAIN" : "PROCESSING_FAILED");
      if (failure.status === "failed") {
        const expired = error instanceof ServiceError && error.code === "EXPIRED";
        if (intent.step.kind === "claim" && !expired && !progress.some((p) => p.phase === "rejected")) {
          // Keep the randomized proof even if a simulation failed before signing.
          await intents.put(key, { ...intent, key: crypto.randomUUID() });
        } else await intents.delete(key);
        // A never-sent preparation cannot prevent a late filing or a permissionless close.
        if (expired && pending && version > 0) return;
      }
      throw error;
    } finally {
      clearInterval(timer);
    }
  }
  return { plan, current, execute, program: slot.mixed };
}
