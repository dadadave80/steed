"use client";
import { type ClaimReplay, ClientError } from "@steed/api/client";
import type { DeskState, Rail, ReceiptSummary } from "@steed/engine/desk";
import { type Receipt, TERMS, xlm } from "@steed/schema";
import {
  ArrowRight,
  ArrowUpRight,
  Check,
  ChevronRight,
  Eye,
  FileSearch,
  RefreshCw,
  ShieldBan,
  ShieldCheck,
  TriangleAlert,
} from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { fundingIssue } from "../lib/funding";
import {
  activityLabel,
  paymentWindow,
  pendingLabel,
  toolStatus,
  visibleTransfers,
} from "../lib/progress";
import { returnedAmount } from "../lib/receipts";
import { CaseFooter, CaseRecords, Deadline, LoadingCase } from "./cases";
import { FundingNotice } from "./funding-notice";
import { Details, Drawer, feedback, Spinner, Transaction } from "./parts";
import { PaymentGraph } from "./payment-graph";
import { type DeskRun, useActions, useNow, useRun, useWorkspace } from "./workspace";
import "./payments.css";

type Panel = "terms" | "repair" | "agent" | "revoke" | "history" | "preview" | "scope" | null;

export function PaymentFees({
  state: s,
  total,
  expired,
  settling,
}: {
  state?: Pick<DeskState, "fees" | "stage" | "revoked">;
  total: number;
  expired: boolean;
  settling: DeskRun["settling"];
}) {
  const claiming = settling === "claim" && s?.stage === "provable";
  const ready = s?.stage === "provable" && !expired && !settling;
  const showClaim = claiming || ready;
  const paid = BigInt(s?.fees.paid ?? 0);
  const outstanding = BigInt(total) * TERMS.commission - paid;
  const remaining = BigInt(TERMS.count - total) * TERMS.commission;
  return (
    <div className="fee-budget">
      <h2>{!s ? "Example agent fee" : ready ? "Eligible agent fee" : "Agent fee"}</h2>
      <div className="fee-amount">
        {xlm(!s || showClaim ? outstanding : paid)} XLM{" "}
        <span>{!s ? "earned" : claiming ? "pending" : ready ? "eligible" : "paid"}</span>
      </div>
      {s?.stage === "returned" ? (
        <div className="fee-hold">Fee refund · {xlm(s.fees.refunded)} XLM</div>
      ) : settling === "refund" && s ? (
        <div className="fee-hold">{xlm(s.fees.held)} XLM fee refund pending</div>
      ) : expired && s && !claiming ? (
        <div className="fee-hold">{xlm(s.fees.held)} XLM fee refund due</div>
      ) : !s || s.stage === "held" || (showClaim && remaining > 0n) || s.stage === "revoked" ? (
        <div className="fee-hold">
          {xlm(!s || showClaim ? remaining : s.fees.held)} XLM {ready ? "would remain" : "held"}
        </div>
      ) : showClaim && paid > 0n ? (
        <p className="muted">{xlm(paid)} XLM already paid</p>
      ) : s.stage === "paid" ? (
        <div className="fee-settled">
          <ShieldCheck size={22} />
          All stipends paid
        </div>
      ) : (
        <p className="muted">{xlm(s.fees.held)} XLM reserved</p>
      )}
      {s?.revoked && <p className="warn">Authority revoked</p>}
    </div>
  );
}

export function Payments({ id }: { id?: string }) {
  const w = useWorkspace();
  const run = useRun(id);
  const actions = useActions(run.data);
  const now = useNow();
  const [rail, setRail] = useState<Rail>("x402");
  const [panel, setPanel] = useState<Panel>(null);
  if (id && !run.data?.state) return <LoadingCase run={run.data} error={run.error} />;
  const s = run.data?.state ?? undefined;
  if (s && !s.payment)
    return (
      <div className="empty-page">
        <h1>This case is a flight</h1>
        <p>Its evidence is on the mission map.</p>
        <Link className="btn primary" href={"/missions/" + id}>
          Open mission
        </Link>
      </div>
    );
  const p = s?.payment;
  const current = s?.receipts.at(-1);
  const progress = run.data?.progress;
  const settling = pendingLabel(run.data?.settling);
  const total = s ? visibleTransfers(p, progress).size : 3;
  const served = p?.report;
  const terminal = !!run.data?.terminal;
  const partial = s?.stage === "held";
  const { workExpired, expired, ready, canRepair } = paymentWindow(s, now);
  const fundingLimit = fundingIssue(w.network, "payments");
  const launchable = !w.offline && !fundingLimit && w.network?.rails.includes(rail);
  const blocked = !!actions.busy || !!progress || !!settling;
  const local = w.network?.network === "local";
  const openRail = p?.rail ?? rail;
  const finish = () => {
    setPanel(null);
    void actions.start({ kind: "payments", rail });
  };
  const op = (kind: "repair" | "revoke" | "check-scope" | "finish") => {
    setPanel(kind === "check-scope" ? "scope" : null);
    void actions.command(kind);
  };
  const title = s ? "Payment run " + s.reference.slice(4) : "Stipend payments";
  const paymentAction = () => {
    if (!s)
      return (
        <button
          className="btn primary"
          disabled={blocked || !launchable}
          type="button"
          onClick={() => setPanel("terms")}
        >
          Review mandate
          <ArrowRight />
        </button>
      );
    if (settling)
      return (
        <div className="agent-running" role="status">
          <Spinner />
          {settling}
        </div>
      );
    if (progress)
      return (
        <div className="agent-running" role="status">
          <Spinner /> {activityLabel(progress, total)}…
        </div>
      );
    if (expired)
      return (
        <button
          className="btn primary"
          type="button"
          disabled={blocked}
          onClick={() => actions.command("close")}
        >
          Return unearned funds
        </button>
      );
    if (ready)
      return (
        <button className="btn primary" type="button" disabled={blocked} onClick={actions.claim}>
          {current ? "Prove and release 1 XLM" : "Prove and settle fees"}
          <ArrowRight />
        </button>
      );
    if (canRepair)
      return (
        <button
          className="btn primary"
          type="button"
          disabled={blocked}
          onClick={() => setPanel("repair")}
        >
          Review missing payment
          <ArrowRight />
        </button>
      );
    if (s.stage === "executing")
      return now > s.agreement.openedAt + 18 ? (
        <button type="button" className="btn primary" disabled={blocked} onClick={() => op("finish")}>
          Check payment status
          <RefreshCw />
        </button>
      ) : (
        <div className="agent-running" role="status">
          <Spinner />
          Running payment agent…
        </div>
      );
    return current ? (
      <Link className="btn primary" href={"/r/" + current.publicId}>
        Open public receipt
        <ArrowUpRight />
      </Link>
    ) : (
      <Link className="btn ghost" href="/app">
        Back to desk
      </Link>
    );
  };
  return (
    <div className="payment-page">
      <section className="payment-title">
        <div>
          <h1>{title}</h1>
          <p>{s ? "Autonomous agent · Operator view" : "Example · Four training stipends of 10 XLM"}</p>
        </div>
        <div className="row">
          <a href="#payment-terms" className="text-btn fee-jump">
            {s ? "Agent fee" : "Payment terms"}
          </a>
          {s && (
            <Link href="/payments" className="text-btn">
              New run
            </Link>
          )}
          {current ? null : s ? (
            <button type="button" className="btn ghost small" onClick={() => setPanel("preview")}>
              <Eye />
              Preview receipt
            </button>
          ) : (
            <Link className="btn ghost small" href="/docs#payments">
              <FileSearch />
              How it works
            </Link>
          )}
        </div>
      </section>
      <div className="payment-work">
        <PaymentGraph
          key={s?.reference ?? "new"}
          payment={p ?? null}
          preview={!s}
          progress={progress}
          workClosed={workExpired || !!s?.revoked || terminal}
          feesAtClose={s?.stage === "returned" ? s.fees.paid : undefined}
        />
        <section className="fee-side" id="payment-terms" aria-label="Operator fee and next step">
          <PaymentFees state={s} total={total} expired={expired} settling={run.data?.settling} />
          <Details
            rows={[
              ["Mandate", "4 transfers"],
              [s ? "Recorded" : "Example result", total + " of 4"],
              ["Fee per transfer", "1 XLM"],
              s
                ? [
                    "Principal paid",
                    s.principal
                      ? (progress ? String(total * 10) : xlm(s.principal.paid)) + " of 40 XLM"
                      : "Outside escrow",
                  ]
                : null,
              s?.stage === "returned" && s.principal
                ? ["Principal returned", xlm(s.principal.refunded) + " XLM"]
                : null,
              s?.stage === "returned" ? ["Total returned", xlm(returnedAmount(s)) + " XLM"] : null,
              s
                ? [
                    "Report",
                    served
                      ? served.status === "rehearsal"
                        ? "Rehearsal · unpaid"
                        : xlm(served.chargedStroops) + " XLM"
                      : p
                        ? toolStatus(p, progress)
                        : "Awaiting payment",
                  ]
                : null,
            ]}
          />
          {!s && (
            <div className="rail-select">
              <span>Report via</span>
              <fieldset className="switch" aria-label="Report payment protocol">
                {(["x402", "mpp"] as const).map((value) => (
                  <button
                    type="button"
                    key={value}
                    disabled={blocked || !w.network?.rails.includes(value)}
                    onClick={() => setRail(value)}
                    aria-pressed={rail === value}
                  >
                    {value === "mpp" ? "MPP" : "x402"}
                  </button>
                ))}
              </fieldset>
            </div>
          )}
          {s && p && (
            <div className="agent-details">
              <button className="drawer-link" type="button" onClick={() => setPanel("agent")}>
                <span>{p.steps.at(-1)?.mode ?? "Agent activity"}</span>
                <ChevronRight size={18} />
              </button>
              <button className="drawer-link" type="button" onClick={() => setPanel("history")}>
                <span>Agreement and evidence</span>
                <ChevronRight size={18} />
              </button>
            </div>
          )}
          <div className="fee-actions">
            {s && !terminal && !settling && <Deadline state={s} now={now} />}
            {!s && (
              <p className="muted">
                {local
                  ? "Local simulation. No report charge."
                  : "Report budget up to 0.01 XLM, separate from fees."}
              </p>
            )}
            {w.offline && (
              <p role="alert" className="alert">
                Service unavailable.{" "}
                <button type="button" className="text-btn" onClick={w.retry}>
                  Reconnect
                </button>
              </p>
            )}
            {!w.offline && !s && <FundingNotice message={fundingLimit} retry={w.retry} />}
            {p?.reportStatus === "unresolved" && (
              <p role="alert" className="warn">
                Report charge unresolved. No new charge will be requested.
              </p>
            )}
            {paymentAction()}
            {!progress && (!settling || actions.proving) && feedback(actions)}
            {id && s && current?.action === "claim" && (partial || s.stage === "paid") && (
              <RepeatClaim
                key={current.publicId}
                id={id}
                receipt={current}
                network={s.agreement.network}
                disabled={blocked || w.offline}
              />
            )}
          </div>
        </section>
      </div>
      <CaseFooter
        state={s}
        primaryReceipt={!!current && !progress && !settling && !expired && !ready && !canRepair}
      />
      {s && !terminal && (
        <div className="mandate-controls">
          <button
            type="button"
            className="text-btn"
            disabled={blocked}
            aria-haspopup="dialog"
            onClick={() => op("check-scope")}
          >
            <ShieldBan size={17} />
            Try exceeding the mandate
          </button>
          {!s.revoked && !workExpired && (
            <button
              type="button"
              className="text-btn"
              disabled={blocked}
              onClick={() => setPanel("revoke")}
            >
              Revoke authority
            </button>
          )}
        </div>
      )}
      <Drawer
        open={panel !== null}
        title={
          panel === "scope"
            ? "Spending limit check"
            : panel === "repair"
              ? "Complete payment 04"
              : panel === "agent"
                ? "Agent activity"
                : panel === "terms"
                  ? "Review payment mandate"
                  : panel === "revoke"
                    ? "Revoke authority"
                    : panel === "preview"
                      ? "Receipt preview"
                      : "Agreement and evidence"
        }
        onClose={() => setPanel(null)}
        footer={
          panel === "terms" ? (
            <>
              <FundingNotice message={fundingLimit} retry={w.retry} />
              <button
                className="btn primary"
                disabled={blocked || !launchable}
                type="button"
                onClick={finish}
              >
                Fund and run agent
                <ArrowRight />
              </button>
            </>
          ) : panel === "repair" ? (
            <button
              type="button"
              className="btn primary"
              disabled={blocked || !canRepair}
              onClick={() => op("repair")}
            >
              Complete payment
              <ArrowRight />
            </button>
          ) : (
            panel === "revoke" && (
              <>
                <button
                  type="button"
                  className="btn primary"
                  disabled={blocked}
                  onClick={() => op("revoke")}
                >
                  Revoke this mandate
                </button>
                <button type="button" className="btn ghost" onClick={() => setPanel(null)}>
                  Keep mandate active
                </button>
              </>
            )
          )
        }
      >
        <div className="stack">
          {panel === "terms" && (
            <>
              <p>
                Fund four training stipends. Each distinct transfer earns 1 XLM if the provider proves it
                in time. The first invoice repeats payment 03.
              </p>
              <Details
                rows={[
                  ["Execution", local ? "Local rehearsal" : "Stellar Testnet"],
                  ["Beneficiaries", "4 × 10 XLM"],
                  ["Operator fees", "4 × 1 XLM"],
                  ["Total reserve", "44 XLM"],
                  [
                    "Report · " + (rail === "x402" ? "x402" : "MPP"),
                    local ? "Unpaid preview" : "Up to 0.01 XLM",
                  ],
                  ["Evidence", "Contract recorded"],
                  ["Work window", `${TERMS.workSeconds / 60} minutes`],
                  [
                    "Claim window",
                    `${(TERMS.workSeconds + TERMS.filingSeconds) / 60} minutes from funding`,
                  ],
                ]}
              />
              <p className="muted">
                Only approved recipients can be paid. The agent pauses before payment 04. Revocation
                stops new payments. Finish payments before work ends and file proof before claims close.
                The sponsor can recover unused funds and unearned fees after the deadline.
              </p>
              <p className="muted">
                {local
                  ? "The local host simulates authorization. The planner uses deterministic rules unless a model is connected."
                  : "The sponsor supplies Testnet funds. Transfers, their addresses, amounts and timing are visible on Stellar."}
              </p>
            </>
          )}
          {panel === "preview" && s && (
            <>
              <p>
                This private preview is not a settlement receipt. A public record will be created only
                after settlement.
              </p>
              <Details
                rows={[
                  ["Provider fee", "1 XLM per transfer"],
                  ["Recorded", total + " of 4"],
                  ["Reserve", "4 XLM"],
                  ["Evidence", "Contract recorded"],
                ]}
              />
              <p>
                Individual ticket labels and invoice links stay in the private view. Stellar transfers
                remain visible on the network.
              </p>
            </>
          )}
          {panel === "repair" && s && p && (
            <>
              <p>
                Invoice rows 03 and 04 refer to the same transfer. Recipient 04 has received nothing.
                Complete the remaining authorized ticket once.
              </p>
              <Details
                rows={[
                  ["Principal left", xlm(s.principal!.held) + " XLM"],
                  ["Additional fee after proof", "1 XLM"],
                  ["Report", local ? "Unpaid rehearsal" : "Reuse original purchase"],
                  ["New funding", "0 XLM"],
                ]}
              />
              {canRepair ? (
                <p className="muted">
                  Steed checks for pending transfers before signing. Complete the payment before work
                  ends and file proof before claims close.
                </p>
              ) : (
                <p className="warn" role="status">
                  {workExpired
                    ? "The work window has ended."
                    : "This mandate no longer allows a new payment."}
                </p>
              )}
            </>
          )}
          {panel === "history" && s && <CaseRecords s={s} />}
          {panel === "agent" && p && (
            <>
              <h3>Reconciliation report</h3>
              <Details
                rows={[
                  ["Protocol", openRail === "x402" ? "x402" : "MPP Charge"],
                  ["Status", toolStatus(p, progress)],
                  ["Price cap", "0.01 XLM"],
                  [
                    "Charged",
                    served
                      ? xlm(served.chargedStroops) + " XLM"
                      : p.reportStatus === "unresolved"
                        ? "Unknown"
                        : progress?.report === "confirmed"
                          ? "Awaiting amount"
                          : "Pending",
                  ],
                  served?.hash ? ["Charge", <Transaction key="charge" hash={served.hash} />] : null,
                ]}
              />
              <p>
                The report helps the agent find duplicates. Only transfers recorded by the contract count
                towards its fee.
              </p>
              <h3>Actions</h3>
              {!p.steps.length ? (
                <p className="muted">Waiting for a complete execution record.</p>
              ) : (
                <ol className="agent-trace">
                  {p.steps.map((step, i) => (
                    <li
                      key={
                        step.action +
                        step.detail +
                        p.steps
                          .slice(0, i)
                          .filter((s) => s.action === step.action && s.detail === step.detail).length
                      }
                    >
                      <Check size={17} />
                      <div>
                        <strong>{step.mode}</strong>
                        <p>{step.detail}</p>
                      </div>
                    </li>
                  ))}
                </ol>
              )}
              <p className="muted">
                The planner chooses from permitted actions. It cannot set an address, sign a transfer or
                extend its own mandate.
              </p>
            </>
          )}
          {panel === "scope" && p && (
            <>
              <p>
                Steed checks a request one stroop above the limit against this mandate. The same spending
                rules govern every agent transfer.
              </p>
              <Details
                rows={[
                  ["Payment limit", xlm(p.mandate.transferStroops) + " XLM"],
                  ["Test request", xlm((BigInt(p.mandate.transferStroops) + 1n).toString()) + " XLM"],
                ]}
              />
              <div role="status" aria-atomic="true">
                {actions.busy ? (
                  <p className="feedback">
                    <Spinner /> Checking limits…
                  </p>
                ) : actions.error ? (
                  <p className="warn">{actions.error}</p>
                ) : p.denied ? (
                  <>
                    <h3 className="decision-heading">
                      <ShieldCheck size={22} aria-hidden />
                      Blocked before signing
                    </h3>
                    <p>{p.denied}</p>
                  </>
                ) : (
                  <p className="muted">Waiting for the decision…</p>
                )}
              </div>
              <button type="button" className="btn ghost" onClick={() => setPanel(null)}>
                Back to the payment run
              </button>
            </>
          )}
          {panel === "revoke" && (
            <>
              <TriangleAlert className="warn" />
              <p>
                This stops future payments under the current agreement. Confirmed stipends remain paid
                and can still earn fees. Unspent funds return after the claim deadline.
              </p>
            </>
          )}
        </div>
      </Drawer>
    </div>
  );
}

function RepeatClaim({
  id,
  receipt,
  network,
  disabled,
}: {
  id: string;
  receipt: ReceiptSummary;
  network: DeskState["agreement"]["network"];
  disabled: boolean;
}) {
  const { api } = useWorkspace();
  const [result, setResult] = useState<ClaimReplay | "pending" | "limited" | "failed" | null>(null);
  const [open, setOpen] = useState(false);
  const pending = result === "pending";
  const checked = result && typeof result === "object" ? result : null;
  async function simulate() {
    if (pending || disabled) return;
    setOpen(true);
    setResult("pending");
    try {
      const response = await api.checkRepeat(id, receipt.publicId);
      const valid =
        response.publicId === receipt.publicId &&
        response.network === network &&
        response.revision === receipt.revision &&
        response.reason === "STALE_REVISION" &&
        response.additionalStroops === "0" &&
        (network === "local"
          ? response.ledger === null
          : !!receipt.confirmed &&
            response.ledger !== null &&
            Number.isSafeInteger(response.ledger) &&
            response.ledger >= receipt.confirmed.ledger);
      setResult(valid ? response : "failed");
    } catch (e) {
      setResult(e instanceof ClientError && e.status === 429 ? "limited" : "failed");
    }
  }
  return (
    <div className="repeat-check">
      <button
        type="button"
        className="drawer-link"
        aria-haspopup="dialog"
        disabled={pending || disabled}
        onClick={simulate}
      >
        {pending
          ? "Checking the same claim…"
          : checked
            ? "Run simulation again"
            : "Simulate a repeat claim"}
        {pending ? <Spinner /> : <RefreshCw size={17} aria-hidden />}
      </button>
      <Drawer title="Repeat claim simulation" open={open} onClose={() => setOpen(false)}>
        <div className="stack">
          <p>
            Steed checks the exact claim that was paid in revision {receipt.revision}. This simulation
            submits no transaction and charges no fee.
          </p>
          <Details
            rows={[
              ["Original payout", xlm(receipt.delta) + " XLM"],
              ["Paid to date", xlm(receipt.fees.paid) + " XLM"],
              ["Still held", xlm(receipt.fees.held) + " XLM"],
              receipt.confirmed
                ? ["Original transaction", <Transaction key="paid" hash={receipt.confirmed.hash} />]
                : null,
            ]}
          />
          <div role="status" aria-atomic="true">
            {pending && (
              <p className="feedback">
                <Spinner /> Checking the same claim…
              </p>
            )}
            {checked && (
              <>
                <h3 className="decision-heading">
                  <ShieldCheck size={22} aria-hidden />A repeat earns 0 XLM
                </h3>
                <p>
                  The contract rejected the earlier revision.{" "}
                  {receipt.fees.held !== "0"
                    ? "Only proof of the missing transfer can release the remaining fee."
                    : "All four fees have already been paid."}
                </p>
                <p className="decision-source">
                  {checked.ledger === null
                    ? "Local Soroban simulation"
                    : `Stellar Testnet · Simulated at ledger ${checked.ledger}`}
                </p>
              </>
            )}
            {result === "failed" && (
              <p className="warn">
                Couldn’t verify this repeat. No transaction was submitted. Refresh the run and try again.
              </p>
            )}
            {result === "limited" && (
              <p className="warn">Simulation limit reached. Try again in a minute.</p>
            )}
          </div>
          <button type="button" className="btn ghost" onClick={() => setOpen(false)}>
            Back to the payment run
          </button>
        </div>
      </Drawer>
    </div>
  );
}

const outcomes = [
  ["first", "First claim"],
  ["corrected", "Corrected"],
  ["partial-refund", "Missing stipend"],
  ["unfiled-correction", "Missing proof"],
] as const;

type Outcome = (typeof outcomes)[number][0];
type Snapshot = Pick<Receipt, "fees" | "revision" | "delta"> & {
  principal: NonNullable<Receipt["principal"]>;
  href: string;
  recorded: number;
  proven: number;
};

export function PaymentArchive({ snapshots }: { snapshots: Record<Outcome, Snapshot> }) {
  const [selected, change] = useState<Outcome>("first");
  const row = snapshots[selected];
  const { principal, fees, recorded, proven } = row;
  const corrected = selected === "corrected";
  const closed = selected === "partial-refund" || selected === "unfiled-correction";
  const returned = xlm(returnedAmount(row));
  const held = xlm(BigInt(principal.held) + BigInt(fees.held));
  const summary = {
    first: `Escrow held ${xlm(principal.held)} XLM for recipient 04 and a ${xlm(fees.held)} XLM fee for proving that payment.`,
    corrected: "The agent proved payment 04 in time. Only the final fee was released.",
    "partial-refund": `The sponsor got back the unsent ${xlm(principal.refunded)} XLM stipend and its ${xlm(fees.refunded)} XLM fee at close.`,
    "unfiled-correction":
      "Recipient 04 kept the stipend. The agent missed the proof deadline, so only the fee went back.",
  }[selected];
  return (
    <div className="payment-page payment-archive">
      <section className="payment-title">
        <div>
          <h1>Stipend payments</h1>
          <p>Saved Testnet runs · 4 × 10 XLM stipends</p>
        </div>
        <fieldset className="payment-outcomes">
          <legend className="sr-only">Compare outcomes for payment 04</legend>
          {outcomes.map(([key, label]) => (
            <label key={key}>
              <input
                type="radio"
                name="payment-outcome"
                value={key}
                checked={selected === key}
                onChange={() => change(key)}
                className="sr-only"
              />
              <span>{label}</span>
            </label>
          ))}
        </fieldset>
        <a href="#payment-terms" className="text-btn fee-jump">
          Agent fee <ArrowRight size={16} aria-hidden />
        </a>
      </section>
      <div className="payment-work">
        <PaymentGraph
          payment={null}
          preview
          corrected={corrected}
          recorded={recorded}
          workClosed={closed}
          feesAtClose={closed ? fees.paid : undefined}
        />
        <section className="fee-side" id="payment-terms" aria-label="Archived agent fee">
          <div className="fee-budget" aria-live="polite" aria-atomic="true">
            <h2>Agent fee</h2>
            <div className="fee-amount">{xlm(fees.paid)} XLM paid</div>
            {corrected ? (
              <div className="fee-settled">
                <ShieldCheck size={21} aria-hidden />+{xlm(row.delta)} XLM on correction
              </div>
            ) : (
              <div className="fee-hold">
                {closed ? xlm(fees.refunded) + " XLM fee returned" : xlm(fees.held) + " XLM held"}
              </div>
            )}
            <span className="sr-only">
              {recorded} transfers sent. {proven} proven.{" "}
              {closed ? returned + " XLM returned." : held + " XLM in escrow."}
            </span>
          </div>
          <Details
            rows={[
              ["Stipends sent", recorded + " of " + TERMS.count],
              ["Transfers proven", proven + " of " + TERMS.count],
              ["Principal paid", xlm(principal.paid) + " XLM"],
              closed ? ["Returned to sponsor", returned + " XLM"] : ["Still in escrow", held + " XLM"],
            ]}
          />
          <div className="fee-actions">
            <p className="muted">{summary}</p>
            {closed ? (
              <Link className="btn primary" href={"/recover?example=" + selected}>
                Check {returned} XLM refund <ArrowRight aria-hidden />
              </Link>
            ) : (
              <button
                className="btn primary"
                type="button"
                onClick={() => change(corrected ? "first" : "corrected")}
              >
                {corrected ? "See original invoice" : "Show the correction"}
                <ArrowRight aria-hidden />
              </button>
            )}
            <Link className="btn ghost" href={row.href}>
              Verify revision {row.revision}
              <ArrowUpRight aria-hidden />
            </Link>
          </div>
        </section>
      </div>
      <div className="case-steps">
        <span className="muted">Replay only. No payments are sent.</span>
        <div className="payment-resources">
          <Link href="/docs#payments" className="inline-link">
            How it works <ArrowUpRight size={17} aria-hidden />
          </Link>
          <Link href="/lab?case=payments" className="inline-link">
            Try the proof lab <ArrowUpRight size={17} aria-hidden />
          </Link>
          <Link href="/examples" className="inline-link">
            All Testnet examples <ArrowUpRight size={17} aria-hidden />
          </Link>
        </div>
      </div>
    </div>
  );
}
