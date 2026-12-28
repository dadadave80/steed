// Run from the checkout root after bun run contracts:build && bun run contracts:host.
// bun scripts/quality/journeys.ts writes one JSON report to stdout. No RPC or hosted service.
import assert from "node:assert/strict";
import { arch, cpus, platform, release, totalmem } from "node:os";
import { type ClaimInput, ClientError } from "@steed/api/client";
import { failed, fund, type Journey, money, succeeded, waves } from "./cases";
import { denied, elapsed, type Host, withHost } from "./local";
import { ReceiptAudit } from "./receipts";

// Let all pending writes finish before closing the temporary store on a failed assertion.
async function together<T, U>(items: T[], run: (item: T) => Promise<U>) {
  const results = await Promise.allSettled(items.map(run));
  return results.map((result) => {
    if (result.status === "rejected") throw result.reason;
    return result.value;
  });
}

async function isolation(host: Host, group: Journey[]) {
  for (const field of ["workspace", "id", "operation", "agreement"] as const)
    assert.equal(new Set(group.map((g) => g[field])).size, 5);
  const anonymous = host.device();
  await together(group, async ({ id, device }) => {
    await denied(anonymous.run(id), "NO_SESSION");
    assert.deepEqual(
      (await device.runs()).map((run) => run.runId),
      [id],
    );
    for (const other of group) {
      if (other.id === id) continue;
      await denied(device.run(other.id), "NOT_FOUND");
      await denied(device.events(other.id), "NOT_FOUND");
      await denied(device.operation(other.operation), "NOT_FOUND");
      await denied(device.command(other.id, "revoke"), "NOT_FOUND");
    }
  });
}

async function finishWork(host: Host, group: Journey[], number: number, start: number) {
  const find = (name: string) => group.find((g) => g.spec.name === name);
  for (const g of group) {
    if (g.spec.name === "revoke-flight" || g.spec.name === "revoke-before-work") {
      succeeded(await g.device.revoke(g.id));
      assert.equal((await g.state()).stage, "revoked");
    }
  }
  const flight = group[0]!;
  failed(await flight.device.command(flight.id, "finish"), "EVIDENCE_INCOMPLETE");
  host.clock.now = start + 8;
  const trigger = find("trigger");
  if (trigger) succeeded(await trigger.device.command(trigger.id, "deviation"));
  host.clock.now = start + 12;
  failed(await flight.device.command(flight.id, "deviation"), "EXPIRED");
  const active = group.filter(
    (g) => g.spec.name !== "revoke-flight" && g.spec.name !== "revoke-before-work",
  );
  let scheduled = active;
  if (number === 4) {
    // Only payment work is due before the flights land. Replay the expired worker's lease after a
    // real database reopen.
    const lease = await host.abandonFinish();
    const recovered = active.find((g) => g.id === lease.runId)!;
    assert.equal(recovered.spec.input.kind, "payments");
    succeeded(await recovered.device.operation(lease.operationId));
    scheduled = active.filter((g) => g !== recovered);
  }
  host.clock.now = Math.max(host.clock.now, start + 18);
  await together(scheduled, async () => assert(await host.live.worker.runOnce()));
  assert.equal(await host.live.worker.runOnce(), false);
  host.clock.now++;
  const earned = find("earned-before-revoke");
  if (earned) succeeded(await earned.device.revoke(earned.id));
  for (const g of active) {
    if (g.spec.input.kind !== "payments") continue;
    succeeded(await g.device.command(g.id, "check-scope"));
    const s = await g.state();
    assert(s.payment?.denied);
    money(s, 0, 3);
  }
  return active;
}

async function rejectedProof(g: Journey, input: ClaimInput) {
  const before = await g.state();
  failed(await g.device.claim(g.id, input), "INVALID_PROOF");
  assert.deepEqual(await g.state(), before);
}

async function expired(group: Journey[], input: (g: Journey) => ClaimInput) {
  for (const g of group) {
    if (g.spec.fee) continue;
    failed(await g.device.claim(g.id, input(g)), "EXPIRED");
    money(await g.state(), 0, g.spec.transfers);
  }
}

async function refunded(host: Host, group: Journey[]) {
  await together(group, async () => assert(await host.live.worker.runOnce()));
  assert.equal(await host.live.worker.runOnce(), false);
}

async function exercise(host: Host, audit: ReceiptAudit, number: number) {
  const start = host.clock.now;
  const key = crypto.randomUUID(); // Same request key must be independent across all five workspaces.
  phase = "fund and isolate";
  const group = await together(waves[number - 1]!, (spec) => fund(host, spec, key, audit));
  await isolation(host, group);
  await together(group, (g) => audit.deniedRunId(g.id));
  phase = "work and recovery";
  const active = await finishWork(host, group, number, start);
  phase = "prove";
  const proofs = new Map(await together(active, async (g) => [g, await g.prepare(host)] as const));
  const input = (g: Journey) => proofs.get(g)!;
  const [clean, deviated] = group;
  assert(clean?.spec.fee === 100 && deviated?.spec.fee === 75);
  const repair = active.find((g) => g.spec.name === "repair")!;
  phase = "reject altered and unrelated proofs";
  await rejectedProof(deviated, input(clean));
  // A different valid G1 point keeps the input shape and six signals intact, exercising Wasm verification.
  for (const g of [clean, repair]) {
    const changed = structuredClone(input(g));
    changed.proof.pi_c = changed.proof.pi_a;
    await rejectedProof(g, changed);
  }
  phase = "claims and duplicate requests";
  await host.live.store.setPaused(true);
  await denied(clean.device.start(clean.spec.input), "SPONSOR_PAUSED");
  const lost = active.find((g) => g.spec.name === "lost-response");
  if (lost) await lost.claim(input(lost), host.restart);
  const ready = active.filter((g) => g.spec.fee && g !== lost && g.spec.name !== "filing-window");
  await together(ready, (g) => g.claim(input(g)));
  failed(
    await deviated.device.command(deviated.id, "finish"),
    deviated.spec.name === "earned-before-revoke" ? "REVOKED" : "ALREADY_APPLIED",
  );
  failed(await deviated.device.claim(deviated.id, input(clean)), "STALE_REVISION");
  money(await deviated.state(), 75, 0);
  const revoked = active.find((g) => g.spec.name === "revoke-after-partial");
  if (revoked) {
    succeeded(await revoked.device.revoke(revoked.id));
    failed(await revoked.device.command(revoked.id, "repair"), "REVOKED");
    money(await revoked.state(), 3, 3);
  }

  // Flights and payment runs close at different times. Take each kind to its own exact deadline.
  const [flights, payments] = (["mission", "payments"] as const).map((kind) => ({
    active: active.filter((g) => g.spec.input.kind === kind),
    unpaid: group.filter((g) => g.spec.input.kind === kind && g.spec.fee !== 4 && g.spec.fee !== 100),
  }));
  phase = "flight filing window";
  host.clock.now = start + 239;
  assert.equal(await host.live.worker.runOnce(), false);
  const filing = active.find((g) => g.spec.name === "filing-window");
  if (filing) await filing.claim(input(filing));
  failed(await deviated.device.command(deviated.id, "close"), "BAD_REQUEST");
  host.clock.now++;
  await expired(flights!.active, input);
  phase = "flight refund at exact claim deadline";
  // Race two different close commands. Other agreements still depend entirely on scheduled close.
  const close = () => deviated.device.command(deviated.id, "close");
  const results = await Promise.allSettled([close(), close()]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  for (const r of results) {
    if (r.status === "fulfilled") succeeded(r.value);
    else
      assert(
        r.reason instanceof ClientError &&
          ["OPERATION_PENDING", "ALREADY_APPLIED"].includes(r.reason.detail.code),
      );
  }
  await refunded(
    host,
    flights!.unpaid.filter((g) => g !== deviated),
  );

  phase = "repair just before cutoff";
  host.clock.now = start + 599;
  const repaired = active.filter((g) => g.spec.transfers === 4);
  await together(repaired, async (g) => {
    const k = crypto.randomUUID();
    const fix = () => g.device.command(g.id, "repair", k);
    const [a, b] = await Promise.all([fix(), fix()]);
    assert.equal(a.operationId, b.operationId);
    succeeded(await g.device.operation(a.operationId));
    failed(await g.device.claim(g.id, input(g)), "STALE_REVISION");
    money(await g.state(), 3, 4);
  });
  host.clock.now++;
  const late = active.find((g) => g.spec.name === "late-repair");
  if (late) {
    failed(await late.device.command(late.id, "repair"), "EXPIRED");
    host.clock.now++;
    failed(await late.device.command(late.id, "repair"), "EXPIRED");
    money(await late.state(), 3, 3);
  }
  phase = "payment filing window";
  host.clock.now = start + 899;
  assert.equal(await host.live.worker.runOnce(), false);
  await repair.claim(await repair.prepare(host));
  await denied(repair.device.command(repair.id, "repair"), "ALREADY_APPLIED");
  host.clock.now++;
  await expired(payments!.active, input);
  phase = "payment refund at exact claim deadline";
  await refunded(host, payments!.unpaid);
  await host.live.store.setPaused(false);
  phase = "reopen store, replay balances, check event streams and offline archives";
  await host.restart();
  const report = await together(group, (g) => g.finish());
  await together(group, async (g) => {
    await g.device.logout();
    await denied(g.device.run(g.id), "NO_SESSION");
  });
  host.clock.now++;
  assert.equal(await host.live.worker.runOnce(), false);
  return report;
}

function latency(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  assert(values.length && values.every((v) => Number.isFinite(v) && v >= 0));
  const median = sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
  return {
    n: sorted.length,
    medianMs: Math.round(median * 10) / 10,
    worstMs: Math.round(sorted.at(-1)! * 10) / 10,
  };
}

let wave = 0;
let phase = "load host and verify proving assets";
let networkAttempts = 0;
Object.defineProperty(globalThis, "fetch", {
  value: () => {
    networkAttempts++;
    throw Error("Network access is disabled during offline journeys");
  },
});
const began = performance.now();
try {
  const output = await withHost(async (host) => {
    const audit = new ReceiptAudit(host);
    const journeys: Awaited<ReturnType<Journey["finish"]>>[] = [];
    for (const i of waves.keys()) {
      wave = i + 1;
      journeys.push(...(await exercise(host, audit, wave)));
    }
    phase = "purge and verify public retention";
    assert.equal(journeys.length, 20);
    assert.equal(await host.live.store.purge(), 0);
    host.clock.now += 86400;
    assert.equal(await host.live.store.purge(), 20);
    assert.equal(await host.live.store.purge(), 0);
    const privacy = await audit.afterPurge();
    assert.equal(networkAttempts, 0);
    const summary = (policy: "mission" | "payments") => {
      const selected = journeys.filter((j) => j.policy === policy);
      assert.equal(selected.length, 10);
      const proofs = selected.flatMap((j) => j.proofs);
      return {
        journeys: selected.length,
        fund: latency(selected.map((j) => j.fundMs)),
        witnessGeneration: latency(proofs.map((p) => p.witnessMs)),
        prove: latency(proofs.map((p) => p.proveMs)),
        check: latency(proofs.map((p) => p.verifyMs)),
        claim: latency(selected.flatMap((j) => j.claimMs)),
      };
    };
    const { coreHash, verifierHash } = host.live.ledger.deployment;
    const committed: Record<string, number> = {};
    for (const { method } of journeys.flatMap((j) => j.host))
      committed[method] = (committed[method] ?? 0) + 1;
    assert.deepEqual(committed, { fund: 20, seal: 9, claim: 20, close: 12, revoke: 4, pay_once: 32 });
    assert.equal(host.restarts, 6);
    assert.equal(privacy.independentlyVerifiedProofs, committed.claim);
    assert.equal(privacy.publicRevisions, committed.claim! + committed.close!);
    const report = {
      scope:
        "Local Soroban Wasm host replay with mocked authorizations, synthetic guests, SQLite, a simulated clock, deterministic planner and unpaid report rehearsal. No browser, Testnet, hosted RPC or external payments.",
      measurement:
        "Elapsed milliseconds in Bun with concurrent local Hono clients. Proof phases overlap across guests. Claim includes duplicate request and host replay. The lost response retry is excluded. Both policy artifact sets loaded once. Balances in stroops.",
      machine: {
        os: platform(),
        release: release(),
        arch: arch(),
        cpu: cpus()[0]?.model,
        memoryBytes: totalmem(),
        bun: Bun.version,
      },
      coreHash,
      verifierHash,
      waves: waves.length,
      concurrentGuests: 5,
      blockedFetchAttempts: networkAttempts,
      liveRuns: 0,
      completed: journeys.length,
      committed,
      serviceReopens: host.restarts,
      privacy,
      loadMs: host.loadMs,
      mission: summary("mission"),
      payments: summary("payments"),
      durationMs: elapsed(began),
      journeys,
    };
    phase = "check diagnostics privacy";
    audit.check(JSON.stringify(report));
    return report;
  });
  await Bun.write(Bun.stdout, `${JSON.stringify(output, null, 2)}\n`);
  process.exit(0);
} catch (error) {
  // Never dump the assertion's actual/expected objects. They may contain private run state.
  const at =
    error instanceof Error
      ? error.stack?.match(/(?:cases|local|receipts|journeys|replay)\.ts:\d+:\d+/g)?.slice(0, 3)
      : undefined;
  console.error(JSON.stringify({ wave, phase, at, failed: true }));
  process.exit(1);
}
