"use client";
import type { Account, AccountStep, SteedAccounts } from "@steed/accounts";
import type { NetworkStatus } from "@steed/engine/desk";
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
import { usePathname, useRouter, useSelectedLayoutSegments } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { passkeyRecovery } from "../lib/access";
import { archiveOnly, protectedPreview } from "../lib/mode";
import { PASSKEY_REMOVED } from "../lib/private-orders";
import { CopyValue, Drawer, Mark, Spinner, useInteractive } from "./parts";
import { errorMessage, UserNotice, useWorkspace } from "./workspace";

const destinations = [
  ["/app", "Desk"],
  ["/missions", "Missions"],
  ["/payments", "Payments"],
  ["/budgets", "Budgets"],
  ["/receipts", "Receipts"],
  ["/lab", "Proof lab"],
  ["/docs", "Docs"],
] as const;
// Docs and the link check belong to the shipments product too. There they show its menu, so nobody leaves it unawares.
const product = [
  ["/", "Shipments"],
  ["/verify", "Check a link"],
  ["/docs", "Docs"],
] as const;
const earlier = [
  "/app",
  "/missions",
  "/payments",
  "/budgets",
  "/receipts",
  "/lab",
  "/recover",
  "/examples",
];
/** A page of the earlier demos, or an address under one of them. */
const earlierPage = (path: string) =>
  path.startsWith("/r/") || earlier.some((root) => path === root || path.startsWith(`${root}/`));
// Every other address outside the shipment screens is the product's: its docs, its link check, and an address that
// is no page at all. lost: this is the page for an address that is no page, whatever that address is under.
const sharedPage = (path: string, archive: boolean, lost = false) =>
  !archive && (lost || !earlierPage(path));
/** The menu of a page outside the shipment screens. The archive holds the earlier demos alone. */
export const menuFor = (
  path: string,
  archive: boolean,
  lost = false,
): readonly (readonly [string, string])[] => (sharedPage(path, archive, lost) ? product : destinations);
/** Whether a page says under its header that it is one of the earlier demos. The desk says it on its own page. */
export const earlierLine = (path: string, archive: boolean, lost = false) =>
  !archive && !lost && earlierPage(path) && path !== "/app";
/**
 * Whether this is the page for an address that is no page. It is built once for all of them, so the server builds it
 * without the address and the browser has it. Both know that it is this page. What the header shows on it comes from
 * this alone and never from the address, so both show the same.
 */
export const useLost = () => useSelectedLayoutSegments()[0] === "/_not-found";

export function Navigation() {
  const path = usePathname();
  const lost = useLost();
  const shared = sharedPage(path, archiveOnly, lost);
  const interactive = useInteractive();
  const [show, setShow] = useState(false);
  const example = !lost && (path === "/examples" || path.startsWith("/examples/"));
  const sample = archiveOnly || example;
  const w = useWorkspace();
  const who = w.account?.address ?? w.session?.principalId;
  const identity = w.accessNotice
    ? "Review"
    : w.walletIssue
      ? "Check"
      : who
        ? shorten(who, 4)
        : w.savedSession
          ? "Guest"
          : "Account";
  const accessLabel = w.accessNotice ? "Review access" : w.walletIssue ? "Check wallet" : identity;
  const links = menuFor(path, archiveOnly, lost).map(([to, label]) => {
    const current =
      !lost &&
      (path === to ||
        (path === "/recover" && to === "/budgets") ||
        (example && to === "/receipts") ||
        path.startsWith(to + "/") ||
        (to === "/receipts" && (path.startsWith("/r/") || path === "/verify")));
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
          {/* The account here is the earlier demos' own. The product's pages have their own sign-in. */}
          {!archiveOnly && !shared && (
            <button
              className="account-toggle"
              type="button"
              disabled={!interactive}
              aria-label={`Account and access, ${accessLabel}`}
              aria-haspopup="dialog"
              aria-expanded={w.accessOpen}
              onClick={w.manage}
            >
              {identity}
              <ChevronDown size={16} />
            </button>
          )}
          <button
            className="icon-btn compact-menu"
            disabled={!interactive}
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
          {!shared && (
            <Link href="/verify" onClick={() => setShow(false)}>
              Verify receipt
            </Link>
          )}
        </nav>
      </Drawer>
      {earlierLine(path, archiveOnly, lost) && (
        <p className="earlier px-(--pad) pt-4 text-(--muted)">
          These are Steed’s earlier demos. They still run.{" "}
          <Link className="font-semibold text-(--text) underline" href="/">
            Shipments
          </Link>
        </p>
      )}
      {!archiveOnly && <Access />}
    </>
  );
}
type Task = { type: "add" | "revoke" | "replace"; id: number };

const prompts: Record<AccountStep, string> = {
  enroll: "Create your new passkey.",
  "verify-new": "Verify the passkey you just created.",
  "approve-add": "Switch back to your current passkey to approve the new owner.",
  "sign-in": "Sign in with an owner passkey for this account.",
  "sign-in-new": "Sign in with your new passkey.",
  "sign-in-remaining": "Sign in again with the passkey that approved removal.",
  revoke: "Use your current passkey to approve removal.",
  "revoke-replaced": "Use your replacement passkey to remove the old owner.",
  wallet: "Check the request in your wallet.",
  authorize: "Waiting for authorization…",
  confirm: "Waiting for Testnet confirmation…",
  reconcile: "Checking the original request…",
  ready: "Checking account access…",
};

export function AccessProgress({ active, step }: { active: boolean; step: AccountStep | null }) {
  const status = useRef<HTMLParagraphElement>(null);
  const message = active ? prompts[step ?? "ready"] : null;
  useEffect(() => {
    if (message) status.current?.scrollIntoView({ block: "nearest" });
  }, [message]);
  return (
    <p ref={status} className={active ? "feedback" : "sr-only"} role="status" aria-atomic="true">
      {active && (
        <>
          <Spinner />
          <span className="flex-1">{message}</span>
        </>
      )}
    </p>
  );
}

export function OwnerInstructions({ request }: { request: Task }) {
  if (request.type === "revoke")
    return (
      <>
        <p className="muted">Approve removal with your current passkey, then use it to sign in again.</p>
        <p className="muted">{PASSKEY_REMOVED}</p>
      </>
    );
  return (
    <>
      <p className="muted">
        Create and verify the new passkey. Use your current passkey to approve it, then sign in with the
        new one.
        {request.type === "replace" && (
          <> Use the replacement to remove owner {request.id}, then sign in with it again.</>
        )}
      </p>
      {request.type === "replace" && <p className="muted">{PASSKEY_REMOVED}</p>}
    </>
  );
}

export function accessOptions(principal?: string | null) {
  const external = principal?.startsWith("G");
  return {
    title: external ? "Wallet session" : "Smart account",
    passkey: !external,
    wallet: !principal || !!external,
  };
}

type AccessStatus = Pick<NetworkStatus, "network" | "wallet" | "passkeys" | "paused">;

export function accessMode(
  network: AccessStatus | undefined,
  offline: boolean,
  preview = protectedPreview(),
) {
  if (offline) return "offline";
  if (!network) return "checking";
  if (network.network === "local") return "local";
  if (network.passkeys || network.wallet) return "accounts";
  // A read-only service can also return two false flags. It might allow sign-in again later.
  if (preview && network.paused === false && network.passkeys === false && network.wallet === false)
    return "preview";
  return "unavailable";
}
export type AccessMode = ReturnType<typeof accessMode>;

export function accessNotice(notice: string, mode: AccessMode) {
  if (mode === "accounts") return notice;
  // Keep the session warning, but offer only actions that are available here.
  const next =
    mode === "preview" || mode === "local"
      ? " Select “Continue as guest” before starting a new run."
      : "";
  return notice.replace(/ Sign in(?: again)? or choose guest access.*$/, next);
}

export function accessDescription(
  network: AccessStatus | undefined,
  offline: boolean,
  supported: boolean | null,
  principal?: string | null,
  mode = accessMode(network, offline),
) {
  if (offline) return "Account services are offline. Check your connection and try again.";
  if (!network) return "Checking account availability…";
  if (network.network === "local")
    return "You’re using the local rehearsal. Passkeys and wallet signing require a Testnet deployment.";
  if (mode === "preview")
    return "This protected preview uses sponsored guest access. Passkeys and wallets are disabled.";
  if (mode === "unavailable") return "Sign-in is unavailable right now. Try again later.";
  if (!accessOptions(principal).passkey)
    return network.wallet
      ? "Reconnect the same wallet on Stellar Testnet. To use a different account, disconnect first."
      : "Wallet signing is unavailable on this deployment. Disconnect to change accounts.";
  if (!network.passkeys) return "Passkeys are unavailable on this deployment.";
  if (supported === false)
    return "Passkeys are unavailable in this browser. Use a supported browser on the original Steed address.";
  return principal
    ? "Sign in again with a verified owner passkey to authorize a new action."
    : "Use a passkey to return to your sponsored Testnet work.";
}

export function changeNotice(
  change: SteedAccounts["confirmedChange"],
  replacement = false,
  pending = false,
  restored = false,
) {
  if (!change) return;
  if (change.type === "create")
    return "Your account was created. Sign in with the new passkey to finish setup.";
  if (change.type === "remove")
    return `Owner ${change.ruleId} was removed. Sign in with a remaining passkey to continue.`;
  if (restored)
    return "An owner passkey was added. Sign in with it and review the owner list before removing any passkey.";
  if (replacement)
    return pending
      ? "The replacement was added. Check the pending removal before making another change."
      : "The replacement was added. Sign in again and check the owner list before removing the old passkey.";
  return "The backup was added. Sign in with that passkey to verify it before relying on it.";
}

export function OwnerList({
  account,
  disabled,
  choose,
}: {
  account: Account;
  disabled: boolean;
  choose: (task: Task) => void;
}) {
  return (
    <>
      {account.owners.map((o) => (
        <div className="owner-row" key={o.ruleId}>
          <strong>
            {o.role} · {o.ruleId}
          </strong>
          <span>{o.ruleId === account.ruleId ? "In use" : o.verified ? "Verified" : "Unverified"}</span>
          {o.ruleId !== account.ruleId && (
            <div className="row">
              {(["replace", "revoke"] as const).map((type) => {
                const action = type === "replace" ? "Replace" : "Revoke";
                return (
                  <button
                    key={type}
                    id={`owner-${type}-${o.ruleId}`}
                    className="text-btn min-h-11"
                    type="button"
                    disabled={disabled}
                    aria-label={`${action} ${o.role} passkey ${o.ruleId}`}
                    onClick={() => choose({ type, id: o.ruleId })}
                  >
                    {action}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      ))}
      <button
        type="button"
        id="owner-add-0"
        className="btn primary"
        disabled={disabled}
        onClick={() => choose({ type: "add", id: 0 })}
      >
        <KeyRound />
        Add backup passkey
      </button>
    </>
  );
}
type Pending = { id: string; owner: string | null; replacement: boolean; restored?: boolean };

/** The server retired an unused request. A fresh sign-in during that check
 * can still be accepted, but only for the original owner. */
export function retiredOwnerRequest(
  error: unknown,
  expected: string | null | undefined,
  controller: Pick<SteedAccounts, "account" | "pendingOperationId">,
) {
  const account = controller.account;
  return (
    !!expected &&
    error instanceof Error &&
    error.name === "AccountError" &&
    "code" in error &&
    error.code === "UNSUBMITTED" &&
    !controller.pendingOperationId &&
    account?.mode === "passkey" &&
    account.address === expected
  );
}

export function PendingAccess({
  owner,
  principal,
  active,
  busy,
  available,
  passkeys,
  restored = false,
  check,
  leave,
}: {
  owner: string | null;
  principal: string | null | undefined;
  active?: string;
  busy: boolean;
  available: boolean;
  passkeys: boolean;
  restored?: boolean;
  check: (signIn: boolean) => void;
  leave?: () => void;
}) {
  const different = !!principal && owner !== principal;
  const signIn = !!owner && (principal !== owner || active !== owner);
  return (
    <section className="stack">
      <h3>Pending passkey change</h3>
      <p className="muted">
        {restored && !different && "This tab saved a request ID. "}
        {different
          ? "This change belongs to another account. Disconnect before continuing."
          : signIn
            ? "Use a remaining owner passkey for the same account. Steed will check the original change without submitting it again."
            : "Check the original request without submitting it again."}
      </p>
      {!different && (
        <button
          type="button"
          className="btn primary"
          disabled={busy || !available || (signIn && !passkeys)}
          onClick={() => check(signIn)}
        >
          {signIn ? <KeyRound /> : <RotateCcw />}
          {signIn ? "Sign in and check change" : "Check pending change"}
        </button>
      )}
      {!owner && leave && (
        <>
          <p className="muted">
            Only the original guest can check this setup. If that session ended, try the new passkey at
            sign-in. Leaving this check won’t cancel the Testnet transaction.
          </p>
          <button type="button" className="btn ghost" disabled={busy} onClick={leave}>
            Return to sign-in
          </button>
        </>
      )}
    </section>
  );
}

function Access() {
  const w = useWorkspace();
  const router = useRouter();
  const path = usePathname();
  const [running, setRunning] = useState(false);
  const [error, setError] = useState("");
  const [request, setRequest] = useState<Task | null>(null);
  const [note, setNote] = useState("");
  const [memory, setPending] = useState<Pending | null>(null);
  const reminders = !archiveOnly && w.accessOpen ? passkeyRecovery(w.network) : undefined;
  const saved = !memory && !running && w.savedSession && reminders?.read(w.savedSession);
  const pending: Pending | null =
    memory ??
    (saved && w.savedSession
      ? { id: saved, owner: w.savedSession.principalId, replacement: false, restored: true }
      : null);
  const [consent, setConsent] = useState(false);
  const [address, setAddress] = useState("");
  const a = w.account;
  const name = a?.address ?? w.savedSession?.principalId;
  const options = accessOptions(name);
  const [supported, setSupported] = useState<boolean | null>(null);
  const checkbox = useRef<HTMLInputElement>(null);
  const trigger = useRef<string | null>(null);
  useEffect(() => {
    if (w.accessOpen)
      setSupported(window.isSecureContext && typeof window.PublicKeyCredential !== "undefined");
  }, [w.accessOpen]);
  useEffect(() => {
    if (request) {
      trigger.current = `owner-${request.type}-${request.id}`;
      checkbox.current?.focus();
    } else if (trigger.current) {
      document.getElementById(trigger.current)?.focus();
      trigger.current = null;
    }
  }, [request]);
  useEffect(() => {
    if (!a && !running) {
      setRequest(null);
      setConsent(false);
    }
  }, [a, running]);
  const testnet = w.network?.network === "testnet";
  const available = testnet && !w.offline && w.savedSession !== undefined;
  const enabled = available && supported && w.network?.passkeys;
  const enroll = enabled && w.network?.paused === false;
  const ownerChanges =
    enabled && (w.network?.paused === false || w.network?.admissionPausedOnly === true);
  const wallet = available && w.network?.wallet;
  const disabled = running || !!pending;
  const mode = accessMode(w.network, w.offline);
  const context = accessDescription(w.network, w.offline, supported, name, mode);
  const reset = () => {
    setRequest(null);
    setError("");
    setConsent(false);
    setAddress("");
    setNote("");
  };
  const close = () => {
    reset();
    w.setAccessOpen(false);
  };
  async function act(
    fn: (account: SteedAccounts) => Promise<unknown>,
    success: string | ((owner: SteedAccounts) => string),
  ) {
    if (running) return;
    if (pending?.restored) setPending(pending);
    setRunning(true);
    setError("");
    setNote("");
    let owner: SteedAccounts | undefined;
    try {
      owner = await w.owner();
      await fn(owner);
      await w.syncAccount(owner);
      reset();
      setNote(typeof success === "string" ? success : success(owner));
    } catch (e) {
      if (owner && retiredOwnerRequest(e, pending?.owner, owner)) {
        reset();
        try {
          await w.syncAccount(owner);
          setNote(errorMessage(e));
        } catch (error) {
          setError(errorMessage(error));
        }
        return;
      }
      const committed = changeNotice(
        owner?.confirmedChange,
        pending?.replacement ?? request?.type === "replace",
        !!owner?.pendingOperationId,
        pending?.restored,
      );
      // The service may have revoked older owner sessions before this tab
      // received the reply. Other tabs must recheck, even after cancellation.
      if (committed || owner?.pendingOwnerAddress || (a && !owner?.account)) w.notifyAccessChange();
      if (committed) {
        reset();
        w.lostAccess(committed);
      } else {
        setError(errorMessage(e));
      }
      await w.syncAccount(undefined, committed).catch(() => {});
    } finally {
      setRunning(false);
      if (owner?.pendingOperationId) {
        setRequest(null);
        setConsent(false);
        setPending({
          id: owner.pendingOperationId,
          owner: owner.pendingOwnerAddress,
          replacement: pending?.replacement ?? request?.type === "replace",
          restored: pending?.restored,
        });
      } else if (owner) setPending(null);
    }
  }
  async function chooseGuest() {
    if (running) return;
    setRunning(true);
    setError("");
    try {
      await w.guest(true);
      close();
      if (path !== "/missions" && path !== "/payments" && path !== "/app") router.push("/app");
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setRunning(false);
    }
  }
  async function logout() {
    setRunning(true);
    try {
      await w.signOut();
      reset();
      if (!pending?.owner) setPending(null);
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
      <p className="muted mb-5">
        This sign-in is for the earlier demos only. It does not sign you in to{" "}
        <Link className="font-semibold underline" href="/" onClick={close}>
          Shipments
        </Link>
        .
      </p>
      {w.accessNotice && !running && (
        <p className="feedback warn mb-5" role="status">
          {accessNotice(w.accessNotice, mode)}
        </p>
      )}
      {w.walletIssue && (
        <div className="stack mb-5">
          <p role="alert">
            Steed couldn’t check your wallet. Unlock the extension and check again before signing.
          </p>
          <button
            type="button"
            className="btn ghost"
            disabled={running}
            onClick={() => void w.checkWallet()}
          >
            Check wallet
          </button>
        </div>
      )}
      {request && (a?.mode === "passkey" || running) ? (
        <section className="stack">
          <p>
            {request.type === "revoke"
              ? "This removes owner " + request.id + " from this account. It cannot sign again."
              : "Either verified passkey can control this entire Testnet account. Use a different authenticator or security key. A synced copy cannot serve as an independent backup."}
          </p>
          <OwnerInstructions request={request} />
          <label className="choice">
            <input
              ref={checkbox}
              type="checkbox"
              disabled={disabled}
              checked={consent}
              onChange={(e) => setConsent(e.target.checked)}
            />
            {request.type === "revoke"
              ? "I have another verified passkey for this account."
              : "I understand the new key has full owner access."}
          </label>
          <button
            type="button"
            className="btn primary"
            disabled={!ownerChanges || disabled || !consent}
            onClick={confirm}
          >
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
              <h3>{a?.mode === "external" ? "Connected wallet" : options.title}</h3>
              <CopyValue value={name} label="Stellar address" full />
            </div>
          )}
          {pending ? (
            <>
              <PendingAccess
                owner={pending.owner}
                principal={w.savedSession?.principalId}
                active={a?.address}
                busy={running}
                available={available}
                passkeys={!!enabled}
                restored={pending.restored}
                leave={() => {
                  if (!w.forgetEnrollment(pending.id)) return;
                  if (w.savedSession) reminders?.clear(w.savedSession, pending.id);
                  setPending(null);
                  reset();
                  setNote("Try the new passkey before creating another account.");
                }}
                check={(signIn) =>
                  act(
                    async (c) => {
                      if (!c.pendingOperationId && pending.restored && w.savedSession)
                        c.restorePending(w.savedSession);
                      if (c.pendingOperationId !== pending.id)
                        throw new UserNotice("Sign in again to check your owner list.");
                      if (signIn) await c.signIn();
                      await c.reconcile();
                    },
                    (c) => {
                      if (c.account && c.confirmedChange?.type === "add" && pending.replacement)
                        return "Replacement added. Review the owner list before removing the old passkey.";
                      if (c.account) return "Change confirmed. Review your owner passkeys.";
                      return (
                        changeNotice(c.confirmedChange, pending.replacement, false, pending.restored) ??
                        "Change checked. Sign in to confirm access."
                      );
                    },
                  )
                }
              />
              {(!available || (pending.owner && !a && !enabled)) && <p className="muted">{context}</p>}
            </>
          ) : a?.mode === "passkey" ? (
            <section className="stack">
              <h3>Owner passkeys</h3>
              <OwnerList account={a} disabled={!ownerChanges || disabled} choose={setRequest} />
              {!ownerChanges && supported !== null && (
                <p className="muted">{w.network?.paused ? "Owner changes are paused." : context}</p>
              )}
              <p className="muted">
                If your first key is lost, sign in with the backup and replace the lost owner above.
              </p>
            </section>
          ) : (
            !a && (
              <section className="stack">
                <p>{context}</p>
                {mode === "accounts" && w.savedSession && !name && (
                  <p className="muted">Signing in to an existing account opens that workspace.</p>
                )}
                {testnet && w.network?.paused && (
                  <p className="muted">
                    {w.network.passkeys
                      ? w.network.admissionPausedOnly
                        ? "New sponsorship is paused. Existing owners can still manage their passkeys."
                        : "New sponsorship and owner changes are paused."
                      : "New sponsorship is paused."}
                  </p>
                )}
                {!name && (
                  <button
                    className="btn primary"
                    type="button"
                    disabled={!enroll || disabled}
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
                {options.passkey && (
                  <form
                    className="stack"
                    onSubmit={(event) => {
                      event.preventDefault();
                      if (!enabled || disabled) return;
                      const expected = name || address.trim();
                      void act(
                        (c) => c.signIn(expected ? { address: expected } : {}),
                        "Signed in to the same account.",
                      );
                    }}
                  >
                    <button className="btn secondary" type="submit" disabled={!enabled || disabled}>
                      <KeyRound />
                      Sign in with a passkey
                    </button>
                    {enabled && !name && (
                      <details
                        onToggle={(event) => {
                          if (!event.currentTarget.open) setAddress("");
                        }}
                      >
                        <summary>Recover on another device</summary>
                        <p className="muted">
                          Choose your independently enrolled backup when signing in. If automatic lookup
                          fails, enter your Steed account address and try again with that passkey.
                        </p>
                        <label className="form-label">
                          Account address (optional)
                          <input
                            autoCapitalize="off"
                            autoComplete="off"
                            spellCheck={false}
                            value={address}
                            disabled={disabled}
                            onChange={(e) => setAddress(e.target.value)}
                            placeholder="C…"
                          />
                        </label>
                      </details>
                    )}
                  </form>
                )}
                {options.wallet && (
                  <button
                    className="btn ghost"
                    type="button"
                    disabled={!wallet || disabled}
                    onClick={() =>
                      act(
                        (c) => c.connectVarial(name || undefined),
                        "Wallet connected on Stellar Testnet.",
                      )
                    }
                  >
                    <Wallet />
                    {name ? "Reconnect Varial wallet" : "Connect Varial wallet"}
                  </button>
                )}
                {!name && (
                  <>
                    <div className="hairline" />
                    <h3>Guest workspace</h3>
                    <p className="muted">
                      A new guest session can’t reopen private runs. Download your receipts before you
                      leave.
                    </p>
                    <button
                      type="button"
                      className={`btn ${enabled ? "secondary" : "primary"}`}
                      disabled={
                        disabled ||
                        w.savedSession === undefined ||
                        w.offline ||
                        (!w.savedSession && w.network?.paused)
                      }
                      onClick={chooseGuest}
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
          {w.savedSession && (
            <button type="button" disabled={running} className="btn ghost w-full mt-5" onClick={logout}>
              <LogOut />
              {name ? "Disconnect" : "End guest session"}
            </button>
          )}
        </>
      )}
      <AccessProgress active={running} step={w.step} />
      {error && error !== w.accessNotice && (
        <p className="feedback alert" role="alert">
          {error}
        </p>
      )}
      {note && (
        <p className="feedback" role="status">
          {note}
        </p>
      )}
    </Drawer>
  );
}
