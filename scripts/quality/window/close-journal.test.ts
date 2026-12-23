// SPDX-License-Identifier: GPL-3.0-only
import { expect, test } from "bun:test";
import { openStore, type Store } from "@steed/db";
import { submissionCode } from "./case";
import { independentJournal } from "./close-journal";

const id = "4".repeat(64);
const effect = { name: `core.${id}.close`, source: "payer", fingerprint: "fixture" };
const attempt = { reference: "a".repeat(64), material: "private", validUntil: 500 };
const decision = {
  hash: attempt.reference,
  reason: "EXPIRED_UNUSED_SEQUENCE",
  ledger: 1,
  createdAt: 501,
} as const;
const journal = (store: Store) => independentJournal(store, id, effect.source, 400);

async function broadcast(run: (store: Store) => Promise<void>) {
  let now = 401;
  const store = await openStore({
    sqlitePath: ":memory:",
    network: "testnet",
    epoch: "window-test",
    clock: () => now,
    encryptionKey: crypto.getRandomValues(new Uint8Array(32)),
  });
  try {
    const { effects } = journal(store);
    await effects.reserve(effect);
    await effects.prepare(effect, attempt);
    await effects.beginBroadcast(effect);
    now = 510;
    await run(store);
  } finally {
    await store.close();
  }
}

test("No retry for RPC errors, mismatched, incomplete or out-of-window decisions", async () => {
  for (const invalid of [
    { hash: decision.hash, reason: "txTooLate" },
    { ...decision, reason: "ERROR" },
    { ...decision, hash: "b".repeat(64) },
    { ...decision, createdAt: 500 },
    { ...decision, createdAt: 511 },
    { ...decision, ledger: 0 },
    { ...decision, ledger: 0x100000000 },
    { ...decision, extra: true },
    undefined,
  ])
    await broadcast(async (store) => {
      const j = journal(store);
      await j.effects.settle(effect, "rejected", invalid);
      expect(await j.eligible()).toBeFalse();
      await expect(
        journal(store).resume(async () => {
          throw Error("unexpected check");
        }),
      ).rejects.toMatchObject({ code: "PROCESSING_FAILED" });
      expect((await j.effects.reserve(effect)).phase).toBe("rejected");
    });
});

test("An independent close must have been signed for a window beyond the filing deadline", () =>
  broadcast(async (store) => {
    const j = independentJournal(store, id, effect.source, attempt.validUntil);
    await j.effects.settle(effect, "rejected", decision);
    expect(await j.eligible()).toBeFalse();
  }));

test("A legacy rejection missing the original signed expiry cannot authorize a replacement", () =>
  broadcast(async (store) => {
    const state = { operationId: id, phase: "rejected", result: decision } as const;
    await store.cas("window.external.attempt").put("only", { effect, state });
    const j = journal(store);
    expect(await j.eligible()).toBeFalse();
    await expect(j.resume(async () => {})).rejects.toMatchObject({ code: "PROCESSING_FAILED" });
    expect(await j.effects.reserve(effect)).toEqual(state);
  }));

test("Only one recheck retires an expired close, and a resumed preparation must keep the original decision", () =>
  broadcast(async (store) => {
    const j = journal(store);
    await expect(j.effects.reserve({ ...effect, name: `core.${id}.claim.0` })).rejects.toThrow(
      "Unexpected close intent",
    );
    await expect(j.effects.reserve({ ...effect, source: "other" })).rejects.toThrow(
      "Unexpected close intent",
    );
    await expect(j.effects.reserve({ ...effect, fingerprint: "other" })).rejects.toThrow(
      "Independent close changed",
    );
    await j.effects.settle(effect, "rejected", decision);
    const gate = Promise.withResolvers<void>();
    let reads = 0;
    const check = async () => {
      if (++reads === 2) gate.resolve();
      await gate.promise;
    };
    const results = await Promise.allSettled([j.resume(check), journal(store).resume(check)]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
    const again = journal(store);
    expect((await again.effects.reserve(effect)).phase).toBe("reserved");
    const recheck = async () => {
      throw Error("balances changed");
    };
    await expect(again.resume(recheck)).rejects.toThrow("balances changed");
    await expect(again.effects.prepare(effect, attempt)).rejects.toThrow(
      "Expired close cannot be reused",
    );
    const replacement = { ...attempt, reference: "b".repeat(64), validUntil: 610 };
    await again.effects.prepare(effect, replacement);
    await expect(journal(store).resume(recheck)).rejects.toThrow("balances changed");
    expect(
      await journal(store).resume(async (previous) => {
        expect(previous).toEqual(decision);
      }),
    ).toEqual(decision);
    expect((await again.effects.reserve(effect)).attempt).toEqual(replacement);
  }));

test("QA submission records contain only known response codes and the local hash", () => {
  const hash = attempt.reference;
  for (const status of ["PENDING", "DUPLICATE", "TRY_AGAIN_LATER", "ERROR"])
    expect(submissionCode(hash, { status, hash })).toBe(status);
  expect(submissionCode(hash, { status: "sensitive body", hash })).toBe("UNKNOWN");
  expect(submissionCode(hash, { status: "PENDING", hash: "private" })).toBe("HASH_MISMATCH");
  expect(submissionCode(hash)).toBe("NO_RESPONSE");
});
