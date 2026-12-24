"use client";
import type { Deployment } from "@steed/schema";
import { proofBundle, TERMS, xlm } from "@steed/schema";
import type { DispatchPin } from "@steed/sdk/dispatch";
import { budgetWork, type WorkAction, type WorkStatus } from "@steed/sdk/dispatch-work";
import { ArrowRight, Check, Download, RefreshCcw, ShieldCheck } from "lucide-react";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { checkJob, type StipendPlan, workProof } from "../lib/budget-plan";
import { protectedPreview } from "../lib/mode";
import { saveFile } from "../lib/receipts";
import { InputNotice, walletNotice } from "../lib/wallet-review";
import { CopyValue, mediumDate, Spinner } from "./parts";
import type { useWalletReview } from "./wallet-review";

type Props = {
  release: Deployment;
  budget: DispatchPin;
  local: StipendPlan;
  review: ReturnType<typeof useWalletReview>;
  locked: boolean;
  onReset: () => void;
};
export function BudgetWork({ release, budget, local, review, locked, onReset }: Props) {
  const [status, record] = useState<WorkStatus>();
  const [activity, set] = useState("");
  const [error, fail] = useState("");
  const active = useRef<AbortController | null>(null);
  useEffect(
    () => () => {
      active.current?.abort();
    },
    [],
  );
  const client = () => budgetWork(release, budget.address);
  const busy = locked || !!activity || review.blocked;
  const isWorker = review.wallet?.address === local.plan.worker;
  const canPay =
    status &&
    isWorker &&
    !status.revoked &&
    !status.closed &&
    status.ledgerTime < status.workEnd &&
    status.count < TERMS.count;
  const additional = status ? BigInt(status.count) * TERMS.commission - BigInt(status.paid) : 0n;
  const canClaim = status && !status.closed && additional > 0n && status.ledgerTime < status.claimEnd;

  async function refresh() {
    if (active.current) return;
    const request = new AbortController();
    active.current = request;
    set("Reading the funded job…");
    fail("");
    try {
      const next = await client().read(local.id);
      checkJob(next, local);
      if (!request.signal.aborted) record(next);
    } catch (e) {
      if (!request.signal.aborted) {
        record(undefined);
        fail(
          e instanceof InputNotice
            ? e.message
            : "No matching active record was confirmed. Check that this job has launched on the same Testnet contract, then refresh.",
        );
      }
    } finally {
      if (!request.signal.aborted) {
        active.current = null;
        set("");
      }
    }
  }
  async function reviewAction(action: WorkAction) {
    return review.prepare(async (signer) => {
      const c = client();
      const request = await c.prepare(signer, action);
      return {
        request,
        label: action.method === "pay_once" ? "Pay stipend " + (action.index + 1) : "Claim earned fees",
        target: release.core,
        check: (signed) => c.checkSigned(request, signed),
        submit: (signed) => c.submit(request, signed),
        refresh,
      };
    });
  }
  async function prove() {
    if (!status || !canClaim || busy || active.current) return;
    const controller = new AbortController();
    active.current = controller;
    const { signal } = controller;
    set("Preparing a local proof…");
    fail("");
    try {
      const latest = await client().read(local.id);
      if (signal.aborted) return;
      checkJob(latest, local);
      record(latest);
      if (latest.revision !== status.revision || latest.root !== status.root)
        throw new InputNotice("The job changed. Review the updated balance before proving again.");
      const request = workProof(latest, local);
      const { proveInWorker } = await import("@steed/prover-worker");
      if (signal.aborted) return;
      const bundle = proofBundle.parse(
        await proveInWorker(request, {
          manifestSha256: process.env.NEXT_PUBLIC_PROOFS_HASH!,
          protectedPreview: protectedPreview(),
          splitLargeAssets: process.env.NEXT_PUBLIC_SPLIT_PROOFS === "1",
          signal,
          onProgress: ({ phase }) => {
            if (!signal.aborted)
              set(
                phase === "loading"
                  ? "Loading proof tools…"
                  : phase === "proving"
                    ? "Proving recorded tickets locally…"
                    : "Verifying the claim…",
              );
          },
        }),
      );
      if (signal.aborted) return;
      if (
        bundle.policy !== "payments" ||
        bundle.publicSignals[0] !== String(latest.count) ||
        bundle.publicSignals[1] !== latest.plan.policyRoot ||
        bundle.publicSignals[2] !== latest.root
      )
        throw new InputNotice("The proof does not match this job. No signature was requested.");
      active.current = null;
      set("");
      await reviewAction({ method: "claim", id: latest.id, prior: latest.revision, bundle });
    } catch (e) {
      if (!signal.aborted) fail(walletNotice(e));
    } finally {
      if (!signal.aborted) {
        active.current = null;
        set("");
      }
    }
  }
  function nextPayment() {
    if (!status || !canPay || busy) return;
    const ticket = local.file.tickets[status.count]!;
    void reviewAction({
      method: "pay_once",
      id: status.id,
      index: status.count,
      to: ticket.to,
      salt: ticket.salt,
    });
  }
  return (
    <section className="direct-pane budget-work" aria-label="Stipend job">
      <div className="budget-row">
        <h2>Stipend job</h2>
        <button type="button" className="text-btn" disabled={busy} onClick={onReset}>
          Clear plan
        </button>
      </div>
      <p>
        The private file stays in memory. Each signed payment publishes one recipient, amount and ticket
        opening. A separate claim pays the operator.
      </p>
      <dl className="direct-values">
        <div>
          <dt>Agreement</dt>
          <dd>
            <CopyValue value={local.id} label="active stipend agreement" />
          </dd>
        </div>
        <div>
          <dt>Worker</dt>
          <dd>
            <CopyValue value={local.plan.worker} label="stipend worker" />
          </dd>
        </div>
        <div>
          <dt>Operator</dt>
          <dd>
            <CopyValue value={local.plan.operator} label="stipend operator" />
          </dd>
        </div>
      </dl>
      <div className="budget-row">
        <button
          type="button"
          className={status ? "btn ghost" : "btn secondary"}
          disabled={busy}
          onClick={refresh}
        >
          <RefreshCcw size={16} aria-hidden />
          {status ? "Refresh job" : "Read funded job"}
        </button>
        <button
          type="button"
          className="text-btn"
          onClick={() => saveFile(local.file, "plan-" + local.id.slice(0, 10))}
        >
          <Download size={16} aria-hidden /> Private plan
        </button>
      </div>
      <div role="status">
        {activity && (
          <p>
            <Spinner />
            {activity}
          </p>
        )}
      </div>
      {error && <p role="alert">{error}</p>}
      {status && (
        <>
          <p className="budget-eyebrow">
            Ledger {status.ledger} ·{" "}
            {status.closed
              ? "Closed"
              : status.revoked
                ? "Spending stopped"
                : "Revision " + status.revision}
          </p>
          <ol className="budget-ticket-list">
            {local.file.tickets.map(({ to }, i) => (
              <li key={to}>
                <span>{i + 1}</span>
                <CopyValue value={to} label={"recipient " + (i + 1)} />
                {i < status.count ? (
                  <strong>
                    <Check size={15} aria-hidden />
                    10 XLM sent
                  </strong>
                ) : (
                  <span>Unpaid</span>
                )}
              </li>
            ))}
          </ol>
          <dl className="direct-values">
            <div>
              <dt>Agent fees paid</dt>
              <dd>{xlm(status.paid)} of 4 XLM</dd>
            </div>
            <div>
              <dt>Work ends</dt>
              <dd>{mediumDate(status.workEnd)}</dd>
            </div>
            <div>
              <dt>Filing closes</dt>
              <dd>{mediumDate(status.claimEnd)}</dd>
            </div>
          </dl>
          {canPay ? (
            <button type="button" className="btn primary" onClick={nextPayment} disabled={busy}>
              Review stipend {status.count + 1} · 10 XLM <ArrowRight size={16} aria-hidden />
            </button>
          ) : (
            status.count < 4 &&
            !isWorker &&
            !status.revoked &&
            status.ledgerTime < status.workEnd && (
              <p>Connect the named worker wallet to send each stipend.</p>
            )
          )}
          {canClaim ? (
            <button
              type="button"
              className="btn secondary"
              disabled={busy || !review.wallet}
              onClick={prove}
            >
              <ShieldCheck size={17} aria-hidden /> Prove and review {xlm(additional)} XLM in fees
            </button>
          ) : null}
          {status.closed ? (
            <p>This job has closed. The funds already paid stay with each recipient and the operator.</p>
          ) : (
            <Link className="inline-link" href={"/recover?owner=" + budget.owner + "&id=" + local.id}>
              Check for unused funds <ArrowRight aria-hidden size={16} />
            </Link>
          )}
        </>
      )}
    </section>
  );
}
