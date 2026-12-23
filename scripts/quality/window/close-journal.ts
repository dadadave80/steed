// SPDX-License-Identifier: GPL-3.0-only
import { isDeepStrictEqual } from "node:util";
import {
  type Attempt,
  type Effect,
  type EffectJournal,
  type EffectState,
  ServiceError,
  type Store,
} from "@steed/db";
import { check } from "./case";
import type { Unlanded } from "./claim";

type Expiry = { decision: Unlanded; validUntil: number };
type Entry = { effect: Effect; state: EffectState; expired?: Expiry; previous?: Expiry };

// A lookup miss, a local timeout, and an RPC error never grant a new signature.
// Only the trusted relay can end a broadcast with this exact bound decision.
function expiry(result: unknown, attempt: Attempt, filingEnd: number, now: number): Expiry | undefined {
  if (!result || typeof result !== "object" || Object.keys(result).length !== 4) return;
  const { hash, reason, ledger, createdAt } = result as Unlanded;
  if (
    reason !== "EXPIRED_UNUSED_SEQUENCE" ||
    hash !== attempt.reference ||
    !/^[a-f0-9]{64}$/.test(hash) ||
    !Number.isSafeInteger(ledger) ||
    ledger <= 0 ||
    ledger > 0xffff_ffff ||
    !Number.isSafeInteger(attempt.validUntil) ||
    attempt.validUntil <= filingEnd ||
    !Number.isSafeInteger(createdAt) ||
    createdAt <= attempt.validUntil ||
    createdAt > now
  )
    return;
  return { decision: { hash, reason, ledger, createdAt }, validUntil: attempt.validUntil };
}

// Separate from the application's close operation. The directory lock serializes
// command invocations. The encrypted slot commits its send marker before I/O.
// No progress() hook: this payer must establish its own original transaction.
export function independentJournal(store: Store, id: string, source: string, filingEnd: number) {
  check(
    /^[a-f0-9]{64}$/.test(id) && Number.isSafeInteger(filingEnd) && filingEnd > 0,
    "Invalid independent close",
  );
  const box = store.cas<Entry>("window.external.attempt");
  const effects: EffectJournal = {
    async reserve(effect) {
      check(effect.source === source && effect.name === `core.${id}.close`, "Unexpected close intent");
      return box.update("only", (saved) => {
        if (saved) {
          check(isDeepStrictEqual(saved.effect, effect), "Independent close changed");
          return { op: "noop", result: saved.state };
        }
        const state: EffectState = { operationId: id, phase: "reserved" };
        return { op: "set", value: { effect, state }, result: state };
      });
    },
    async prepare(effect, attempt) {
      return box.update("only", (saved) => {
        check(
          saved?.state.phase === "reserved" && isDeepStrictEqual(saved.effect, effect),
          "Unexpected close signature",
        );
        check(attempt.reference !== saved.previous?.decision.hash, "Expired close cannot be reused");
        const state: EffectState = { operationId: id, phase: "prepared", attempt };
        return { op: "set", value: { ...saved, state }, result: state };
      });
    },
    async beginBroadcast(effect) {
      return box.update("only", (saved) => {
        check(
          saved?.state.phase === "prepared" &&
            isDeepStrictEqual(saved.effect, effect) &&
            saved.state.attempt &&
            saved.state.attempt.validUntil > store.now(),
          "Unexpected close submission",
        );
        return {
          op: "set",
          value: { ...saved, state: { ...saved.state, phase: "broadcast" } },
          result: true,
        };
      });
    },
    async settle(effect, phase, result) {
      await box.update("only", (saved) => {
        check(
          saved?.state.phase === "broadcast" &&
            saved.state.attempt &&
            isDeepStrictEqual(saved.effect, effect),
          "Unknown close",
        );
        const expired =
          phase === "rejected" ? expiry(result, saved.state.attempt, filingEnd, store.now()) : undefined;
        // Discard the signed envelope, retaining only the verified decision and its time limit.
        return {
          op: "set",
          value: { ...saved, state: { operationId: id, phase, result }, expired },
          result: undefined,
        };
      });
    },
  };
  async function current() {
    const saved = await box.get("only");
    if (saved)
      check(
        saved.effect.source === source &&
          saved.effect.name === `core.${id}.close` &&
          saved.state.operationId === id,
        "Independent close scope changed",
      );
    return saved;
  }
  return {
    effects,
    async exists() {
      return !!(await current());
    },
    async eligible() {
      const saved = await current();
      return saved?.state.phase === "rejected" && !!saved.expired && !saved.previous;
    },
    async resume(recheck: (decision: Unlanded) => Promise<void>) {
      const saved = await current();
      if (!saved) return;
      if (saved.state.phase !== "rejected") {
        if (saved.previous && (saved.state.phase === "reserved" || saved.state.phase === "prepared"))
          await recheck(saved.previous.decision);
        return saved.previous?.decision;
      }
      if (
        saved.previous ||
        !saved.expired ||
        !isDeepStrictEqual(saved.state.result, saved.expired.decision)
      )
        throw new ServiceError("PROCESSING_FAILED");
      const previous = saved.expired;
      await recheck(previous.decision);
      // No network I/O inside the transaction. Exactly one caller can retire
      // this rejection. A restart sees the previous marker in every later phase.
      await box.update("only", (active) => {
        check(isDeepStrictEqual(active, saved), "Close changed during recheck");
        return {
          op: "set",
          value: { effect: saved.effect, previous, state: { operationId: id, phase: "reserved" } },
          result: undefined,
        };
      });
      return previous.decision;
    },
  };
}
