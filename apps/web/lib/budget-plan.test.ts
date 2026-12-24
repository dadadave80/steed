import { expect, test } from "bun:test";
import { paymentEvidenceRoot, proofInputs } from "@steed/prover";
import { dispatchAddress, termsHash } from "@steed/sdk/dispatch";
import type { WorkStatus } from "@steed/sdk/dispatch-work";
import {
  checkJob,
  createStipendPlan,
  exactAmount,
  externalJobs,
  matchesPlan,
  planFromFile,
  readPlanFile,
  workProof,
} from "./budget-plan";
import { budgetStory } from "./budget-story";
import { samplePin } from "./samples";

const { budget, dispatcher } = budgetStory(samplePin).example;
const addresses = [samplePin.sponsor, samplePin.worker, samplePin.payee, dispatcher];
const make = () => createStipendPlan(samplePin.core, budget, samplePin.payee, budget.owner, addresses);
function job(p: ReturnType<typeof make>, count: number): WorkStatus {
  return {
    id: p.id,
    core: samplePin.core,
    plan: p.plan,
    ledger: 42,
    termsHash: termsHash(p.id, p.plan),
    ledgerTime: 4,
    openedAt: 1,
    workEnd: 9,
    claimEnd: 15,
    revoked: false,
    closed: false,
    paid: "0",
    returned: "0",
    context: "c".repeat(64),
    revision: 0,
    mask: (1 << count) - 1,
    count,
    root: paymentEvidenceRoot(p.plan.tickets.slice(0, count)),
  };
}
test("private plan rebuilds the exact 44 XLM grant without persisting any wallet key", async () => {
  const a = make(),
    b = make();
  expect(a.id).not.toBe(b.id);
  expect(a.plan.policyRoot).not.toBe(b.plan.policyRoot);
  const copy = await readPlanFile(new File([JSON.stringify(a.file)], "plan.json"));
  expect(planFromFile(samplePin.core, budget, copy)).toEqual(a);
  expect(planFromFile(samplePin.core, budget, copy, a.plan)).toEqual(a);
  expect(() => planFromFile(samplePin.core, budget, copy, b.plan)).toThrow("different job");
  expect(() => planFromFile(samplePin.core, budget, copy, { ...a.plan, filingSeconds: 60 })).toThrow(
    "different job",
  );
  expect(externalJobs([a.plan, b.plan], budget)).toEqual([a.plan, b.plan]);
  for (const bad of [
    { ...a.file, unknown: "no" },
    { ...a.file, worker: "invalid" },
    { ...a.file, policySalt: a.file.nonce },
    { ...a.file, operator: a.file.worker },
    { ...a.file, tickets: a.file.tickets.slice(1) },
  ])
    expect(() => planFromFile(samplePin.core, budget, bad)).toThrow();
  expect(() => planFromFile(samplePin.core, dispatchAddress(samplePin, dispatcher), a.file)).toThrow();
  expect(() => externalJobs([a.file], budget)).toThrow();
  for (const bad of [
    [a.plan, a.plan],
    [null],
    ...[
      { worker: "invalid" },
      { operator: a.plan.worker },
      { policyRoot: ["1"] },
      { policyRoot: "0" },
      { policyRoot: "9".repeat(77) },
      { workSeconds: 0 },
      { nonce: "0".repeat(64) },
      { tickets: Array(4).fill(a.plan.tickets[0]) },
    ].map((p) => [{ ...a.plan, ...p }]),
  ])
    expect(() => externalJobs(bad, budget)).toThrow();
  expect(() =>
    createStipendPlan(samplePin.core, budget, samplePin.payee, budget.owner, [
      ...addresses.slice(0, 3),
      addresses[0]!,
    ]),
  ).toThrow();
  expect(matchesPlan({ ...a.plan, worker: dispatcher }, a)).toBe(false);
  expect(matchesPlan({ ...a.plan, filingSeconds: 60 }, a)).toBe(false);
  await expect(readPlanFile(new File(["invalid"], "file"))).rejects.toThrow();
  await expect(readPlanFile(new File([new Uint8Array(32769)], "file"))).rejects.toThrow();
});
test("proving binds the actual funded terms and ordered source before the claim", () => {
  const a = make();
  expect(checkJob(job(a, 0), a)).toEqual([]);
  for (const n of [1, 2, 3, 4]) {
    const s = job(a, n);
    const expected = proofInputs(workProof(s, a));
    expect(expected.publicSignals.slice(0, 3)).toEqual([String(n), a.plan.policyRoot, s.root]);
    expect(() => checkJob({ ...s, mask: 17 }, a)).toThrow();
    expect(() => workProof({ ...s, context: null }, a)).toThrow();
    expect(() => workProof({ ...s, closed: true }, a)).toThrow();
    expect(() => workProof({ ...s, ledgerTime: s.claimEnd }, a)).toThrow();
    expect(() => workProof({ ...s, paid: exactAmount(String(n)) }, a)).toThrow();
    expect(() => workProof({ ...s, termsHash: "0".repeat(64) }, a)).toThrow();
    expect(() => workProof(s, make())).toThrow();
  }
  expect(() => workProof(job(a, 0), a)).toThrow();
  expect(() =>
    workProof({ ...job(a, 2), root: paymentEvidenceRoot(a.plan.tickets.slice(0, 2).reverse()) }, a),
  ).toThrow();
});
test("wallet amounts are exact positive decimal Testnet XLM", () => {
  expect(exactAmount("0.0000001")).toBe("1");
  expect(exactAmount("144.12")).toBe("1441200000");
  for (const n of ["0", "00", "5e2", "42e-1", "1.00000001", "-1", " 3", "X", "99."])
    expect(() => exactAmount(n)).toThrow();
});
