"use client";
import type { Deployment, Receipt } from "@steed/schema";
import { trusted } from "@steed/sdk/check";
import { ArrowRight, Check, CircleAlert, Clock3, Minus, RefreshCw, ShieldCheck } from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { type Review, review } from "../lib/receipts";
import { mediumDate, Spinner } from "./parts";

type Color = "green" | "orange" | "red" | "plain";
function Result({ label, value, tone = "plain" }: { label: string; value: string; tone?: Color }) {
  const Icon =
    tone === "green" ? Check : tone === "plain" ? Minus : tone === "orange" ? Clock3 : CircleAlert;
  return (
    <div>
      <dt>{label}</dt>
      <dd data-tone={tone}>
        <Icon size={17} />
        {value}
      </dd>
    </div>
  );
}
type ChecksProps = {
  receipt: Receipt;
  pin: Deployment | null;
  prior: Receipt[];
  complete: boolean;
  headUnavailable?: boolean;
  reportedHead?: { source: "host" | "archive"; revision: number };
  imported?: boolean;
  onRefresh?: () => void;
};
export function revisionStatus(
  receipt: Receipt,
  reported: ChecksProps["reportedHead"],
  freshness?: Review["result"]["freshness"],
  headUnavailable = false,
): { value: string; tone: Color; guidance?: string } {
  const local = receipt.agreement.network === "local";
  const newer = reported && reported.revision > receipt.revision;
  if (freshness === "historical" || (local && newer)) return { value: "Superseded", tone: "orange" };
  // A later head can arrive while an earlier Stellar check is still on screen.
  if (newer) {
    return {
      value: reported.source === "archive" ? "Newer in archive" : "Newer on host",
      tone: "orange",
      guidance:
        freshness === "latest"
          ? "The last Stellar check listed this revision as latest. Select “Verify again” to check for an update."
          : undefined,
    };
  }
  // A failed refresh can leave stale query data in memory. A known successor still
  // disproves freshness, but the same cached revision cannot establish it.
  if (headUnavailable)
    return {
      value: !local && freshness === "latest" ? "At last check" : "Unknown",
      tone: "orange",
      guidance: "The host could not confirm the latest revision. Check again when connected.",
    };
  if (local && reported?.revision === receipt.revision)
    return { value: "Latest in host", tone: "green" };
  if (freshness === "latest") return { value: "Latest", tone: "green" };
  return { value: !freshness && !local ? "Unchecked" : "Unknown", tone: "plain" };
}

function proofStatus(
  proof: Review["result"]["proof"] | undefined,
  hasClaim: boolean,
  missingProof: boolean,
): { value: string; tone: Color } {
  if (missingProof) return { value: "History missing", tone: "orange" };
  if (!proof) return { value: hasClaim ? "Unchecked" : "No claim", tone: "plain" };
  if (proof === "valid") return { value: "Valid", tone: "green" };
  if (proof === "invalid") return { value: "Invalid", tone: "red" };
  if (proof === "not-required") return { value: "Not required", tone: "plain" };
  return { value: "Unavailable", tone: "orange" };
}

export function ledgerStatus(
  ledger: Review["result"]["ledger"] | undefined,
  several = false,
): { value: string; tone: Color; summary?: string; guidance?: string } {
  if (ledger === "confirmed") return { value: "Confirmed", tone: "green", summary: "ledger confirmed" };
  if (ledger === "recorded")
    return {
      value: "Matches contract record",
      tone: "green",
      summary: "matches contract record, hash not checked",
      guidance: `${several ? "At least one transaction" : "This transaction"} has left Testnet’s public history, so its hash was not checked. The amounts, result and ledger match the contract’s own record.`,
    };
  if (ledger === "mismatch") return { value: "Mismatch", tone: "red", summary: "ledger mismatch" };
  if (ledger === "unavailable")
    return {
      value: "Unavailable",
      tone: "orange",
      summary: "ledger unavailable",
      guidance: several
        ? "Stellar RPC could not confirm every revision. The service may be offline or missing history. Settlement is unconfirmed."
        : "The RPC may be offline or missing history. Settlement is unconfirmed.",
    };
  return { value: "Unchecked", tone: "plain" };
}

/** A public page checks its own receipt. A file waits for its reader, who controls the network. */
export function startsAlone(receipt: Receipt, pin: Deployment | null, imported: boolean) {
  return !imported && !!pin && trusted(receipt, pin);
}

export function Checks({
  receipt: r,
  pin,
  prior,
  complete,
  reportedHead,
  headUnavailable,
  imported = false,
  onRefresh,
}: ChecksProps) {
  const local = r.agreement.network === "local";
  const priorClaim = r.action === "close" && !!r.previous;
  const missingProof = priorClaim && !complete;
  const hasClaim = !!r.proof || priorClaim;
  const [checked, set] = useState<Review | null>(null);
  const [error, fail] = useState(false);
  const [busy, setBusy] = useState(false);
  const [online, setOnline] = useState(!imported);
  const cancel = useRef<AbortController | null>(null);
  const verifyButton = useRef<HTMLButtonElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const [cancelled, setCancelled] = useState(false);
  useEffect(() => () => cancel.current?.abort(), []);
  const pinned = pin && trusted(r, pin);
  const run = async (automatic = false) => {
    if (!pin || busy || !pinned) return;
    const controller = new AbortController();
    cancel.current = controller;
    fail(false);
    set(null);
    setCancelled(false);
    setBusy(true);
    try {
      // The page has just read the latest revision. Only a reader's request reads it again.
      if (!automatic) onRefresh?.();
      const res = await review(r, pin, prior, controller.signal, online);
      if (!controller.signal.aborted) set(res);
    } catch {
      if (!controller.signal.aborted) fail(true);
    } finally {
      if (!controller.signal.aborted) {
        if (document.activeElement === cancelButton.current) verifyButton.current?.focus();
        setBusy(false);
      }
    }
  };
  const alone = startsAlone(r, pin, imported);
  // A reader who has already started a check keeps it.
  const begin = useEffectEvent(() => {
    if (!cancel.current) void run(true);
  });
  useEffect(() => {
    if (!alone) return;
    // Waiting for a later task keeps the first paint free. Strict mode clears the first timer.
    const start = () => begin();
    if (local || navigator.onLine) {
      const timer = setTimeout(start);
      return () => clearTimeout(timer);
    }
    window.addEventListener("online", start, { once: true });
    return () => window.removeEventListener("online", start);
  }, [alone, local]);
  const result = checked?.result;
  const proof = result?.proof;
  const economics = result?.economics;
  const ledger = result?.ledger;
  const revision = revisionStatus(r, reportedHead, result?.freshness, headUnavailable);
  const settlement: ReturnType<typeof ledgerStatus> = local
    ? { value: "Local only", tone: "plain", summary: "local rehearsal" }
    : !online
      ? { value: "Offline check", tone: "plain", summary: "ledger not checked" }
      : ledgerStatus(ledger, prior.length > 0);
  const newer =
    imported && result?.freshness === "historical"
      ? "Stellar reports a newer revision. Ask for the latest receipt to see updated balances."
      : revision.guidance;
  const guidance = [settlement.guidance, ledger !== "unavailable" && newer].filter(Boolean).join(" ");
  const invalid =
    proof === "invalid" ||
    ledger === "mismatch" ||
    economics === "invalid" ||
    result?.source === "untrusted";
  return (
    <section className="receipt-checks" id="check" aria-labelledby="check-heading">
      <h2 id="check-heading">Settlement checks</h2>
      <div aria-live="polite" aria-atomic="true" aria-busy={busy}>
        <dl className="checklist">
          <Result
            label="Deployment"
            value={!pin ? "No trusted release" : pinned ? "Matches release" : "Mismatch"}
            tone={!pin ? "orange" : pinned ? "green" : "red"}
          />
          <Result
            label={priorClaim ? "Prior proof" : "Proof"}
            {...proofStatus(proof, hasClaim, missingProof)}
          />
          <Result
            label="Fee calculation"
            value={
              !complete
                ? "History missing"
                : !economics
                  ? "Unchecked"
                  : economics === "valid"
                    ? "Balanced"
                    : economics === "invalid"
                      ? "Mismatch"
                      : "Incomplete"
            }
            tone={
              !complete
                ? "orange"
                : !economics
                  ? "plain"
                  : economics === "valid"
                    ? "green"
                    : economics === "invalid"
                      ? "red"
                      : "orange"
            }
          />
          <Result label="Stellar ledger" value={settlement.value} tone={settlement.tone} />
          <Result label="Revision" value={revision.value} tone={revision.tone} />
        </dl>
        {imported && !local && (!online || result?.freshness === "unknown") && (
          <p className="muted">Current state unknown. A file alone cannot show later revisions.</p>
        )}
        {cancelled ? (
          <p className="muted">Verification cancelled.</p>
        ) : error ? (
          <p className="alert">Verification stopped. Check the release files and try again.</p>
        ) : !pin ? (
          <p className="warn">
            A trusted deployment is missing. Use the SDK with a pinned deployment file.
          </p>
        ) : !pinned ? (
          <p className="alert">
            {imported
              ? "Use the CLI with a matching release manifest obtained independently from a trusted source."
              : "The agreement or key differs from this release. Check the receipt’s source before proceeding."}
          </p>
        ) : invalid ? (
          <p className="alert">The checks found a conflict. Do not rely on this receipt.</p>
        ) : busy ? (
          <p className="muted">
            {hasClaim && !missingProof
              ? "Checking the release, proof and settlement…"
              : "Checking the release and settlement…"}
          </p>
        ) : checked ? (
          <p className="muted">
            Checked {mediumDate(checked.checkedAt)}
            {guidance && `. ${guidance}`}
          </p>
        ) : revision.guidance ? (
          <p className="warn">{revision.guidance}</p>
        ) : null}
      </div>
      {imported && !local && (
        <label className="consent">
          <input
            type="checkbox"
            checked={online}
            disabled={busy || !pinned}
            onChange={(e) => {
              set(null);
              fail(false);
              setCancelled(false);
              setOnline(e.currentTarget.checked);
            }}
          />
          {pinned
            ? "Check Testnet too. Sends public transaction and contract IDs to Stellar RPC."
            : "Testnet lookup requires a matching release."}
        </label>
      )}
      <button
        type="button"
        className="btn ink"
        ref={verifyButton}
        disabled={!pinned}
        aria-disabled={!pinned || busy}
        onClick={() => void run()}
      >
        {busy ? (
          <>
            <Spinner />
            Checking…
          </>
        ) : checked ? (
          <>
            <RefreshCw />
            Verify again
          </>
        ) : (
          <>
            Verify independently
            <ArrowRight />
          </>
        )}
      </button>
      {busy && (
        <button
          type="button"
          className="text-btn"
          ref={cancelButton}
          onClick={() => {
            cancel.current?.abort();
            setBusy(false);
            setCancelled(true);
            verifyButton.current?.focus();
          }}
        >
          Cancel check
        </button>
      )}
      <p className="muted fine">
        {local
          ? "Local Soroban execution uses simulated authorization. No Stellar transaction exists for this rehearsal."
          : imported && !online
            ? hasClaim && !missingProof
              ? "The file stays on this device. Proof checks alone cannot establish ledger settlement."
              : "The file stays on this device. An offline check cannot confirm the refund on Stellar."
            : missingProof
              ? "The browser can check the refund against Stellar RPC. It needs the missing revision to check the prior proof."
              : hasClaim
                ? "The browser checks proofs with the release keys and reads settlement from Stellar RPC."
                : "The browser checks the refund against Stellar RPC. No claim proof is required."}
      </p>
      {checked && proof === "valid" && (
        <p className="status-line">
          <ShieldCheck size={19} />
          {priorClaim ? "Prior proof valid" : "Proof valid"} · {settlement.summary}
        </p>
      )}
    </section>
  );
}
