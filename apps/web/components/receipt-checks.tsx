"use client";
import type { Deployment, Receipt } from "@steed/schema";
import { trusted } from "@steed/sdk/check";
import { ArrowRight, Check, CircleAlert, Clock3, Minus, RefreshCw, ShieldCheck } from "lucide-react";
import { useEffect, useRef, useState } from "react";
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
  localHead?: number;
  imported?: boolean;
  onRefresh?: () => void;
};
export function Checks({
  receipt: r,
  pin,
  prior,
  complete,
  localHead,
  imported = false,
  onRefresh,
}: ChecksProps) {
  const local = r.agreement.network === "local";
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
  const run = async () => {
    if (!pin || busy || !pinned) return;
    const controller = new AbortController();
    cancel.current = controller;
    fail(false);
    set(null);
    setCancelled(false);
    setBusy(true);
    try {
      onRefresh?.();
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
  const result = checked?.result;
  const proof = result?.proof;
  const economics = result?.economics;
  const ledger = result?.ledger;
  const head = result?.freshness;
  const historical = head === "historical" || (local && !!localHead && localHead > r.revision);
  const current = head === "latest" || (local && localHead === r.revision);
  const invalid =
    proof === "invalid" ||
    ledger === "mismatch" ||
    economics === "invalid" ||
    result?.source === "untrusted";
  return (
    <section className="receipt-checks" id="check" aria-labelledby="check-heading">
      <h2 id="check-heading">Settlement checks</h2>
      <div aria-live="polite" aria-atomic="true">
        <dl className="checklist">
          <Result
            label="Deployment"
            value={!pin ? "No trusted release" : pinned ? "Matches release" : "Mismatch"}
            tone={!pin ? "orange" : pinned ? "green" : "red"}
          />
          <Result
            label="Proof"
            value={
              !proof
                ? r.proof || r.previous
                  ? "Unchecked"
                  : "No claim"
                : proof === "valid"
                  ? "Valid"
                  : proof === "not-required"
                    ? "Not required"
                    : proof === "invalid"
                      ? "Invalid"
                      : "Unavailable"
            }
            tone={
              proof === "valid"
                ? "green"
                : proof === "invalid"
                  ? "red"
                  : proof === "unavailable"
                    ? "orange"
                    : "plain"
            }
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
          <Result
            label="Stellar ledger"
            value={
              local
                ? "Local only"
                : !online
                  ? "Offline check"
                  : !ledger
                    ? "Unchecked"
                    : ledger === "confirmed"
                      ? "Confirmed"
                      : ledger === "mismatch"
                        ? "Mismatch"
                        : "Unavailable"
            }
            tone={
              ledger === "confirmed"
                ? "green"
                : ledger === "mismatch"
                  ? "red"
                  : online && ledger === "unavailable"
                    ? "orange"
                    : "plain"
            }
          />
          <Result
            label="Revision"
            value={
              historical
                ? "Superseded"
                : current
                  ? local
                    ? "Latest in host"
                    : "Latest"
                  : !result && !local
                    ? "Unchecked"
                    : "Unknown"
            }
            tone={historical ? "orange" : current ? "green" : "plain"}
          />
        </dl>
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
            The agreement or key differs from the configured release. This receipt cannot be verified
            here.
          </p>
        ) : invalid ? (
          <p className="alert">The checks found a conflict. Do not rely on this receipt.</p>
        ) : busy ? (
          <p className="muted">Checking the release, proof and settlement…</p>
        ) : checked ? (
          <p className="muted">
            Checked {mediumDate(checked.checkedAt)}
            {ledger === "unavailable" && online
              ? ". The RPC may be offline or missing history. Settlement is unconfirmed."
              : ""}
          </p>
        ) : null}
      </div>
      {imported && !local && (
        <label className="consent">
          <input
            type="checkbox"
            checked={online}
            disabled={busy}
            onChange={(e) => {
              set(null);
              fail(false);
              setCancelled(false);
              setOnline(e.currentTarget.checked);
            }}
          />
          Check Testnet too. Sends public transaction and contract IDs to Stellar RPC.
        </label>
      )}
      <button
        type="button"
        className="btn ink"
        ref={verifyButton}
        disabled={!pinned}
        aria-disabled={!pinned || busy}
        onClick={run}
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
            ? "The file stays on this device. Proof checks alone cannot establish ledger settlement."
            : "The browser checks proofs with the release keys and reads settlement from Stellar RPC."}
      </p>
      {checked && proof === "valid" && (
        <p className="status-line">
          <ShieldCheck size={19} />
          Proof valid ·{" "}
          {ledger === "confirmed"
            ? "ledger confirmed"
            : local
              ? "local rehearsal"
              : !online
                ? "ledger not checked"
                : ledger === "mismatch"
                  ? "ledger mismatch"
                  : "ledger unavailable"}
        </p>
      )}
    </section>
  );
}
