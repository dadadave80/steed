"use client";
import { digest, xlm } from "@steed/schema";
import { ArrowRight, Check, ExternalLink, Wallet as WalletIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { archiveOnly } from "../lib/mode";
import { type Approval, InputNotice, signReview, type Wallet, walletNotice } from "../lib/wallet-review";
import { CopyValue, Drawer, mediumDate, Spinner, Transaction, useInteractive } from "./parts";
import "./direct-wallet.css";

type Receipt = {
  hash: string;
  status: "confirmed" | "unknown" | "failed";
  label: string;
  refresh?: Approval["refresh"];
};
export function useWalletReview(enabled: boolean) {
  const ready = useInteractive();
  const [wallet, setWallet] = useState<Wallet>();
  const [receipt, setReceipt] = useState<Receipt>();
  const [approval, setApproval] = useState<Approval>();
  const [step, message] = useState("");
  const [error, fail] = useState("");
  const [notice, note] = useState("");
  const live = useRef(false);
  const lock = useRef(false);
  const access = enabled && !archiveOnly;
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  const blocked = !ready || !!step || !!approval || receipt?.status === "unknown";
  async function start(name: string, run: () => Promise<void>, allowPending = false) {
    if (!access || lock.current || (!allowPending && receipt?.status === "unknown")) return;
    lock.current = true;
    message(name);
    fail("");
    note("");
    try {
      await run();
    } catch (e) {
      if (live.current) fail(walletNotice(e));
    } finally {
      if (live.current) message("");
      lock.current = false;
    }
  }
  async function connect() {
    await start("Waiting for Varial…", async () => {
      const { connectTransactionWallet } = await import("@steed/accounts");
      if (!live.current) return;
      const next = await connectTransactionWallet();
      if (!live.current) return;
      setWallet(next);
      setReceipt(undefined);
    });
  }
  function clear() {
    if (blocked || lock.current) return;
    setWallet(undefined);
    setReceipt(undefined);
    fail("");
    note("");
  }
  function prepare(make: (address: string) => Promise<Approval>) {
    return start("Simulating on Stellar…", async () => {
      if (!wallet || approval)
        throw new InputNotice("Connect your Testnet wallet before reviewing a transaction.");
      const action = await make(wallet.address);
      if (!live.current) return;
      if (action.request.signer !== wallet.address)
        throw new InputNotice("This account can’t approve the proposed transaction.");
      setApproval(action);
      setReceipt(undefined);
    });
  }
  async function refreshed(r: Receipt) {
    setReceipt(r);
    if (r.status === "unknown") return;
    try {
      await r.refresh?.(r.status);
    } catch {
      if (live.current)
        note("The transaction status is available. Refresh to load the latest balances.");
    }
  }
  function approve() {
    return start("Waiting for a signature…", async () => {
      if (!wallet || !approval) return;
      const { request, submit, label, refresh } = approval;
      let signed: string;
      try {
        signed = await signReview(wallet, approval, () => live.current);
      } catch (e) {
        if (live.current) setApproval(undefined);
        throw e;
      }
      if (!live.current) return;
      message("Checking the transaction on Stellar…");
      let hash = request.hash;
      let status: Receipt["status"] = "unknown";
      try {
        const result = await submit(signed);
        if (digest.safeParse(result).success) {
          hash = result;
          status = "confirmed";
        }
      } catch (e) {
        if (e && typeof e === "object" && "code" in e && e.code === "REJECTED") status = "failed";
        if (
          e &&
          typeof e === "object" &&
          "code" in e &&
          [
            "STALE",
            "EXPIRED",
            "UNVERIFIED",
            "FEE_LIMIT",
            "SIGNATURE",
            "TOO_EARLY",
            "ALREADY_CLOSED",
          ].includes(String(e.code))
        ) {
          if (live.current) setApproval(undefined);
          throw e;
        }
      }
      if (!live.current) return;
      setApproval(undefined);
      await refreshed({ hash, status, label, refresh });
    });
  }
  function recheck() {
    return start(
      "Checking the transaction hash…",
      async () => {
        if (receipt?.status !== "unknown") return;
        const { transactionState } = await import("@steed/sdk/dispatch");
        const status = await transactionState(receipt.hash);
        if (!live.current) return;
        await refreshed({ ...receipt, status });
      },
      true,
    );
  }
  return {
    access,
    wallet,
    receipt,
    step,
    notice,
    blocked,
    error,
    connect,
    clear,
    prepare,
    approve,
    approval,
    recheck,
    cancel: () => {
      if (!lock.current) setApproval(undefined);
    },
  };
}
type Review = ReturnType<typeof useWalletReview>;
export function WalletPanel({ review, locked = false }: { review: Review; locked?: boolean }) {
  const { access, approval, receipt, step, error, notice, blocked, wallet } = review;
  if (!access) return null;
  return (
    <div className="direct-wallet">
      <div className="direct-connect">
        {wallet ? (
          <>
            <span>Connected signer</span>
            <CopyValue value={wallet.address} label="wallet address" />
            <button
              type="button"
              className="text-btn"
              disabled={blocked || locked}
              onClick={review.clear}
            >
              Forget wallet
            </button>
          </>
        ) : (
          <>
            <button
              className="btn secondary"
              type="button"
              disabled={blocked || locked}
              onClick={review.connect}
            >
              <WalletIcon size={18} />
              {error ? "Retry connection" : "Connect Varial"}
            </button>
            <p>
              Use a funded, single-signature Stellar Testnet wallet. The extension keeps your key.
              Connecting here won’t start a Steed session.
            </p>
          </>
        )}
      </div>
      <div className="direct-feedback" aria-live="polite">
        {step && !approval && (
          <p>
            <Spinner />
            {step}
          </p>
        )}
        {receipt && (
          <div className="direct-confirmation" data-status={receipt.status}>
            <p>
              {receipt.status === "confirmed" ? (
                <>
                  <Check size={18} aria-hidden />
                  {receipt.label} confirmed
                </>
              ) : receipt.status === "failed" ? (
                "The transaction failed. Refresh before trying again."
              ) : (
                "The outcome is unknown. Check this hash before starting another transaction."
              )}
            </p>
            <Transaction hash={receipt.hash} />
            {receipt.status === "unknown" && (
              <button
                type="button"
                className="btn ghost small"
                disabled={!!step || locked}
                onClick={review.recheck}
              >
                Check hash
              </button>
            )}
          </div>
        )}
        {error && <p role="alert">{error}</p>}
        {notice && <p>{notice}</p>}
      </div>
      <Drawer
        open={!!approval}
        title="Review Testnet transaction"
        lock={!!step}
        onClose={review.cancel}
        wide
        footer={
          approval && (
            <>
              {step && (
                <p role="status" className="feedback">
                  <Spinner />
                  {step}
                </p>
              )}
              <div className="direct-actions">
                <button type="button" className="btn ghost" disabled={!!step} onClick={review.cancel}>
                  Cancel
                </button>
                <button type="button" className="btn primary" disabled={!!step} onClick={review.approve}>
                  Sign and submit <ArrowRight size={16} />
                </button>
              </div>
            </>
          )
        }
      >
        {approval && (
          <div className="direct-review">
            <h3>{approval.label}</h3>
            <p className="direct-summary">{approval.request.summary}</p>
            <dl>
              <div>
                <dt>Network</dt>
                <dd>Stellar Testnet · Valueless XLM</dd>
              </div>
              <div>
                <dt>Signer</dt>
                <dd>
                  <code>{approval.request.signer}</code>
                </dd>
              </div>
              <div>
                <dt>Contract</dt>
                <dd>
                  <code>{approval.target}</code>
                </dd>
              </div>
              <div>
                <dt>Maximum network fee</dt>
                <dd>{xlm(approval.request.feeStroops)} XLM</dd>
              </div>
              <div>
                <dt>Review expires</dt>
                <dd>{mediumDate(approval.request.expiresAt)}</dd>
              </div>
              <div>
                <dt>Transaction hash</dt>
                <dd>
                  <code>{approval.request.hash}</code>
                </dd>
              </div>
            </dl>
            <details>
              <summary>Unsigned transaction XDR</summary>
              <code>{approval.request.xdr}</code>
              <CopyValue value={approval.request.xdr} label="unsigned transaction XDR" />
            </details>
            <p>
              Approval in Varial submits this exact transaction. Addresses, amounts and contract
              arguments will be public.
            </p>
          </div>
        )}
      </Drawer>
    </div>
  );
}
export function ContractLink({ address }: { address: string }) {
  return (
    <a
      className="contract-link"
      href={"https://stellar.expert/explorer/testnet/contract/" + address}
      target="_blank"
      rel="noreferrer"
    >
      <code>{address}</code>
      <ExternalLink size={14} aria-hidden />
    </a>
  );
}
