import { expect, test } from "bun:test";
import type { Mandate } from "@steed/schema";
import {
  type AgentOptions,
  authorizeTransfer,
  checkScope,
  createGatewayPlanner,
  createLocalPlanner,
  invoice,
  type PlannerView,
  reconcile,
  runAgent,
} from "../src/index.ts";

const mandate: Mandate = {
  quantity: 4,
  transferStroops: "100000000",
  feeStroops: "10000000",
  maxToolStroops: "100000",
  expiresAt: 1000,
  ticketCommitments: ["a", "b", "c", "d"].map((letter) => letter.repeat(64)),
};
function harness(overrides: Partial<AgentOptions> = {}) {
  const calls: number[] = [];
  const reports: number[][] = [];
  const options: AgentOptions = {
    phase: "finish",
    confirmed: [],
    revoked: false,
    now: () => 100,
    mandate,
    dispatch: async (index) => {
      calls.push(index);
    },
    report: async (confirmed) => {
      reports.push(confirmed);
    },
    ...overrides,
  };
  return { options, calls, reports };
}
function chooseLast(view: PlannerView) {
  return { step: view.step, actionId: view.actions.at(-1)?.id };
}

test("BAL-D1 to D3 · the invoice, authoritative outcomes and provider fees stay distinct", async () => {
  const { calls, reports, options } = harness();
  const first = await runAgent(options);
  expect(invoice()).toEqual([0, 1, 2, 2]);
  expect(first.assessment).toEqual({
    billed: [0, 1, 2, 2],
    duplicateRows: [3],
    missing: [3],
    qualified: 3,
    earnedStroops: "30000000",
    heldStroops: "10000000",
  });
  expect(calls).toEqual([0, 1, 2]);
  expect(reports).toEqual([[0, 1, 2]]);
  expect(first.steps.every((step) => step.mode === "Deterministic fallback")).toBeTrue();
  expect(first.steps.some((step) => step.action === "propose-repair")).toBeTrue();
  expect(reconcile([0, 1, 2, 2], invoice(true)).qualified).toBe(3);
  expect(reconcile([0, 1, 2, 3], invoice()).qualified).toBe(4);
  const repair: AgentOptions = {
    ...options,
    phase: "repair",
    confirmed: first.confirmed,
    judgeApproved: true,
  };
  const fixed = await runAgent(repair);
  expect(fixed.assessment).toEqual({
    billed: [0, 1, 2, 3],
    duplicateRows: [],
    missing: [],
    qualified: 4,
    earnedStroops: "40000000",
    heldStroops: "0",
  });
  expect(reports).toEqual([
    [0, 1, 2],
    [0, 1, 2, 3],
  ]);
  const replay = await runAgent({ ...repair, confirmed: fixed.confirmed });
  expect(replay.assessment).toEqual(fixed.assessment);
  expect(calls).toEqual([0, 1, 2, 3]);
});

test("T17 · model selects only opaque actions, then a stale checkpoint triggers fallback", async () => {
  const requests: PlannerView[] = [];
  const { calls, options } = harness({
    planner: async (view) => {
      requests.push(view);
      if (requests.length === 3) return chooseLast(requests[0]!);
      return chooseLast(view);
    },
  });
  const run = await runAgent(options);
  expect(calls).toEqual([0, 1, 2]);
  expect(requests.length).toBe(3);
  expect(requests[1]?.confirmedCount).toBe(1);
  expect(requests[1]?.remainingStroops).toBe("300000000");
  expect(Object.keys(requests[0]!).sort()).toEqual([
    "actions",
    "confirmedCount",
    "remainingStroops",
    "step",
    "toolLimitStroops",
  ]);
  expect(JSON.stringify(requests)).not.toContain(mandate.ticketCommitments[0]!);
  expect(run.steps.slice(0, 2).every((step) => step.mode === "Live AI planner")).toBeTrue();
  expect(run.steps.slice(2).every((step) => step.mode === "Deterministic fallback")).toBeTrue();
});

test("T17 · alternate allowed order keeps the same sequential transfers and assessment", async () => {
  const { options, calls } = harness({ planner: async (view) => chooseLast(view) });
  const res = await runAgent(options);
  expect(calls).toEqual([0, 1, 2]);
  expect(res.steps.map((step) => step.action)).toEqual([
    "dispatch",
    "dispatch",
    "dispatch",
    "inspect",
    "report",
    "propose-repair",
    "prepare-proof",
  ]);
  expect(res.steps.every((step) => step.mode === "Live AI planner")).toBeTrue();
});

test("T17 · timeout and invalid model arguments never control transfer parameters", async () => {
  for (const planner of [
    async (view: PlannerView) => ({ ...chooseLast(view), to: "arbitrary-address" }),
    async (view: PlannerView) => {
      view.actions[0]!.action = "prepare-proof";
      return chooseLast(view);
    },
    async () => new Promise<never>(() => {}),
    async () => {
      throw new Error("provider-private-text");
    },
  ]) {
    const { options, calls } = harness({ planner, timeoutMs: 10 });
    const res = await runAgent(options);
    expect(calls).toEqual([0, 1, 2]);
    expect(JSON.stringify(res)).not.toContain("provider-private-text");
    expect(JSON.stringify(res)).not.toContain("arbitrary-address");
  }
});

test("T16 / T20 · bounds, one-use commitments, pending status and repair approval are enforced before dispatch", async () => {
  const { options } = harness();
  expect(checkScope(mandate)).toMatchObject({ allowed: false, code: "LIMIT_EXCEEDED" });
  const valid = { ticket: 0, commitment: mandate.ticketCommitments[0]!, amountStroops: 100000000n };
  expect(() => authorizeTransfer(options, valid, 100)).not.toThrow();
  expect(() =>
    authorizeTransfer(options, { ...valid, commitment: mandate.ticketCommitments[1]! }, 100),
  ).toThrow();
  expect(() =>
    authorizeTransfer(options, { ...valid, ticket: 3, commitment: mandate.ticketCommitments[3]! }, 100),
  ).toThrow();
  expect(() => authorizeTransfer({ ...options, confirmed: [0] }, valid, 100)).toThrow();
  const cases: [Partial<AgentOptions>, string][] = [
    [{ pending: [1] }, "PENDING_CHAIN"],
    [{ revoked: true }, "REVOKED"],
    [{ now: () => 1000 }, "EXPIRED"],
    [{ confirmed: [1] }, "UNTRUSTED_EVIDENCE"],
    [{ confirmed: [0, 0] }, "UNTRUSTED_EVIDENCE"],
    [{ phase: "repair", confirmed: [0, 1, 2] }, "NOT_AUTHORIZED"],
    [{ phase: "repair", confirmed: [0, 1], judgeApproved: true }, "EVIDENCE_INCOMPLETE"],
    [{ mandate: { ...mandate, maxToolStroops: "100001" } }, "NOT_AUTHORIZED"],
    [{ mandate: { ...mandate, maxToolStroops: "99999" } }, "LIMIT_EXCEEDED"],
    [{ mandate: { ...mandate, ticketCommitments: Array(4).fill("b".repeat(64)) } }, "NOT_AUTHORIZED"],
  ];
  for (const [input, code] of cases) {
    const { options, calls, reports } = harness(input);
    await expect(runAgent(options)).rejects.toMatchObject({ code });
    expect(calls).toHaveLength(0);
    expect(reports).toHaveLength(0);
  }
});

test("T20 · a provider failure cannot retry a transfer or fall through to charging", async () => {
  const { options, calls, reports } = harness();
  const dispatch = async (index: number) => {
    await options.dispatch(index);
    if (index === 1) throw new Error("reconcile required");
  };
  await expect(runAgent({ ...options, dispatch })).rejects.toThrow("reconcile required");
  expect(calls).toEqual([0, 1]);
  expect(reports).toEqual([]);
  await runAgent({ ...options, confirmed: [0, 1] });
  expect(calls).toEqual([0, 1, 2]);
});

test("T17 · discard an oversized chunked reply without reading the remainder", async () => {
  let cancelled = false,
    calls = 0;
  const planner = createLocalPlanner({
    model: "test",
    origin: "http://localhost:11434",
    fetch: async () => {
      calls++;
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(32768));
            controller.enqueue(new Uint8Array(1));
          },
          cancel() {
            cancelled = true;
          },
        }),
      );
    },
  });
  const run = await runAgent(harness({ planner }).options);
  expect(cancelled).toBeTrue();
  expect(calls).toBe(1);
  expect(run.steps.every((step) => step.mode === "Deterministic fallback")).toBeTrue();
});

test("T17 / T21 · planner validates loopback origin, checks allowance and discards provider text", async () => {
  expect(() => createLocalPlanner({ origin: "http://127.0.0.1.example", model: "test" })).toThrow();
  expect(() =>
    createLocalPlanner({ origin: "http://user:pass@localhost:8080", model: "test" }),
  ).toThrow();
  const urls: string[] = [];
  const transport = async (url: string, init: RequestInit) => {
    urls.push(url);
    const payload = JSON.parse(String(init.body));
    const view = JSON.parse(payload.messages[1].content);
    if (url.startsWith("https:")) return new Response("limit", { status: 429 });
    if (new Headers(init.headers).has("authorization")) throw new Error("Token leaked");
    return Response.json({ choices: [{ message: { content: JSON.stringify(chooseLast(view)) } }] });
  };
  for (const allowed of [false, true]) {
    const planner = createGatewayPlanner({
      model: "mock/fixture",
      apiKey: "fixture",
      allowRequest: () => allowed,
      fetch: transport,
    });
    const res = await runAgent(harness({ planner }).options);
    expect(res.steps[0]?.mode).toBe("Deterministic fallback");
    expect(urls.length).toBe(Number(allowed));
  }
  const planner = createLocalPlanner({
    model: "test",
    origin: "http://127.0.0.1:11434",
    fetch: transport,
  });
  const run = await runAgent(harness({ planner }).options);
  expect(run.steps.every((step) => step.mode === "Live AI planner")).toBeTrue();
  expect(urls.at(-1)).toBe("http://127.0.0.1:11434/v1/chat/completions");
});
