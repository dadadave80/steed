import assert from "node:assert/strict";
import type { ClaimInput, Operation, StartInput } from "@steed/api/client";
import { ClientError } from "@steed/api/client";
import type { DeskState, Rail } from "@steed/engine/desk";
import type { CoreTiming } from "@steed/prover/engine";
import { type Device, denied, elapsed, type Host } from "./local";
import type { ReceiptAudit } from "./receipts";

type Scenario = {
  name: string;
  input: StartInput;
  fee: number;
  transfers: number;
};

const flight = (name: string, fee: 0 | 75 | 100): Scenario => ({
  name,
  fee,
  transfers: 0,
  input: { kind: "mission", deviation: fee === 75 && name !== "trigger" },
});
const batch = (name: string, rail: Rail, transfers: 0 | 3 | 4, fee: 0 | 3 | 4): Scenario => ({
  name,
  fee,
  transfers,
  input: { kind: "payments", rail },
});

// Independent expected totals in whole XLM. Never derive payout expectations from the contract.
export const waves = [
  [
    flight("clean", 100),
    flight("trigger", 75),
    flight("revoke-flight", 0),
    batch("repair", "x402", 4, 4),
    batch("partial", "mpp", 3, 3),
  ],
  [
    flight("lost-response", 100),
    flight("preset", 75),
    batch("repair", "mpp", 4, 4),
    batch("revoke-after-partial", "x402", 3, 3),
    batch("expired-payment", "x402", 3, 0),
  ],
  [
    flight("filing-window", 100),
    flight("earned-before-revoke", 75),
    flight("expired-flight", 0),
    batch("repair", "x402", 4, 4),
    batch("missed-second-claim", "mpp", 4, 3),
  ],
  [
    flight("clean", 100),
    flight("trigger", 75),
    batch("repair", "mpp", 4, 4),
    batch("late-repair", "x402", 3, 3),
    batch("revoke-before-work", "mpp", 0, 0),
  ],
];

export const stroops = (whole: number) => String(BigInt(whole) * 10_000_000n);
function reserve(total: number, paid: number, closed: boolean) {
  return {
    funded: stroops(total),
    paid: stroops(paid),
    held: stroops(closed ? 0 : total - paid),
    refunded: stroops(closed ? total - paid : 0),
  };
}
export function money(s: DeskState, fee: number, delivered: number, closed = false) {
  const flight = s.agreement.kind === "mission";
  assert.deepEqual(s.fees, reserve(flight ? 100 : 4, fee, closed));
  assert.deepEqual(s.principal, flight ? null : reserve(40, delivered * 10, closed));
  assert.equal(s.payment?.transfers.length ?? 0, delivered);
  assert.equal(s.history.filter((h) => h.method === "pay_once").length, delivered);
}

export function succeeded(op: Operation) {
  assert.equal(op.status, "succeeded", op.error?.code);
}
export function failed(op: Operation, code: string) {
  assert.equal(op.status, "failed");
  assert.equal(op.error?.code, code);
}

export class Journey {
  readonly timing: CoreTiming[] = [];
  readonly claimMs: number[] = [];
  readonly snapshots: string[] = [];
  constructor(
    readonly spec: Scenario,
    readonly device: Device,
    readonly id: string,
    readonly operation: string,
    readonly workspace: string,
    readonly agreement: string,
    readonly fundMs: number,
    private audit: ReceiptAudit,
  ) {}

  async state() {
    const { state } = await this.device.run(this.id);
    assert(state && state.agreement.id === this.agreement);
    this.audit.track(state);
    return state;
  }

  async prepare(host: Host) {
    const s = await this.state();
    if (s.mission) {
      assert(s.mission.sensorSignature && s.mission.dockSignature);
      const w = s.request?.witness;
      assert(w?.policy === "mission" && w.samples.length === 16);
      const plan = w.reference[10]!;
      const point = w.samples[10]!;
      assert.equal(point.index, 11);
      assert.equal(Math.hypot(point.x - plan.x, point.y - plan.y), this.spec.fee === 75 ? 75 : 0);
      money(s, 0, 0);
    } else {
      const p = s.payment!;
      const repaired = s.revision === 1;
      const n = repaired ? 4 : 3;
      money(s, repaired ? 3 : 0, n);
      assert.deepEqual(p.assessment?.billed, repaired ? [0, 1, 2, 3] : [0, 1, 2, 2]);
      assert.deepEqual(p.assessment?.missing, repaired ? [] : [3]);
      assert.deepEqual(p.assessment?.duplicateRows, repaired ? [] : [3]);
      assert.equal(p.assessment?.qualified, n);
      assert(p.steps.length && p.steps.every((step) => step.mode === "Deterministic fallback"));
      assert.equal(p.report?.rail, this.spec.input.rail);
      assert.equal(p.report?.status, "rehearsal");
      assert.equal(p.report?.chargedStroops, "0");
      assert.equal(p.report?.hash, null);
      assert.equal(new Set(p.transfers.map((t) => t.recipient)).size, n);
      for (const [i, t] of p.transfers.entries()) {
        assert.equal(t.index, i);
        assert.equal(t.ticket, p.mandate.ticketCommitments[i]);
        assert.equal(t.confirmed, null);
      }
    }
    const { input, timing } = await host.prove(s);
    this.timing.push(timing);
    return input;
  }

  async claim(input: ClaimInput, recover?: () => Promise<void>) {
    const key = crypto.randomUUID();
    const send = () => this.device.claim(this.id, input, key);
    if (recover) {
      this.device.dropNextClaimResponse();
      await assert.rejects(
        send(),
        (e: unknown) => e instanceof ClientError && e.status === 0 && e.requestKey === key,
      );
      await recover();
    }
    const start = performance.now();
    const [first, duplicate] = await Promise.all([send(), send()]);
    if (!recover) this.claimMs.push(elapsed(start));
    assert.equal(first.operationId, duplicate.operationId);
    this.audit.protect(first.operationId, key);
    succeeded(await this.device.operation(first.operationId));
    assert.equal((await send()).operationId, first.operationId);
    await denied(this.device.command(this.id, "close", key), "IDEMPOTENCY_CONFLICT");
    const s = await this.state();
    const fee = s.mission ? this.spec.fee : input.revision === 0 ? 3 : 4;
    const paid = fee === 100 || fee === 4;
    money(s, fee, s.payment ? fee : 0, paid);
    assert.equal(s.stage, paid ? "paid" : "held");
    const row = s.receipts.at(-1)!;
    assert.equal(row.delta, stroops(input.revision ? 1 : fee));
    assert.equal(row.revision, input.revision + 1);
    assert.equal(row.action, "claim");
    const publicReceipt = await this.audit.snapshot(row.publicId);
    assert.deepEqual(publicReceipt.proof?.publicSignals, input.publicSignals);
    assert.deepEqual(publicReceipt.proof?.proof, input.proof);
    this.snapshots.push(row.publicId);
    if (paid) await denied(this.device.claim(this.id, input), "ALREADY_APPLIED");
  }

  async finish() {
    const { spec, device, id } = this;
    const s = await this.state();
    const paid = spec.fee === 100 || spec.fee === 4;
    money(s, spec.fee, spec.transfers, true);
    assert((await device.run(id)).terminal);
    assert.equal(s.stage, paid ? "paid" : "returned");
    await denied(device.command(id, "close"), "ALREADY_APPLIED");
    const { events, cursor } = await device.events(id);
    assert.equal(cursor, events.length);
    assert.equal((await device.events(id, cursor)).events.length, 0);
    for (const [i, event] of events.entries()) {
      this.audit.protect(event.eventId, event.operationId);
      assert.equal(event.sequence, i + 1);
      assert.equal(event.visibility, "private");
      assert.equal(event.network, "local");
      assert.equal(event.aggregateId, id);
    }
    const count = (method: string) => s.history.filter((h) => h.method === method).length;
    assert.equal(count("fund"), 1);
    assert.equal(count("claim"), this.snapshots.length);
    assert.equal(count("close"), paid ? 0 : 1);
    assert.equal(count("seal"), s.mission && spec.name !== "revoke-flight" ? 1 : 0);
    assert.equal(count("revoke"), s.revoked ? 1 : 0);
    assert.equal(events.filter((e) => e.type === "claim.settled").length, count("claim"));
    assert.equal(events.filter((e) => e.type === "reserve.returned").length, count("close"));
    assert.equal(s.revision, count("claim") + count("close"));
    assert.deepEqual(
      s.receipts.filter((r) => r.action === "claim").map((r) => r.publicId),
      this.snapshots,
    );
    for (const h of s.history) assert(!h.confirmed && h.cpu && h.cpu > 0 && h.memory && h.memory > 0);
    await this.audit.inspect(s, device, id);
    return {
      scenario: spec.name,
      policy: spec.input.kind,
      rehearsalRail: spec.input.rail,
      fundMs: this.fundMs,
      claimMs: this.claimMs,
      proofs: this.timing,
      fees: s.fees,
      principal: s.principal,
      host: s.history.map(({ method, cpu, memory }) => ({ method, cpu, memory })),
    };
  }
}

export async function fund(host: Host, spec: Scenario, key: string, audit: ReceiptAudit) {
  const device = host.device();
  assert.equal(await device.restore(), null);
  const guest = await device.guest();
  assert.equal(guest.principalId, null);
  assert.deepEqual(await device.restore(), guest);
  const start = performance.now();
  const result = await device.start(spec.input, key);
  const fundMs = elapsed(start);
  succeeded(result);
  assert.equal((await device.start(spec.input, key)).operationId, result.operationId);
  const { runId: id, operationId } = result;
  audit.protect(id, operationId, guest.workspaceId, guest.csrfToken, key);
  const { state: s } = await device.run(id);
  assert(s && s.stage === "executing" && !s.request);
  assert.equal(s.agreement.network, "local");
  assert.equal(s.agreement.kind, spec.input.kind);
  const [work, filing] = spec.input.kind === "mission" ? [90, 150] : [600, 300];
  assert.equal(s.agreement.workEnd, host.clock.now + work);
  assert.equal(s.agreement.claimEnd, host.clock.now + work + filing);
  assert.deepEqual(
    s.history.map((h) => h.method),
    ["fund"],
  );
  audit.track(s);
  money(s, 0, 0);
  return new Journey(spec, device, id, operationId, guest.workspaceId, s.agreement.id, fundMs, audit);
}
