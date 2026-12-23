// SPDX-License-Identifier: GPL-3.0-only
import { type ClaimInput, ServiceError, type Store } from "@steed/db";
import { validBundle } from "@steed/prover";
import { prove, verifyProof } from "@steed/prover/engine";
import type { TestnetRelease } from "@steed/provision";
import { archiveReceipt, checkArchive } from "@steed/sdk";
import { check, type Flags, flightWindows, openCase } from "./case";
import { checkFlightControl } from "./flight-controls";

type Observation = Awaited<ReturnType<typeof checkFlightControl>>;

export async function flightCase(store: Store, release: TestnetRelease, flags: Flags) {
  const { scenario } = flags;
  check(scenario === "late-dock" || scenario === "missing-dock", "Expected a flight");
  const recover = scenario === "late-dock";
  const { deployment: pin, keys } = release;
  const {
    rpc,
    reader,
    ledger,
    files,
    first,
    worker,
    key,
    actor,
    runId,
    read,
    fetchReceipt,
    waitFor,
    deadline,
  } = await openCase(store, release, flags);
  const proofBox = store.cas<ClaimInput>("window.claim");
  const checks = store.cas<Observation>("window.controls");
  const races = store.cas<boolean>("window.races");
  const { agreement: a, mission: m } = await read();
  check(
    m &&
      m.deviation &&
      a.workEnd - a.openedAt === flightWindows.work &&
      a.claimEnd - a.workEnd === flightWindows.filing,
    "Window mismatch",
  );
  const control = async (kind: Observation["kind"], at?: number) => {
    if (await checks.get(kind)) return;
    const result = await checkFlightControl(rpc, ledger, await read(), kind, at);
    await checks.put(kind, result);
    console.info(JSON.stringify({ scenario, unsigned: result }));
  };
  console.info(JSON.stringify({ scenario, funding: first, workEnd: a.workEnd, closeAt: a.claimEnd }));
  while (store.now() < deadline) {
    const s = await read();
    const now = store.now();
    if (s.stage === "returned") {
      await control("close-again");
      const r = s.receipts.at(-1)!;
      const archive = await archiveReceipt(await fetchReceipt(r.publicId), fetchReceipt);
      const result = await checkArchive(archive, {
        pin,
        proof: async (kind, bundle) => validBundle(bundle) && verifyProof(bundle, keys[kind]),
        settlement: reader.settlement,
      });
      const current = await reader.readJob(a.id);
      const revoke = s.history.find((h) => h.method === "revoke")?.confirmed;
      const seal = s.history.find((h) => h.method === "seal")?.confirmed;
      const proof = s.history.find((h) => h.method === "claim")?.confirmed;
      const controls: Observation[] = [];
      const required: Observation["kind"][] = recover
        ? ["incomplete", "wrong-dock", "revoked", "handoff", "rewrite", "other-flight", "close-again"]
        : ["incomplete", "close-again"];
      for (const kind of required) {
        const observation = await checks.get(kind);
        check(observation?.kind === kind, "Control history incomplete. Check the final refund.");
        controls.push(observation);
      }
      check(
        result.ledger === "confirmed" &&
          result.economics === "valid" &&
          result.source === "pinned" &&
          (result.proof === "valid" || result.proof === "not-required"),
        "Check archive and ledger",
      );
      check(
        current.closed &&
          current.revision === s.revision &&
          s.fees.held === "0" &&
          s.principal === null &&
          !(await worker.runOnce()),
        "Unexpected final job state",
      );
      const concurrentClaim = (await races.get("claim")) ?? false;
      const concurrentClose = (await races.get("close")) ?? false;
      check(
        concurrentClose &&
          (recover
            ? revoke &&
              revoke.closedAt > m.endsAt &&
              revoke.closedAt < a.workEnd &&
              seal &&
              seal.closedAt >= a.workEnd &&
              seal.closedAt < a.claimEnd &&
              proof &&
              concurrentClaim &&
              s.evidence?.observedAt === m.endsAt &&
              Number(current.observed) === m.endsAt &&
              current.count === 1 &&
              s.revision === 2 &&
              s.fees.paid === "750000000" &&
              s.fees.refunded === "250000000"
            : !seal &&
              !revoke &&
              !proof &&
              current.count === 0 &&
              s.revision === 1 &&
              s.fees.paid === "0" &&
              s.fees.refunded === "1000000000"),
        "The time-sensitive case did not finish as scheduled. Inspect the final job before using it.",
      );
      return {
        archive,
        summary: {
          network: "testnet",
          scenario,
          windows: flightWindows,
          funding: first,
          workEnd: a.workEnd,
          claimEnd: a.claimEnd,
          revoke,
          seal,
          proof,
          close: r.confirmed,
          fees: s.fees,
          controls,
          concurrentClaim,
          concurrentClose,
          result,
        },
      };
    }
    if (now >= a.claimEnd) {
      if (!(await races.get("close"))) {
        // Two independent deliveries race to lease one scheduled close. A retry of
        // an already leased operation can never allocate a second payment.
        const jobs = await Promise.all([worker.runOnce(), worker.runOnce()]);
        check(jobs.filter(Boolean).length <= 1, "Multiple concurrent close leases");
        if (jobs.some(Boolean)) await races.put("close", true);
        else await Bun.sleep(1000);
      } else if (!(await worker.runOnce())) await Bun.sleep(1100);
      continue;
    }
    if (now <= m.endsAt + 2) {
      await Bun.sleep(900);
      continue;
    }
    if (s.stage === "executing" && !s.revoked) {
      await control("incomplete");
      if (recover) {
        await waitFor(
          await store.enqueue(actor, { kind: "revoke", input: {}, runId, key: key.key + ".revoke" }),
        );
        continue;
      }
    }
    if (!recover || s.stage === "held" || now < a.workEnd) {
      // The test controls when evidence is filed. It never advances the ledger clock.
      await Bun.sleep(1250);
      continue;
    }
    if (s.stage === "executing" && s.revoked) {
      const revoked = s.history.find((h) => h.method === "revoke")?.confirmed;
      check(
        revoked && revoked.closedAt > m.endsAt && revoked.closedAt < a.workEnd,
        "Expected revocation after the original handoff",
      );
      await control("revoked", revoked.closedAt);
      await control("wrong-dock");
      await control("handoff");
      await waitFor(
        await store.enqueue(actor, { kind: "finish", input: {}, runId, key: key.key + ".dock" }),
      );
      continue;
    }
    check(
      s.stage === "provable" && s.request && s.evidence?.observedAt === m.endsAt,
      "Missing the original flight",
    );
    await control("rewrite");
    await control("other-flight");
    let input = await proofBox.get("proof");
    if (!input) {
      const { proof, publicSignals } = await prove(s.request, files);
      input = { revision: 0, proof: { ...proof, curve: "bn128", protocol: "groth16" }, publicSignals };
      await proofBox.put("proof", input);
    }
    const claim = { kind: "claims", input, runId, key: key.key + ".claim" } as const;
    const [op, retry] = await Promise.all([store.enqueue(actor, claim), store.enqueue(actor, claim)]);
    check(op.operationId === retry.operationId, "Repeated claim allocated another operation");
    let refused = false;
    try {
      await store.enqueue(actor, { ...claim, key: key.key + ".competing" });
    } catch (error) {
      if (error instanceof ServiceError && error.code === "OPERATION_PENDING") refused = true;
      else throw error;
    }
    check(refused, "Competing claim was not refused");
    await races.put("claim", true);
    await waitFor(op);
  }
  throw Error("Window elapsed");
}
