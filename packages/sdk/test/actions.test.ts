import { expect, test } from "bun:test";
import {
  ActionError,
  agreementActions,
  contractError,
  evaluatePolicy,
  type PolicyAdapter,
  paymentTicket,
  toInvocation,
} from "@steed/sdk";
import type { SettlementAction } from "@steed/sdk/rpc";
import { StrKey } from "@stellar/stellar-sdk";
import { inspectionPolicy } from "../examples/inspection-policy";
import { inspect } from "../examples/lifecycle";
import { fixture, pin } from "./fixture";

function rejected(operation: () => unknown, code: ActionError["code"]) {
  try {
    operation();
  } catch (e) {
    expect(e).toBeInstanceOf(ActionError);
    expect(e).toMatchObject({ code });
    return;
  }
  throw Error("Unexpectedly accepted action");
}

test("both applications build exact ABI calls from a fresh funded snapshot", async () => {
  for (const source of ["simulator", "contract", "observer"] as const) {
    const f = fixture({ source });
    const flow = agreementActions(pin, f.plan);
    const state = flow.at(f.before, 300);
    expect(flow.id).toBe(f.action.id);
    expect(flow.termsHash).toBe(f.bundle.agreement.termsHash);
    expect(flow.feeReserve).toBe(source === "simulator" ? 1_000_000_000n : 40_000_000n);
    expect(flow.principalReserve).toBe(source === "contract" ? 400_000_000n : 0n);
    expect(flow.approve(200, 100)).toMatchObject({ method: "approve", mandate: flow.termsHash });
    expect(flow.fund().plan).toEqual(f.plan);
    expect(toInvocation(flow.fund()).args).toHaveLength(1);
    expect(flow.get()).toEqual({ method: "get", id: flow.id });
    expect(flow.receipt(1)).toEqual({ method: "receipt", revision: 1, id: flow.id });
    expect(state.context).toBe(f.bundle.context);
    expect(state.evidence).toEqual(f.bundle.evidence);
    expect(state.agreement).toEqual(f.bundle.agreement);
    const claim: SettlementAction = state.claim(f.bundle.proof!);
    expect(toInvocation(claim)).toEqual(toInvocation(f.action));
    expect(state.revoke().method).toBe("revoke");
    const current = await inspect(f.reader, pin, f.plan, "1000");
    expect(current.fees).toEqual(f.bundle.fees);
    expect(current.principal).toEqual(f.bundle.principal);
    expect(await current.readReceipt(1)).toEqual(f.row);
    expect(current.prepareRefund().method).toBe("close");
    rejected(() => flow.approve(1001, 100), "EXPIRED");
    rejected(() => flow.receipt(0), "INVALID_INPUT");
    rejected(() => state.close(), "NOT_READY");
    rejected(() => flow.at(f.before, 1000).claim(f.bundle.proof!), "EXPIRED");
    rejected(() => flow.at(f.head, 301).claim(f.bundle.proof!), "STALE_REVISION");
    rejected(() => flow.at({ ...f.before, terms: new Uint8Array(32) }, 300), "UNTRUSTED_EVIDENCE");
  }
});

test("work cutoff and revocation block new debits, while already authenticated work stays claimable", () => {
  const seed = fixture({ source: "contract" });
  const to = StrKey.encodeEd25519PublicKey(new Uint8Array(32).fill(20));
  const salt = "5a".repeat(32);
  const tickets = [...seed.plan.tickets];
  tickets[3] = paymentTicket(seed.action.id, 3, to, salt);
  const f = fixture({ source: "contract", tickets });
  const job = agreementActions(pin, f.plan);
  f.plan.tickets[3] = "a0".repeat(32);
  const active = job.at(f.head, 301);
  expect(active.payOnce(3, to, salt)).toEqual({ method: "pay_once", id: job.id, index: 3, to, salt });
  rejected(() => active.payOnce(2, to, salt), "ALREADY_APPLIED");
  rejected(() => active.payOnce(3, to, "7a".repeat(32)), "UNTRUSTED_EVIDENCE");
  rejected(() => active.payOnce(3, pin.worker, salt), "UNTRUSTED_EVIDENCE");
  rejected(() => active.payOnce(3.5, to, salt), "INVALID_INPUT");
  rejected(() => job.at(f.head, 700).payOnce(3, to, salt), "EXPIRED");
  const revokedJob = { ...f.before, revoked: true, revoked_at: 301n };
  rejected(() => job.at(revokedJob, 300), "NOT_READY");
  rejected(() => job.at({ ...f.before, mask: -3 }, 302), "UNTRUSTED_EVIDENCE");
  const revoked = job.at(revokedJob, 302);
  rejected(() => revoked.payOnce(3, to, salt), "REVOKED");
  expect(revoked.claim(f.bundle.proof!).method).toBe("claim");
  expect(job.at(f.head, 1000).close().method).toBe("close");
});

test("late filing preserves an authentic timestamp and each source is locked", () => {
  const sig = "bb".repeat(64);
  const f = fixture();
  const empty = {
    ...f.before,
    count: 0,
    root: new Uint8Array(32),
    observed: 0n,
    attestation: new Uint8Array(32),
  };
  const job = agreementActions(pin, f.plan);
  const state = job.at(empty, 900);
  const revoked = job.at({ ...empty, revoked: true, revoked_at: 500n }, 900);
  const sealed = { at: 499, root: "1", sensor: sig, dock: sig };
  expect(revoked.seal(sealed).method).toBe("seal");
  rejected(() => revoked.seal({ ...sealed, at: 500 }), "REVOKED");
  expect(state.seal({ at: 699, root: "1", sensor: sig, dock: sig }).method).toBe("seal");
  rejected(() => state.seal({ at: 700, root: "1", sensor: sig, dock: sig }), "EXPIRED");
  rejected(() => state.claim(f.bundle.proof!), "EVIDENCE_INCOMPLETE");
  rejected(() => state.observe({ at: 500, root: "1", count: 4, signature: sig }), "SOURCE_MISMATCH");
  const observer = fixture({ source: "observer" });
  const observing = agreementActions(pin, observer.plan).at(observer.head, 900);
  const input = { at: 650, root: "1", count: 4, signature: sig };
  expect(observing.observe(input).method).toBe("observe");
  rejected(() => observing.observe({ ...input, count: 3 }), "ALREADY_APPLIED");
  rejected(() => observing.observe({ ...input, count: 9 }), "INVALID_INPUT");
  rejected(() => observing.payOnce(0, pin.worker, "bb".repeat(32)), "SOURCE_MISMATCH");
});

test("adapter must validate new proof and must match funded policy before seeing a witness", async () => {
  const f = fixture({ source: "observer", prior: true });
  const state = agreementActions(pin, f.plan).at(f.before, 400);
  let calls = 0;
  const adapter: PolicyAdapter<string> = {
    registration: state.registration,
    async prove(input, context) {
      calls++;
      expect(input).toBe("private");
      expect(context).toBe(f.bundle.context);
      return f.bundle.proof!;
    },
    async verify(proof, context) {
      return proof === f.bundle.proof && context === state.context;
    },
  };
  expect(toInvocation(await state.proveClaim(adapter, "private"))).toEqual(toInvocation(f.action));
  for (const mismatch of [
    { keyHash: pin.mission.keyHash },
    { policy: "unregistered" },
    { source: "contract" as const },
    { policyRoot: "991" },
  ]) {
    await expect(
      state.proveClaim({ ...adapter, registration: { ...state.registration, ...mismatch } }, "private"),
    ).rejects.toMatchObject({ code: "ARTIFACT_MISMATCH" });
  }
  expect(calls).toBe(1);
  await expect(
    state.proveClaim({ ...adapter, verify: async () => false }, "private"),
  ).rejects.toMatchObject({ code: "INVALID_PROOF" });
  await expect(state.proveClaim(adapter, "private", AbortSignal.abort())).rejects.toThrow();
});

test("a third policy can exercise the adapter off-chain, but cannot authorize a v1 settlement", async () => {
  const f = fixture();
  const state = agreementActions(pin, f.plan).at(f.before, 300);
  const proposed = {
    ...state.registration,
    policy: "inspection-v1",
    policyRoot: "910",
    keyHash: "9f".repeat(32),
  };
  const adapter = inspectionPolicy(proposed);
  const context = f.bundle.context;
  const readings = [20, 50, 80].map((tenthsCelsius, i) => ({ checkpoint: i + 1, tenthsCelsius }));
  const within = await evaluatePolicy(proposed, adapter, readings, context);
  expect(within.compliant).toBe(true);
  expect(await adapter.verify({ ...within, compliant: false }, context)).toBe(false);
  expect(await adapter.verify(within, "5a".repeat(32))).toBe(false);
  readings[1]!.tenthsCelsius = 81;
  expect((await evaluatePolicy(proposed, adapter, readings, context)).compliant).toBe(false);
  await expect(evaluatePolicy(state.registration, adapter, readings, context)).rejects.toMatchObject({
    code: "ARTIFACT_MISMATCH",
  });
  // Even an adapter with the v1 proof shape cannot select an unregistered policy.
  await expect(
    state.proveClaim(
      {
        registration: proposed,
        prove: async () => f.bundle.proof!,
        verify: async () => true,
      },
      readings,
    ),
  ).rejects.toMatchObject({ code: "ARTIFACT_MISMATCH" });
});

test("contract errors give a recovery instruction and leave unknown errors unmapped", () => {
  expect(contractError(3)).toMatchObject({ code: "ALREADY_APPLIED" });
  expect(contractError(9)).toMatchObject({ code: "STALE_REVISION" });
  expect(contractError(12)).toMatchObject({ code: "SOURCE_MISMATCH" });
  expect(contractError(13)?.message).toContain("approval");
  expect(contractError(150)).toBeUndefined();
});
