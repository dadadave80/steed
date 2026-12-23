// SPDX-License-Identifier: GPL-3.0-only
import type { ClaimInput, Store } from "@steed/db";
import { checkClaimReplay } from "@steed/engine";
import { validBundle } from "@steed/prover";
import { prove, verifyProof } from "@steed/prover/engine";
import type { TestnetRelease } from "@steed/provision";
import { archiveReceipt, checkArchive } from "@steed/sdk";
import { CheckFailure, check, type Flags, openCase, type PaymentScenario, windows } from "./case";
import { visits } from "./payments";

export function expected(scenario: PaymentScenario) {
  return {
    paid: "30000000",
    returned: "10000000",
    principal: scenario === "partial" ? "300000000" : "400000000",
    unspent: scenario === "partial" ? "100000000" : "0",
  };
}
export async function exercise(store: Store, release: TestnetRelease, flags: Flags) {
  const { scenario } = flags;
  check(scenario === "partial" || scenario === "unfiled", "Expected a payment case");
  const { deployment: pin, keys } = release;
  const {
    worker,
    reader,
    ledger,
    files,
    runId,
    actor,
    key,
    deadline,
    waitFor,
    first,
    read,
    fetchReceipt,
  } = await openCase(store, release, flags);
  const proofBox = store.cas<ClaimInput>("window.claim");
  const repeats = store.cas<Awaited<ReturnType<typeof checkClaimReplay>>>("window.replay");
  let seen = "";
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
