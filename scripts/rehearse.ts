import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { ClientError, createServiceClient } from "@steed/api/client";
import { openStore } from "@steed/db";
import type { DeskState } from "@steed/engine/desk";
import { localLedger } from "@steed/engine/local";
import type { ProofRequest } from "@steed/prover";
import { validBundle } from "@steed/prover";
import { prove, verifyProof } from "@steed/prover/engine";
import { assemble, localPayments } from "@steed/runtime";
import { type Receipt, receipt, xlm } from "@steed/schema";
import { checkReceipt } from "@steed/sdk/check";

const ledger = localLedger(randomBytes(32));
let now = 1800000000;
const store = await openStore({
  sqlitePath: ":memory:",
  epoch: ledger.deployment.epoch,
  clock: () => now,
});
const { app, worker } = assemble({ store, ledger, payments: localPayments() });
const origin = "http://localhost:4310";
function device() {
  let cookie = "";
  return createServiceClient<DeskState, Receipt>({
    fetch: async (path, init) => {
      const headers = new Headers(init?.headers);
      if (cookie) headers.set("cookie", cookie);
      headers.set("origin", origin);
      const result = await app.request(origin + path, { ...init, headers });
      const next = result.headers.get("set-cookie")?.split(";")[0];
      if (next) cookie = next;
      return result;
    },
  });
}
async function proof(request: ProofRequest) {
  const name = request.witness.policy;
  const base = "circuits/release/" + name;
  const { proof, publicSignals } = await prove(request, {
    vk: ledger.keys[name],
    wasm: await Bun.file(base + ".wasm").bytes(),
    zkey: await Bun.file(base + ".zkey").bytes(),
  });
  return { proof: { ...proof, curve: "bn128" as const, protocol: "groth16" as const }, publicSignals };
}
async function submit(
  device: ReturnType<typeof createServiceClient<DeskState, Receipt>>,
  runId: string,
  mutate = false,
) {
  const { state } = await device.run(runId);
  assert(state?.request);
  assert.equal(state.stage, "provable");
  assert(!("internal" in state));
  const payload = { revision: state.revision, ...(await proof(state.request)) };
  if (mutate) {
    const altered = structuredClone(payload);
    altered.publicSignals[0] = String(Number(payload.publicSignals[0]) === 0 ? 1 : 0);
    const rejected = await device.claim(runId, altered);
    assert.equal(rejected.error?.code, "INVALID_PROOF");
    assert.equal((await device.run(runId)).state?.fees.paid, state.fees.paid);
  }
  const key = crypto.randomUUID();
  const result = await device.claim(runId, payload, key);
  assert.equal(result.status, "succeeded", JSON.stringify(result));
  assert.equal((await device.claim(runId, payload, key)).operationId, result.operationId);
  const { state: after } = await device.run(runId);
  assert(after);
  const id = after.receipts.at(-1)!.publicId;
  const publicReceipt = receipt.parse(await anonymous.receipt(id));
  const serialized = JSON.stringify(publicReceipt);
  for (const word of [
    "witness",
    "reference",
    "deviation",
    "sample",
    "policySalt",
    "evidenceSalt",
    "recipients",
    "signature",
    "steps",
    '"x"',
    '"y"',
    "sensorKey",
    "ticketCommitments",
    "internal",
    "userId",
    "workspaceId",
  ]) {
    assert(!serialized.includes(word), "Private detail escaped its workspace: " + word);
  }
  assert.equal(publicReceipt.confirmed, null);
  const verdict = await checkReceipt(publicReceipt, {
    pin: ledger.deployment,
    proof: async (kind, raw) => validBundle(raw) && verifyProof(raw, ledger.keys[kind]),
    earlier: anonymous.receipt,
  });
  assert.deepEqual(verdict, {
    source: "pinned",
    economics: "valid",
    proof: "valid",
    ledger: "local",
    freshness: "unknown",
  });
  const otherProject = await checkReceipt(publicReceipt, {
    pin: { ...ledger.deployment, core: ledger.deployment.payments.verifier },
  });
  assert.equal(otherProject.source, "untrusted");
  assert.equal(publicReceipt.delta, after.receipts.at(-1)!.delta);
  assert.equal(publicReceipt.revision, state.revision + 1);
  assert(
    await verifyProof(
      { policy: state.agreement.kind, ...payloadToBundle(payload) },
      ledger.keys[state.agreement.kind],
    ),
  );
  const claim = after.history.at(-1)!;
  console.log(
    after.reference,
    after.stage,
    xlm(after.fees.paid),
    "XLM paid,",
    xlm(after.fees.held),
    "held, claim cost",
    claim.cpu,
    "instructions,",
    claim.memory,
    "bytes",
  );
  return after;
}
function payloadToBundle(payload: Awaited<ReturnType<typeof proof>>) {
  return { proof: payload.proof, publicSignals: payload.publicSignals };
}

const anonymous = device();
const second = device();
await second.guest();
async function flight(offset: boolean, trigger: boolean) {
  const first = device();
  await first.guest();
  const key = crypto.randomUUID();
  const op = await first.start({ kind: "mission", deviation: offset && !trigger }, key);
  assert.equal(op.status, "succeeded", JSON.stringify(op));
  const id = op.runId;
  assert.equal(
    (await first.start({ kind: "mission", deviation: offset && !trigger }, key)).operationId,
    op.operationId,
  );
  await assert.rejects(second.run(id));
  if (trigger) {
    now += 8;
    assert.equal((await first.command(id, "deviation")).status, "succeeded");
  }
  now += 18;
  assert(await worker.runOnce());
  const ready = await first.run(id);
  assert(ready.state?.mission?.dockSignature && ready.state.mission.sensorSignature);
  assert.equal(ready.state.stage, "provable");
  const after = await submit(first, id, offset);
  assert.equal(xlm(after.fees.paid), offset ? "75" : "100");
  assert.equal(xlm(after.fees.held), offset ? "25" : "0");
  const ref = after.receipts[0]!.publicId;
  await first.logout();
  if (offset) {
    now += 901;
    assert(await worker.runOnce());
    const r = await anonymous.receipt(ref);
    assert.equal(r.fees.held, "250000000");
    assert.equal(r.fees.refunded, "0");
    assert.equal(await worker.runOnce(), false);
  }
}
const notFound = (e: unknown) => e instanceof ClientError && e.detail.code === "NOT_FOUND";
async function repeat(first: ReturnType<typeof device>, id: string, state: DeskState) {
  const ref = state.receipts.at(-1)!.publicId;
  const before = JSON.stringify(await first.run(id));
  const events = JSON.stringify(await first.events(id));
  await assert.rejects(second.checkRepeat(id, ref), notFound);
  assert.deepEqual(await first.checkRepeat(id, ref), {
    publicId: ref,
    network: "local",
    revision: state.revision,
    ledger: null,
    reason: "STALE_REVISION",
    additionalStroops: "0",
  });
  assert(before === JSON.stringify(await first.run(id)), "Repeat changed the run");
  assert(events === JSON.stringify(await first.events(id)), "Repeat changed the event stream");
}
async function payments(rail: "x402" | "mpp") {
  const first = device();
  await first.guest();
  const op = await first.start({ kind: "payments", rail });
  assert.equal(op.status, "succeeded", JSON.stringify(op));
  const id = op.runId;
  now += 2;
  assert(await worker.runOnce());
  const ready = await first.run(id);
  assert(ready.state?.payment);
  assert.equal(ready.state.stage, "provable");
  assert.deepEqual(ready.state.payment.assessment?.billed, [0, 1, 2, 2]);
  assert.equal(ready.state.payment.report?.chargedStroops, "0");
  assert.equal(ready.state.payment.transfers.length, 3);
  assert.equal(ready.state.principal?.paid, "300000000");
  const exceeded = await first.command(id, "check-scope");
  assert.equal(exceeded.status, "succeeded");
  const denial = (await first.run(id)).state!;
  assert(denial.payment?.denied);
  assert.equal(denial.principal?.paid, "300000000");
  const partial = await submit(first, id, true);
  assert.equal(partial.fees.held, "10000000");
  assert.equal(partial.fees.paid, "30000000");
  await assert.rejects(first.checkRepeat(id, "unrelated-receipt"), notFound);
  await repeat(first, id, partial);
  if (rail === "mpp") {
    assert.equal((await first.command(id, "revoke")).status, "succeeded");
    assert.equal((await first.command(id, "repair")).error?.code, "REVOKED");
    now += 900;
    assert(await worker.runOnce());
    const closed = (await first.run(id)).state!;
    assert.equal(closed.stage, "returned");
    const r = await anonymous.receipt(closed.receipts.at(-1)!.publicId);
    assert(!r.proof && !r.evidence);
    assert.equal(r.previous, partial.receipts[0]!.publicId);
    assert.equal(r.principal?.refunded, "100000000");
    assert.equal(r.fees.refunded, "10000000");
    return;
  }
  const repair = await first.command(id, "repair");
  assert.equal(repair.status, "succeeded", JSON.stringify(repair));
  const old = await proof(partial.request!);
  const stale = await first.claim(id, { ...old, revision: 0 });
  assert.equal(stale.error?.code, "STALE_REVISION");
  const full = await submit(first, id);
  assert.equal(full.fees.held, "0");
  assert.equal(full.fees.paid, "40000000");
  assert.equal(full.principal?.paid, "400000000");
  await assert.rejects(first.checkRepeat(id, partial.receipts[0]!.publicId), notFound);
  await repeat(first, id, full);
  const final = await anonymous.receipt(full.receipts.at(-1)!.publicId);
  assert.equal(final.delta, "10000000");
  assert.equal(final.previous, partial.receipts[0]!.publicId);
  assert.deepEqual(await anonymous.latestReceipt(final.previous!), final);
  assert.equal((await anonymous.receipt(final.previous!)).revision, 1);
  assert.equal(full.payment?.transfers.length, 4);
  assert.deepEqual(full.payment?.assessment?.billed, [0, 1, 2, 3]);
  await assert.rejects(first.command(id, "repair"));
}
try {
  await flight(true, true);
  await flight(false, false);
  await payments("x402");
  await payments("mpp");
  console.log(
    "Both flight outcomes, fee-only repair, denied overspend, revocation, independent receipt reads, retry protection, exact claim replay simulations and scheduled close passed.",
  );
} finally {
  await store.close();
}
process.exit(0);
