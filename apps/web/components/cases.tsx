"use client";
import type { DeskState } from "@steed/engine/desk";
import { xlm } from "@steed/schema";
import {
  ArrowLeft,
  ArrowUpRight,
  Check,
  Clock3,
  ExternalLink,
  LockKeyhole,
  ShieldCheck,
} from "lucide-react";
import Link from "next/link";
import { type ComponentProps, useState } from "react";
import { returnedAmount } from "../lib/receipts";
import { type AccessMode, accessMode } from "./navigation";
import { CopyValue, Details, Drawer, mediumDate, mmss, Spinner, Transaction } from "./parts";
import { type Actions, type DeskRun, errorMessage, useClaimTiming, useWorkspace } from "./workspace";

export function caseAccess(mode: AccessMode, hasSession: boolean) {
  if (mode === "checking") return null;
  if (mode === "offline")
    return {
      message: "We couldn’t check your access. Reconnect and try again.",
      action: "Retry",
      retry: true,
    };
  if (hasSession)
    return {
      message: "Review your current workspace before opening this private case.",
      action: "Review access",
    };
  if (mode === "accounts")
    return {
      message:
        "Sign in with the account linked to this workspace. Guest runs require the original session.",
      action: "Sign in",
    };
  if (mode === "unavailable")
    return {
      message: "This case needs its original session. Sign-in is currently unavailable.",
      action: "Retry",
      retry: true,
    };
  return {
    message:
      "Only the original guest session can open this private run. If it ended, start a new run from the desk.",
  };
}

export function LoadingCase({ run, error }: { run?: DeskRun; error?: unknown }) {
  const { session, savedSession, manage, network, offline, retry } = useWorkspace();
  const access = session === null ? caseAccess(accessMode(network, offline), !!savedSession) : null;
  const message =
    access?.message ??
    (error
      ? errorMessage(error)
      : run && !run.state && run.terminal
        ? "The agreement did not start. No receipt was issued."
        : null);
  return (
    <div className="empty-page">
      <h1>{message ? "Case unavailable" : "Opening case"}</h1>
      {message ? (
        <>
          <p role="alert">{message}</p>
          <div className="row">
            <Link className="btn primary" href="/app">
              <ArrowLeft />
              Execution desk
            </Link>
            {access?.action && (
              <button className="btn ghost" type="button" onClick={access.retry ? retry : manage}>
                {access.action}
              </button>
            )}
          </div>
        </>
      ) : (
        <p className="row" role="status">
          <Spinner />
          Checking the latest agreement…
        </p>
      )}
    </div>
  );
}
export function Deadline({ state, now }: { state: DeskState; now: number }) {
  const a = state.agreement;
  if (state.stage === "paid" || state.stage === "returned") return null;
  const stopWork =
    now >= a.workEnd ||
    state.revoked ||
    state.mission?.dockSignature ||
    (state.stage === "provable" && state.payment?.transfers.length === 4);
  const cutoff = stopWork ? a.claimEnd : a.workEnd;
  const refund = stopWork && (state.stage === "held" || state.stage === "revoked");
  const closing = refund ? "Refund" : "Claim deadline";
  const label = now >= a.claimEnd ? "Refund due" : stopWork ? closing : "Work ends";
  const date = mediumDate(cutoff);
  return (
    <span className="cutoff" data-refund={refund || undefined} title={date}>
      <Clock3 size={15} />
      {label}
      {now && cutoff > now ? " in " + mmss(cutoff - now) : ""}
      <span className="sr-only">. Deadline {date}.</span>
    </span>
  );
}
/** Only the open case asks for a due refund, so following a link must not close it. */
export function CaseLink({
  state,
  children,
  ...link
}: ComponentProps<typeof Link> & { state: Pick<DeskState, "stage"> }) {
  const done = state.stage === "paid" || state.stage === "returned";
  return (
    <Link {...link} {...(!done && { target: "_blank", rel: "noreferrer" })}>
      {children}
      {!done && <span className="sr-only"> (opens a new tab)</span>}
    </Link>
  );
}
export function CaseFooter({
  state,
  primaryReceipt = false,
}: {
  state: Pick<DeskState, "receipts" | "stage" | "evidence" | "fees"> | undefined;
  primaryReceipt?: boolean;
}) {
  const current = state?.receipts.at(-1);
  const correcting = !!current && state?.stage === "provable";
  const proofDone = !correcting && !!state?.receipts.some((r) => r.action === "claim");
  return (
    <div className="case-steps">
      <ol aria-label="Settlement progress" aria-live="polite" aria-atomic="true">
        {[
          ["Evidence checked", !!state?.evidence],
          [correcting ? "New proof verified" : "Proof verified", proofDone],
          [correcting ? "Extra fee paid" : "Fee paid", proofDone && state?.fees.paid !== "0"],
        ].map(([step, done], index) => (
          <li key={String(step)} data-done={done === true}>
            <span className="step-dot" aria-hidden="true">
              {done ? <Check size={15} /> : index + 1}
            </span>
            {step}
            <span className="sr-only">, {done ? "complete" : "incomplete"}</span>
          </li>
        ))}
      </ol>
      {correcting && (
        <span className="sr-only">
          {xlm(current.fees.paid)} XLM already paid in revision {current.revision}.
        </span>
      )}
      {current && primaryReceipt ? (
        <span className="muted">Receipt · Revision {current.revision}</span>
      ) : current ? (
        <Link className="inline-link" href={"/r/" + current.publicId}>
          Open public receipt <ArrowUpRight size={18} />
        </Link>
      ) : (
        <span className="muted row">
          <LockKeyhole size={16} />
          Private workspace
        </span>
      )}
    </div>
  );
}
export function CaseRecords({ s }: { s: DeskState }) {
  const a = s.agreement;
  const timing = useClaimTiming(s);
  const duration = (ms: number) => (ms >= 1000 ? (ms / 1000).toFixed(2) + " s" : Math.round(ms) + " ms");
  return (
    <>
      <h3>Agreement</h3>
      <Details
        rows={[
          ["Case", s.reference],
          ["Network", a.network === "local" ? "Local Soroban rehearsal" : "Stellar Testnet"],
          ["Core", <CopyValue key="core" label="Core" value={a.core} />],
          ["Agreement ID", <CopyValue key="id" label="Agreement ID" value={a.id} />],
          [
            "Policy commitment",
            <CopyValue key="policy" label="policy commitment" value={a.policyRoot} />,
          ],
          ["Work ends", mediumDate(a.workEnd)],
          ["Claims close", mediumDate(a.claimEnd)],
          ["Fee paid", xlm(s.fees.paid) + " XLM"],
          [s.principal ? "Fee held" : "Held", xlm(s.fees.held) + " XLM"],
          [s.principal ? "Fee returned" : "Returned", xlm(s.fees.refunded) + " XLM"],
          s.principal && s.stage === "returned"
            ? ["Principal returned", xlm(s.principal.refunded) + " XLM"]
            : null,
          s.principal && s.stage === "returned"
            ? ["Total returned", xlm(returnedAmount(s)) + " XLM"]
            : null,
        ]}
      />
      {timing && (
        <>
          <h3>Settlement timing</h3>
          <p className="muted">
            Measured on this device for this claim. Browser time includes file loading and worker
            startup.
          </p>
          <Details
            rows={[
              ["Proof files", duration(timing.loadMs)],
              ["Witness", duration(timing.witnessMs)],
              ["Proof generation", duration(timing.proveMs)],
              ["Local verification", duration(timing.verifyMs)],
              ["Browser total", duration(timing.totalMs)],
              [
                a.network === "testnet" ? "Submit to confirmation" : "Local settlement",
                duration(timing.confirmationMs),
              ],
            ]}
          />
        </>
      )}
      <h3>Contract activity</h3>
      <p className="muted">
        {a.network === "local"
          ? "The local host runs the release contracts using simulated transaction authorization. Instruction counts come from this rehearsal."
          : "Each link opens a confirmed Stellar Testnet transaction."}
      </p>
      <ol className="activity-list">
        {s.history.map((item) => (
          <li
            key={
              item.confirmed?.hash ?? item.approval?.hash ?? item.method + "-" + s.history.indexOf(item)
            }
          >
            <span>
              <ShieldCheck size={16} />
              <code>{item.method}</code>
            </span>
            {item.confirmed ? (
              <Transaction hash={item.confirmed.hash} />
            ) : item.approval ? (
              <Transaction hash={item.approval.hash} />
            ) : (
              <small>{item.cpu?.toLocaleString("en-US")} instructions</small>
            )}
          </li>
        ))}
      </ol>
      {s.receipts.length > 0 && (
        <>
          <h3>Public records</h3>
          {s.receipts.map((r) => (
            <CaseLink state={s} className="inline-link" key={r.publicId} href={"/r/" + r.publicId}>
              Revision {r.revision} ·{" "}
              {r.action === "claim"
                ? xlm(r.delta) + " XLM released"
                : xlm(returnedAmount(r)) + " XLM returned"}
              <ExternalLink size={15} />
            </CaseLink>
          ))}
        </>
      )}
    </>
  );
}
export function ExpiryAction({ s, now, actions }: { s: DeskState; now: number; actions: Actions }) {
  return (
    <>
      {now >= s.agreement.claimEnd ? (
        <button
          className="btn primary"
          disabled={!!actions.busy}
          type="button"
          onClick={() => actions.command("close")}
        >
          Return unearned funds
        </button>
      ) : (
        <Deadline state={s} now={now} />
      )}
    </>
  );
}
export function RuleButton({
  text = "Review terms",
  title,
  children,
}: {
  title: string;
  text?: string;
  children: React.ReactNode;
}) {
  const [open, set] = useState(false);
  return (
    <>
      <button type="button" className="text-btn" aria-haspopup="dialog" onClick={() => set(true)}>
        {text}
      </button>
      <Drawer title={title} open={open} onClose={() => set(false)}>
        <div className="stack">{children}</div>
      </Drawer>
    </>
  );
}
