// SPDX-License-Identifier: GPL-3.0-only
import type { ClaimInput, Execute, FundingRoute, Operation, Store } from "@steed/db";
import {
  checkClaimReplay,
  createEngine,
  derive,
  digest,
  releaseDir,
  type SavedState,
} from "@steed/engine";
import { validBundle } from "@steed/prover";
import { prove, verifyProof } from "@steed/prover/engine";
import { type TestnetRelease, testnetHealth, testnetServer } from "@steed/provision";
import type { Receipt } from "@steed/schema";
import { archiveReceipt, checkArchive } from "@steed/sdk";
import { gatewayFundingEffects, testnetRpc } from "@steed/sdk/rpc";
import { createTestnetLedger } from "@steed/testnet";
import { createWorker } from "@steed/worker";
import manifest from "../../../circuits/release/manifest.json";
import { buildPlan, initial } from "../../../packages/engine/src/jobs";
import { measurePayments, visits } from "./payments";

export type Scenario = "partial" | "unfiled";
export const windows = { work: 120, filing: 60 } as const;
type Flags = { scenario: Scenario; stopAfterSubmit: boolean; apple: boolean; gateway?: FundingRoute };
export class CheckFailure extends Error {}
function check(value: unknown, message: string): asserts value {
  if (!value) throw new CheckFailure(message);
}
type RunKey = { token: string; key: string };
export function expected(scenario: Scenario) {
  return {
    paid: "30000000",
    returned: "10000000",
    principal: scenario === "partial" ? "300000000" : "400000000",
    unspent: scenario === "partial" ? "100000000" : "0",
  };
}
export async function exercise(store: Store, release: TestnetRelease, flags: Flags) {
  const { scenario, gateway, apple, stopAfterSubmit } = flags;
  const { deployment: pin, authorities, accounts, keys } = release;
  const rail = scenario === "partial" ? "x402" : "mpp";
  const rpc = testnetServer();
  const reader = testnetRpc(rpc, pin);
  const assets = manifest.policies.payments;
  const readAsset = async (entry: { file: string; sha256: string }) => {
    const bytes = await Bun.file(releaseDir + "/" + entry.file).bytes();
    check(digest(bytes) === entry.sha256, "Incorrect proof artifacts");
    return bytes;
  };
  const files = {
    vk: keys.payments,
    wasm: await readAsset(assets.wasm),
    zkey: await readAsset(assets.zkey),
  };
  await testnetHealth(release, rpc);
  const state = store.cas<RunKey>("window.session");
  const audit = store.cas<string>("window.broadcast");
  // This is a separate disposable process. Only this job's fund can trigger the stop.
  const send = rpc.sendTransaction.bind(rpc);
  rpc.sendTransaction = async (tx) => {
    const op = tx.operations[0];
    const fund =
      op?.type === "invokeHostFunction" &&
      op.func.type === "hostFunctionTypeInvokeContract" &&
      op.func.invokeContract.functionName.toString() === "fund";
    const hash = Buffer.from(tx.hash()).toString("hex");
    if (fund) {
      check(!(await audit.get("hash")), "Second funding attempt blocked");
      await audit.put("hash", hash);
    }
    const result = await send(tx);
    if (fund && (result.status === "PENDING" || result.status === "DUPLICATE")) {
      check(hash === result.hash, "Funding response mismatch");
      if (stopAfterSubmit) {
        await Bun.write(
          Bun.stdout,
          JSON.stringify({ event: "interrupted-after-submit", hash, scenario }) + "\n",
        );
        process.exit(75);
      }
    }
    return result;
  };
  const ledger = createTestnetLedger({
    deployment: pin,
    authorities,
    keys,
    server: rpc,
    sponsor: accounts.sponsor,
    worker: accounts.worker,
    relayer: accounts.relayPayer,
    gateway,
  });
  await ledger.verifyDeployment();
  const engine = createEngine(ledger, { payments: measurePayments(store, release, rail, apple) });
  // Only the synthetic guest's initial window differs. No client can set a custom deadline.
  const execute: Execute<SavedState, Receipt> = async (context) => {
    if (context.kind !== "start") return engine.execute(context);
    check(
      !context.principalId &&
        context.input.kind === "payments" &&
        !context.input.approval &&
        context.input.rail === rail,
      "Unexpected owner or mandate",
    );
    const nonce = derive(authorities.secret, "sponsored", context.runId);
    const { plan, id } = buildPlan(ledger, nonce, pin.sponsor, context.input, windows);
    const result = await ledger.perform({
      id,
      history: [],
      calls: [{ action: { method: "fund", plan } }],
      context,
    });
    const state = initial(ledger, id, plan, context.input, result);
    return { state, finishAt: state.agreement.openedAt + 1, closeAt: state.agreement.claimEnd };
  };
  const worker = createWorker({ store, execute });
  let key = await state.get("guest");
  if (!key) {
    key = { token: (await store.createSession()).token, key: crypto.randomUUID() };
    await state.put("guest", key);
  }
  const session = await store.getSession(key.token);
  check(session, "The original local session is unavailable. Do not start a replacement.");
  const actor = session.actor;
  const start = await store.enqueue(
    actor,
    { kind: "start", input: { kind: "payments", rail }, key: key.key },
    gateway,
  );
  const runId = start.runId;
  const deadline = store.now() + windows.work + windows.filing + 105;
  async function waitFor(op: Operation) {
    while (op.status !== "succeeded") {
      check(op.status !== "failed", "Operation failed · " + (op.error?.code ?? "unknown"));
      check(store.now() < deadline, "Resume the same case");
      if (!(await worker.runOnce(op.operationId))) await Bun.sleep(1100);
      op = await store.getOperation(actor, op.operationId);
    }
  }
  await waitFor(start);
  const proofBox = store.cas<ClaimInput>("window.claim");
  const repeats = store.cas<Awaited<ReturnType<typeof checkClaimReplay>>>("window.replay");
  let seen = "";
  const read = async () => {
    const s = (await store.getRun<SavedState>(actor, runId)).state;
    check(s?.payment, "Missing payment state");
    return s;
  };
  const funded = await read();
  const first = funded.history.find((h) => h.method === "fund")?.confirmed;
  check(first && first.hash === (await audit.get("hash")), "Missing the submitted funding hash");
  if (gateway) {
    const fx = gatewayFundingEffects(
      await rpc.getTransaction(first.hash),
      pin,
      { method: "fund", plan: funded.internal.plan },
      gateway,
    );
    check(fx.hash === first.hash && fx.ledger === first.ledger, "Wrong historical gateway");
  }
  const fetchReceipt = (id: string) => store.getReceipt<Receipt>(id);
  while (store.now() < deadline) {
    const s = await read();
    const { agreement: a, payment: p } = s;
    check(
      p && a.workEnd - a.openedAt === windows.work && a.claimEnd - a.workEnd === windows.filing,
      "Window mismatch",
    );
    const phase = s.stage + "." + s.revision;
    if (phase !== seen)
      console.info(
        JSON.stringify({
          scenario,
          phase,
          funding: first.hash,
          closeAt: a.claimEnd,
          transfers: p.transfers.length,
          invoice: s.fees,
        }),
      );
    seen = phase;
    if (s.stage === "returned") {
      const e = expected(scenario);
      check(
        s.fees.paid === e.paid &&
          s.fees.refunded === e.returned &&
          s.principal?.paid === e.principal &&
          s.principal.refunded === e.unspent &&
          s.revision === 2,
        "Unexpected refund",
      );
      const r = s.receipts.at(-1)!;
      const archive = await archiveReceipt(await fetchReceipt(r.publicId), fetchReceipt);
      const result = await checkArchive(archive, {
        pin,
        proof: async (kind, bundle) => validBundle(bundle) && verifyProof(bundle, keys[kind]),
        settlement: reader.settlement,
      });
      check(
        result.ledger === "confirmed" &&
          result.economics === "valid" &&
          result.source === "pinned" &&
          (result.proof === "valid" || result.proof === "not-required"),
        "Check archive and ledger",
      );
      const report = p.report;
      const requests = (await visits(store).get("http")) ?? [];
      check(
        report?.status === "confirmed" &&
          report.chargedStroops === "100000" &&
          report.hash &&
          requests.filter((v) => v.authorized).length === 1 &&
          requests.some((v) => v.challenge) &&
          requests.filter((v) => v.status === 200).length >= 2 &&
          requests.every((v) => !v.hash || v.hash === report.hash) &&
          (scenario === "partial"
            ? requests.some((v) => v.dropped)
            : requests.some((v) => v.count === 4)),
        "Check report billing",
      );
      const repeat = await repeats.get("proof");
      check(repeat?.additionalStroops === "0", "Missing replay check");
      check(!(await worker.runOnce()), "Unexpected duplicate scheduler work");
      const current = await reader.readJob(a.id);
      check(current.closed && current.revision === 2, "Unexpected extra settlement");
      return {
        archive,
        summary: {
          network: "testnet",
          scenario,
          windows,
          funding: first,
          proof: s.receipts[0]?.confirmed,
          close: r.confirmed,
          fees: s.fees,
          principal: s.principal,
          repeat,
          report,
          requests,
          liveSteps: p.steps.filter((t) => t.mode === "Live AI planner").length,
          fallbackSteps: p.steps.filter((t) => t.mode === "Deterministic fallback").length,
          transfers: p.transfers.map((t) => t.confirmed?.hash),
          result,
        },
      };
    }
    if (s.revision === 0 && s.stage === "provable" && store.now() < a.claimEnd) {
      check(s.request && p.transfers.length === 3, "Initial evidence mismatch");
      let input = await proofBox.get("claim");
      if (!input) {
        const { proof, publicSignals } = await prove(s.request, files);
        input = { revision: 0, proof: { ...proof, curve: "bn128", protocol: "groth16" }, publicSignals };
        await proofBox.put("claim", input);
      }
      await waitFor(
        await store.enqueue(actor, { kind: "claims", runId, key: key.key + ".claim", input }),
      );
      continue;
    }
    if (s.stage === "held" && s.revision === 1 && store.now() < a.claimEnd) {
      const original = s.receipts[0]!;
      if (!(await repeats.get("proof")))
        await repeats.put(
          "proof",
          await checkClaimReplay(
            ledger,
            s,
            original.publicId,
            () => fetchReceipt(original.publicId),
            store.now(),
          ),
        );
      if (scenario === "unfiled" && store.now() < a.workEnd) {
        await waitFor(
          await store.enqueue(actor, { kind: "repair", runId, key: key.key + ".repair", input: {} }),
        );
        continue;
      }
    }
    // Leave the last transfer undone or deliberately withhold the final claim.
    if (!(await worker.runOnce())) await Bun.sleep(s.stage === "held" || s.revision > 0 ? 3000 : 1050);
  }
  throw new CheckFailure("Timed out. Resume the same case.");
}
