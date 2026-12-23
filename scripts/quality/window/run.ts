// SPDX-License-Identifier: GPL-3.0-only
import { isDeepStrictEqual } from "node:util";
import { type ClaimInput, ServiceError, type Store } from "@steed/db";
import { checkClaimReplay } from "@steed/engine";
import { validBundle } from "@steed/prover";
import { prove, verifyProof } from "@steed/prover/engine";
import { type TestnetRelease, testnetServer } from "@steed/provision";
import { archiveReceipt, checkArchive } from "@steed/sdk";
import {
  CheckFailure,
  check,
  type Flags,
  openCase,
  type PaymentScenario,
  separateClose,
  windows,
} from "./case";
import { type ClaimReader, recoverClaim, type Unlanded } from "./claim";
import { closeSeparately, externalRecord, watchAdoption } from "./external";
import { visits } from "./payments";

export function expected(scenario: PaymentScenario, unlanded = false) {
  check(!unlanded || scenario === "external-close", "Expected the original three-fee path");
  return {
    paid: unlanded ? "0" : "30000000",
    returned: unlanded ? "40000000" : "10000000",
    principal: scenario !== "unfiled" ? "300000000" : "400000000",
    unspent: scenario !== "unfiled" ? "100000000" : "0",
  };
}
export async function exercise(
  store: Store,
  release: TestnetRelease,
  flags: Flags,
  inspect: ClaimReader,
) {
  const { scenario } = flags;
  const independent = separateClose(scenario);
  check(scenario === "partial" || scenario === "unfiled" || independent, "Expected a payment case");
  const record = independent ? await externalRecord(store).get("only") : null;
  const revision = record?.unlanded ? 1 : 2;
  check(!record?.unlanded || scenario === "external-close", "Wrong recovery case");
  const { deployment: pin, keys } = release;
  const {
    worker,
    rpc,
    checkReadOnly,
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
  } = await openCase(store, release, flags, !!record);
  const verify = record ? await watchAdoption(store, release, rpc, runId, record) : null;
  const proofBox = store.cas<ClaimInput>("window.claim");
  const repeats = store.cas<Awaited<ReturnType<typeof checkClaimReplay>>>("window.replay");
  const claimKey = `${key.key}.claim`;
  if (record?.unlanded) {
    const previous = await inspect(store, {
      actor,
      runId,
      jobId: record.id,
      key: claimKey,
      input: await proofBox.get("claim"),
    });
    check(isDeepStrictEqual(previous?.unlanded, record.unlanded), "Original relay decision is missing");
  }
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
    if (independent) {
      check(
        p.rail === "x402" &&
          (!record || (record.id === a.id && (s.revision === revision - 1 || s.revision === revision))),
        "Wrong case after restart",
      );
    }
    if (s.stage === "returned") {
      const e = expected(scenario, !!record?.unlanded);
      check(
        s.fees.paid === e.paid &&
          s.fees.refunded === e.returned &&
          s.principal?.paid === e.principal &&
          s.principal.refunded === e.unspent &&
          s.revision === revision,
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
          (scenario !== "unfiled"
            ? requests.some((v) => v.dropped)
            : requests.some((v) => v.count === 4)),
        "Check report billing",
      );
      const repeat = await repeats.get("proof");
      // A restart after the deadline can no longer simulate a stale open claim.
      check((independent && !repeat) || repeat?.additionalStroops === "0", "Missing replay check");
      check(!(await worker.runOnce()), "Unexpected duplicate scheduler work");
      checkReadOnly();
      let adoption: Awaited<ReturnType<NonNullable<typeof verify>>> | undefined;
      if (independent) {
        check(
          verify &&
            archive.history.length === revision - 1 &&
            report.rail === "x402" &&
            (!record?.unlanded ||
              (archive.receipt.proof === null &&
                archive.receipt.previous === null &&
                result.proof === "not-required")),
          "Missing separate closing evidence",
        );
        check(
          (await store.getEvents(actor, runId)).filter((e) => e.type === "reserve.returned").length ===
            1,
          "Expected one application refund event",
        );
        adoption = await verify(await read(), archive.history[0], archive.receipt);
      }
      const current = await reader.readJob(a.id);
      check(current.closed && current.revision === revision, "Unexpected extra settlement");
      return {
        archive,
        summary: {
          network: "testnet",
          scenario,
          windows,
          funding: first,
          proof: record?.unlanded ? null : s.receipts[0]?.confirmed,
          close: r.confirmed,
          adoption,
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
    let unlanded: Unlanded | null = null;
    if (independent && !record && s.revision === 0 && s.stage === "provable") {
      const status = await recoverClaim(
        inspect,
        store,
        {
          actor,
          runId,
          jobId: a.id,
          key: claimKey,
          input: await proofBox.get("claim"),
        },
        worker.runOnce,
        a.claimEnd,
        scenario === "external-close",
      );
      if (status === "resuming") continue;
      unlanded = status;
    }
    if (!record && !unlanded && s.revision === 0 && s.stage === "provable" && store.now() < a.claimEnd) {
      check(s.request && p.transfers.length === 3, "Initial evidence mismatch");
      let input = await proofBox.get("claim");
      if (!input) {
        const { proof, publicSignals } = await prove(s.request, files);
        input = { revision: 0, proof: { ...proof, curve: "bn128", protocol: "groth16" }, publicSignals };
        await proofBox.put("claim", input);
      }
      check(store.now() < a.claimEnd, "Filing expired before the proof was ready");
      const claim = await store.enqueue(actor, { kind: "claims", runId, key: claimKey, input });
      if (!independent) await waitFor(claim);
      continue;
    }
    if (!record && s.stage === "held" && s.revision === 1 && store.now() < a.claimEnd) {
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
    if (independent && !record && (unlanded || (s.stage === "held" && s.revision === 1))) {
      check(
        p.transfers.length === 3 &&
          s.receipts.length === (unlanded ? 0 : 1) &&
          p.report?.rail === "x402",
        "Missing the paid partial case",
      );
      // Keep the ordinary scheduler completely idle while the independent payer closes.
      if (store.now() >= a.claimEnd) {
        const closed = await closeSeparately(
          store,
          release,
          testnetServer(),
          runId,
          unlanded ? { state: s, unlanded } : await fetchReceipt(s.receipts[0]!.publicId),
        ).catch((error) => {
          // Only reconcile the exact journaled hash while the RPC result is pending.
          if (error instanceof ServiceError && error.code === "PENDING_CHAIN") return null;
          throw error;
        });
        if (closed) {
          console.info(
            JSON.stringify({ scenario, phase: "independent-close", confirmed: closed.confirmed }),
          );
          return { reopen: true } as const;
        }
      }
      await Bun.sleep(2500);
      continue;
    }
    // Leave the last transfer undone or deliberately withhold the final claim.
    if (!(await worker.runOnce())) await Bun.sleep(s.stage === "held" || s.revision > 0 ? 3000 : 1050);
    checkReadOnly();
  }
  throw new CheckFailure("Timed out. Resume the same case.");
}
