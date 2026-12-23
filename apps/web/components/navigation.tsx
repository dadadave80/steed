"use client";
import type { SteedAccounts } from "@steed/accounts";
import { shorten } from "@steed/schema";
import {
  ArrowRight,
  ChevronDown,
  Fingerprint,
  KeyRound,
  LogOut,
  Menu,
  RotateCcw,
  UserRound,
  Wallet,
} from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useState } from "react";
import { archiveOnly } from "../lib/mode";
import { CopyValue, Drawer, Mark, Spinner } from "./parts";
import { errorMessage, useWorkspace } from "./workspace";

const destinations = [
  ["/app", "Desk"],
  ["/missions", "Missions"],
  ["/payments", "Payments"],
  ["/receipts", "Receipts"],
  ["/docs", "Docs"],
] as const;
export function Navigation() {
  const path = usePathname();
  const [show, setShow] = useState(false);
  const example = path === "/examples" || path.startsWith("/examples/");
  const sample = archiveOnly || example;
  const w = useWorkspace();
  const who = w.account?.address ?? w.session?.principalId;
  const links = destinations.map(([to, label]) => {
    const current =
      path === to ||
      (example && to === "/receipts") ||
      path.startsWith(to + "/") ||
      (to === "/receipts" && (path.startsWith("/r/") || path === "/verify"));
    return (
      <Link
        href={to}
        key={to}
        aria-current={current ? "page" : undefined}
        onClick={() => setShow(false)}
      >
        {label}
      </Link>
    );
  });
  return (
    <>
      <header className="topline">
        <Link className="brand" href="/" aria-label="Steed home">
          <Mark />
          Steed
        </Link>
        <nav className="wide-nav" aria-label="Main navigation">
          {links}
        </nav>
        <div className="access-group">
          <span
            title={
              sample
                ? "Saved receipt from Stellar Testnet"
                : w.network?.network === "local"
                  ? "Local Soroban host with simulated authorization"
                  : "Stellar Testnet"
            }
            className={"net " + (!sample && w.offline ? "offline" : "")}
          >
            <i />
            {sample
              ? "Testnet archive"
              : w.offline
                ? "Offline"
                : !w.network
                  ? "Connecting"
                  : w.network.paused
                    ? "Paused"
                    : w.network.network === "testnet"
                      ? "Testnet"
                      : "Local rehearsal"}
          </span>
          {!archiveOnly && (
            <button
              className="account-toggle"
              type="button"
              aria-label="Account and access"
              aria-haspopup="dialog"
              aria-expanded={w.accessOpen}
              onClick={w.manage}
            >
              {who ? shorten(who, 4) : "Guest"}
              <ChevronDown size={16} />
            </button>
          )}
          <button
            className="icon-btn compact-menu"
            aria-label="Open navigation"
            aria-haspopup="dialog"
            aria-expanded={show}
            type="button"
            onClick={() => setShow(true)}
          >
            <Menu />
          </button>
        </div>
      </header>
      <Drawer title="Navigate" open={show} onClose={() => setShow(false)}>
        <nav className="mobile-nav" aria-label="Mobile navigation">
          {links}
          <Link href="/verify" onClick={() => setShow(false)}>
            Verify receipt
          </Link>
        </nav>
      </Drawer>
      {!archiveOnly && <Access />}
    </>
  );
}
type Task = { type: "add" | "revoke" | "replace"; id: number };
function Access() {
  const w = useWorkspace();
  const router = useRouter();
  const [running, setRunning] = useState(false);
  const [error, setError] = useState("");
  const [request, setRequest] = useState<Task | null>(null);
  const [note, setNote] = useState("");
  const [pending, setPending] = useState(false);
  const [consent, setConsent] = useState(false);
  const [address, setAddress] = useState("");
  const a = w.account;
  const enabled = !!(w.network?.passkeys && !w.offline && !w.network.paused);
  const reset = () => {
    setRequest(null);
    setError("");
    setConsent(false);
    setNote("");
  };
  const close = () => {
    reset();
    w.setAccessOpen(false);
  };
  async function act(fn: (account: SteedAccounts) => Promise<unknown>, success: string) {
    if (running) return;
    setRunning(true);
    setError("");
    setNote("");
    let owner: SteedAccounts | undefined;
    try {
      owner = await w.owner();
      await fn(owner);
      await w.syncAccount();
      reset();
      setNote(success);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setRunning(false);
      setPending(!!owner?.pendingOperationId);
    }
  }
  async function logout() {
    setRunning(true);
    try {
      await w.signOut();
      reset();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setRunning(false);
    }
  }
  function confirm() {
    if (!request) return;
    const { type, id } = request;
    if (type === "add")
      return act(
        (c) => c.addBackup({ acceptFullOwnership: true }),
        "Backup verified. You are now using it.",
      );
    if (type === "replace")
      return act(
        (c) => c.replacePasskey(id, { acceptFullOwnership: true }),
        "Replacement verified and the old passkey revoked.",
      );
    return act((c) => c.revokePasskey(id), "Passkey revoked. Your other verified owners remain active.");
  }
  const name = a?.address ?? w.session?.principalId;
  return (
    <Drawer
      title={
        request
          ? request.type === "add"
            ? "Add backup passkey"
            : request.type === "replace"
              ? "Replace passkey"
              : "Revoke passkey"
          : "Account access"
      }
      open={w.accessOpen}
      onClose={close}
      lock={running}
    >
      {request ? (
        <section className="stack">
          <p>
            {request.type === "revoke"
              ? "This removes owner " + request.id + " from this account. It cannot sign again."
              : "Either verified passkey can control this entire Testnet account. Use a different authenticator or security key. A synced copy cannot serve as an independent backup."}
          </p>
          {request.type === "replace" && (
            <p>
              Steed will test your replacement on the same account before revoking owner {request.id}.
            </p>
          )}
          <label className="choice">
            <input type="checkbox" checked={consent} onChange={(e) => setConsent(e.target.checked)} />
            {request.type === "revoke"
              ? "I have another verified passkey for this account."
              : "I understand the new key has full owner access."}
          </label>
          <button type="button" className="btn primary" disabled={running || !consent} onClick={confirm}>
            {request.type === "revoke" ? "Revoke this passkey" : "Enroll and test passkey"}
          </button>
          <button type="button" className="btn ghost" disabled={running} onClick={reset}>
            Cancel
          </button>
        </section>
      ) : (
        <>
          {name && (
            <div className="account-details">
              <h3>{a?.mode === "external" ? "Connected wallet" : "Smart account"}</h3>
              <CopyValue value={name} label="Stellar address" full />
            </div>
          )}
          {a?.mode === "passkey" ? (
            <section className="stack">
              <h3>Owner passkeys</h3>
              {a.owners.map((o) => (
                <div className="owner-row" key={o.ruleId}>
                  <strong>
                    {o.role} · {o.ruleId}
                  </strong>
                  <span>
                    {o.ruleId === a.ruleId ? "In use" : o.verified ? "Verified" : "Unverified"}
                  </span>
                  {o.ruleId !== a.ruleId && (
                    <div className="row">
                      <button
                        className="text-btn"
                        type="button"
                        onClick={() => setRequest({ type: "replace", id: o.ruleId })}
                      >
                        Replace
                      </button>
                      <button
                        className="text-btn"
                        type="button"
                        onClick={() => setRequest({ type: "revoke", id: o.ruleId })}
                      >
                        Revoke
                      </button>
                    </div>
                  )}
                </div>
              ))}
              <button
                type="button"
                className="btn primary"
                disabled={running}
                onClick={() => setRequest({ type: "add", id: 0 })}
              >
                <KeyRound />
                Add backup passkey
              </button>
              <p className="muted">
                If your first key is lost, sign in with the backup and replace the lost owner above.
              </p>
            </section>
          ) : (
            !a && (
              <section className="stack">
                <p>
                  {enabled
                    ? "Use a passkey to return to your sponsored Testnet work on this device."
                    : "You’re using the local rehearsal. Passkey accounts and wallet signing require a connected Testnet deployment."}
                </p>
                {name && <p>Sign in again to authorize a new action.</p>}
                {!name && (
                  <button
                    className="btn primary"
                    type="button"
                    disabled={!enabled || running}
                    onClick={() =>
                      act(
                        (c) => c.createPasskey(),
                        "Passkey ready. Enroll your independent backup next.",
                      )
                    }
                  >
                    <Fingerprint />
                    Create a passkey
                  </button>
                )}
                <button
                  className="btn secondary"
                  type="button"
                  disabled={!enabled || running}
                  onClick={() =>
                    act(
                      (c) => c.signIn(name || address ? { address: name || address.trim() } : {}),
                      "Signed in to the same account.",
                    )
                  }
                >
                  <KeyRound />
                  Sign in with a passkey
                </button>
                {enabled && !name && (
                  <details>
                    <summary>Recover on another device</summary>
                    <p className="muted">
                      Use your independently enrolled backup. You can supply the account address if
                      discovery needs help.
                    </p>
                    <label className="form-label">
                      Account address
                      <input
                        autoCapitalize="off"
                        autoComplete="off"
                        value={address}
                        onChange={(e) => setAddress(e.target.value)}
                        placeholder="C…"
                      />
                    </label>
                  </details>
                )}
                <button
                  className="btn ghost"
                  type="button"
                  disabled={!w.network?.wallet || running}
                  onClick={() => act((c) => c.connectVarial(), "Wallet connected on Stellar Testnet.")}
                >
                  <Wallet />
                  Connect Varial wallet
                </button>
                {!name && (
                  <>
                    <div className="hairline" />
                    <h3>Guest workspace</h3>
                    <p className="muted">
                      Try both cases without a wallet. Private details stay in this session. Public
                      receipt links remain readable after you leave.
                    </p>
                    <button
                      type="button"
                      className={"btn " + (enabled ? "secondary" : "primary")}
                      onClick={() => {
                        close();
                        router.push("/app");
                      }}
                    >
                      <UserRound />
                      Continue as guest
                      <ArrowRight />
                    </button>
                  </>
                )}
              </section>
            )
          )}
          {w.session && (
            <button type="button" disabled={running} className="btn ghost w-full mt-5" onClick={logout}>
              <LogOut />
              {name ? "Disconnect" : "End guest session"}
            </button>
          )}
        </>
      )}
      {running && (
        <p className="feedback" role="status">
          <Spinner />
          {w.step === "confirm" ? "Waiting for Testnet confirmation…" : "Waiting for authorization…"}
        </p>
      )}
      {error && (
        <p className="feedback alert" role="alert">
          {error}
        </p>
      )}
      {note && (
        <p className="feedback" role="status">
          {note}
        </p>
      )}
      {pending && (
        <button
          type="button"
          className="btn secondary"
          disabled={running}
          onClick={() =>
            act((c) => c.reconcile(), "Operation checked. Sign in again to confirm access.")
          }
        >
          <RotateCcw />
          Check pending change
        </button>
      )}
    </Drawer>
  );
}
