import { asField, asHex } from "@steed/chain";
import type {
  Actor,
  EffectJournal,
  Execute,
  ExecutionContext,
  ExecutionResult,
  StartInput,
} from "@steed/db";
import { ServiceError } from "@steed/db";
import { missionEvidenceRoot, type ProofRequest, paymentEvidenceRoot } from "@steed/prover";
import { allocation, claimContext, type Mandate, type Receipt, statement, TERMS } from "@steed/schema";
import type { Keypair } from "@stellar/stellar-sdk";
import type { Assessment, Rail, Report, Step } from "./desk";
import {
  assertJob,
  buildPlan,
  draftNonce,
  initial,
  opening,
  prepare,
  projectState,
  roster,
  type SavedState,
  witness,
} from "./jobs";
import type { Call, Ledger, LedgerResult } from "./ledger";
import { derive } from "./releases";
import { checkClaim, settle } from "./settle";

export type AgentRun = {
  phase: "finish" | "repair";
  mandate: Mandate;
  confirmed: number[];
  now: () => number;
  revoked: boolean;
  judgeApproved?: boolean;
  dispatch: (index: number) => Promise<void>;
  report: (confirmed: number[]) => Promise<void>;
};
export type Disbursements = {
  rails: Rail[];
  run: (input: AgentRun) => Promise<{ steps: Step[]; confirmed: number[]; assessment: Assessment }>;
  deny: (mandate: Mandate) => { allowed: false; code: string; detail: string };
  buy: (options: {
    caseId: string;
    rail: Rail;
    effects: EffectJournal;
    confirmed: number[];
  }) => Promise<Report>;
};

function sign(key: Keypair, message: string) {
  return Buffer.from(key.sign(Buffer.from(message, "hex"))).toString("hex");
}
function record(s: SavedState, result: LedgerResult) {
  assertJob(s.agreement.id, s.internal.plan, result.job);
  s.internal.calls = result.history;
  s.history.push(...result.effects);
}
function provable(
  s: SavedState,
  result: LedgerResult,
  inputs: ProofRequest["witness"],
): ExecutionResult<SavedState, Receipt> {
  const { job: j } = result;
  const a = s.agreement;
  const statementType = a.source === "simulator" ? "dock" : "book";
  const expected =
    inputs.policy === "mission"
      ? missionEvidenceRoot(inputs.samples, inputs.evidenceSalt)
      : paymentEvidenceRoot(inputs.records);
  const evidence = {
    source: a.source,
    root: asField(j.root),
    count: j.count,
    observedAt: Number(j.observed),
    attestation: asHex(j.attestation),
  };
  if (
    j.revision !== s.revision ||
    expected !== evidence.root ||
    statement(statementType, a, evidence) !== evidence.attestation ||
    j.count !== (inputs.policy === "mission" ? 1 : inputs.records.length)
  )
    throw new ServiceError("UNTRUSTED_EVIDENCE");
  s.evidence = evidence;
  s.request = { context: claimContext(a, s.revision, evidence), witness: inputs };
  s.stage = "provable";
  return { state: s, finishAt: null, events: [{ type: "evidence.recorded", payload: evidence }] };
}
export function createEngine(
  ledger: Ledger,
  options: { payments?: Disbursements; clock?: () => number } = {},
) {
  const { deployment: d, authorities } = ledger;
  const clock = options.clock ?? (() => Math.floor(Date.now() / 1000));
  function draft(actor: Actor, input: StartInput) {
    return prepare(ledger, actor, input, clock());
  }
  async function start(
    ctx: ExecutionContext<SavedState>,
    input: StartInput,
  ): Promise<ExecutionResult<SavedState, Receipt>> {
    const { approval } = input;
    if (ctx.current) throw new ServiceError("ALREADY_APPLIED");
    if (input.kind === "payments" && !options.payments?.rails.includes(input.rail ?? "x402"))
      throw new ServiceError("SERVICE_UNAVAILABLE");
    let nonce = derive(authorities.secret, "sponsored", ctx.runId);
    if (ctx.principalId || approval) {
      if (
        d.network !== "testnet" ||
        !approval ||
        approval.owner !== ctx.principalId ||
        approval.nonce !== draftNonce(ledger, ctx, input, approval.expires)
      )
        throw new ServiceError("NOT_AUTHORIZED");
      if (!ctx.resuming && (ctx.now >= approval.expires || approval.expires > ctx.now + 300))
        throw new ServiceError("EXPIRED");
      nonce = approval.nonce;
    }
    const { plan, id, hash } = buildPlan(ledger, nonce, ctx.principalId ?? d.sponsor, input);
    const calls: Call[] = [];
    if (approval)
      calls.push({
        action: { method: "approve", mandate: hash, owner: approval.owner, expires: approval.expires },
        auth: { func: approval.func, auth: approval.auth },
      });
    calls.push({ action: { method: "fund", plan } });
    const r = await ledger.perform({ id, history: [], calls, context: ctx });
    const s = initial(ledger, id, plan, input, r);
    return {
      state: s,
      closeAt: s.agreement.claimEnd,
      finishAt: s.mission?.endsAt ?? s.agreement.openedAt + 1,
      events: [{ type: "agreement.funded", payload: { id } }],
    };
  }
  const execute: Execute<SavedState, Receipt> = async (ctx) => {
    if (ctx.kind === "start") return start(ctx, ctx.input);
    if (!ctx.current) throw new ServiceError("NOT_FOUND");
    const s = structuredClone(ctx.current);
    const { agreement: a, mission: m, payment: p } = s;
    const { id } = a;
    if (a.epoch !== d.epoch || a.core !== d.core || a.network !== d.network)
      throw new ServiceError("WRONG_NETWORK");
    if (s.stage === "paid" || s.stage === "returned") throw new ServiceError("ALREADY_APPLIED");
    const invoke = (...calls: Call[]) =>
      ledger.perform({ id, history: s.internal.calls, calls, context: ctx });
    if (ctx.kind === "close") {
      if (ctx.now < a.claimEnd) throw new ServiceError("BAD_REQUEST");
      return settle(ledger, s, await invoke({ action: { method: "close", id } }), null);
    }
    if (ctx.now >= a.claimEnd && !ctx.resuming) throw new ServiceError("EXPIRED");
    if (ctx.kind === "claims") {
      const bundle = await checkClaim(ledger, s, ctx.input);
      const result = await invoke({ action: { method: "claim", id, prior: s.revision, bundle } });
      return settle(ledger, s, result, bundle);
    }
    if (ctx.kind === "revoke") {
      if (s.revoked) throw new ServiceError("REVOKED");
      const auth =
        ctx.input.func && ctx.input.auth ? { func: ctx.input.func, auth: ctx.input.auth } : undefined;
      if (s.owner === d.sponsor ? !!auth : !auth || ctx.principalId !== s.owner)
        throw new ServiceError("NOT_AUTHORIZED");
      const r = await invoke({ action: { method: "revoke", id }, auth });
      if (!r.job.revoked) throw new ServiceError("NOT_AUTHORIZED");
      record(s, r);
      s.revoked = true;
      const earnedFlight = m && m.endsAt < Number(r.job.revoked_at) && s.stage === "executing";
      if (s.stage === "executing" && !earnedFlight) s.stage = "revoked";
      return {
        state: s,
        finishAt: earnedFlight ? m.endsAt : null,
        events: [{ type: "mandate.revoked" }],
      };
    }
    if (ctx.kind === "check-scope") {
      if (!p || !options.payments) throw new ServiceError("BAD_REQUEST");
      const denied = options.payments.deny(p.mandate);
      if (denied.allowed !== false) throw new ServiceError("NOT_AUTHORIZED");
      p.denied = denied.detail;
      return { state: s, events: [{ type: "policy.denied", payload: { code: denied.code } }] };
    }
    if (ctx.kind === "deviation") {
      if (!m || s.revoked || s.stage !== "executing" || m.deviation)
        throw new ServiceError("ALREADY_APPLIED");
      if (ctx.now >= m.lockAt) throw new ServiceError("EXPIRED");
      m.deviation = true;
      return { state: s, events: [{ type: "simulation.deviation_selected" }] };
    }
    if (s.revoked && !(m && s.stage === "executing")) throw new ServiceError("REVOKED");
    if (ctx.kind === "finish" && s.stage !== "executing") throw new ServiceError("ALREADY_APPLIED");
    if (m && ctx.kind === "finish") {
      if (ctx.now < m.endsAt) throw new ServiceError("EVIDENCE_INCOMPLETE");
      const inputs = witness(ledger, id, m.deviation);
      const at = m.endsAt;
      const root = missionEvidenceRoot(inputs.samples, inputs.evidenceSalt);
      const note = { root, observedAt: at, count: 1 };
      const sensor = sign(authorities.sensor, statement("flight", a, note));
      const dock = sign(authorities.dock, statement("dock", a, note));
      const result = await invoke({ action: { method: "seal", id, root, at, sensor, dock } });
      m.sensorSignature = sensor;
      m.dockSignature = dock;
      record(s, result);
      return provable(s, result, inputs);
    }
    if (!p || !options.payments) throw new ServiceError("BAD_REQUEST");
    const repair = ctx.kind === "repair";
    if (repair && (s.stage !== "held" || s.revision !== 1 || p.transfers.length !== 3))
      throw new ServiceError("EVIDENCE_INCOMPLETE");
    if (ctx.now >= a.workEnd && !ctx.resuming) throw new ServiceError("EXPIRED");
    let latest: LedgerResult | undefined;
    const agent = await options.payments.run({
      phase: repair ? "repair" : "finish",
      mandate: p.mandate,
      confirmed: p.transfers.map((t) => t.index),
      now: clock,
      revoked: s.revoked,
      judgeApproved: repair,
      dispatch: async (index) => {
        if (!Number.isInteger(index) || index !== p.transfers.length || index >= (repair ? 4 : 3))
          throw new ServiceError("NOT_AUTHORIZED");
        if (clock() >= a.workEnd && !ctx.resuming) throw new ServiceError("EXPIRED");
        const to = authorities.recipients[index]!;
        const salt = opening(ledger, id, index);
        const result = await invoke({ action: { method: "pay_once", id, index, to, salt } });
        if (result.job.count !== index + 1 || result.job.mask !== (1 << (index + 1)) - 1)
          throw new ServiceError("UNTRUSTED_EVIDENCE");
        record(s, result);
        p.transfers.push({
          index,
          recipient: to,
          ticket: p.mandate.ticketCommitments[index]!,
          confirmed: result.effects[0]!.confirmed,
        });
        s.principal = allocation(TERMS.beneficiary * 4n, TERMS.beneficiary * BigInt(result.job.count));
        latest = result;
      },
      report: async (confirmed) => {
        if (confirmed.length !== p.transfers.length || confirmed.some((i, k) => i !== k))
          throw new ServiceError("UNTRUSTED_EVIDENCE");
        const r = await options.payments!.buy({
          caseId: ctx.runId,
          rail: p.rail,
          effects: ctx.effects,
          confirmed,
        });
        if (
          r.rail !== p.rail ||
          r.asset !== "XLM" ||
          BigInt(r.chargedStroops) > TERMS.maxTool ||
          r.priceStroops !== p.mandate.maxToolStroops ||
          (d.network === "testnet"
            ? r.status !== "confirmed" || !r.hash || !r.ledger
            : r.status !== "rehearsal") ||
          (p.report && p.report.hash !== r.hash)
        )
          throw new ServiceError("UNTRUSTED_EVIDENCE");
        p.report = r;
      },
    });
    if (
      !latest ||
      p.transfers.length !== (repair ? 4 : 3) ||
      agent.assessment.qualified !== p.transfers.length ||
      !p.report
    )
      throw new ServiceError("EVIDENCE_INCOMPLETE");
    p.steps.push(...agent.steps);
    p.assessment = agent.assessment;
    return provable(
      s,
      latest,
      roster(
        ledger,
        id,
        p.transfers.map((t) => t.ticket),
      ),
    );
  };
  return { execute, draft, projectState };
}
