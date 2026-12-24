"use client";
import type { Account, AccountStep, SteedAccounts } from "@steed/accounts";
import {
  ClientError,
  createServiceClient,
  type Operation,
  type PublicSession,
  type Run,
  type StartInput,
} from "@steed/api/client";
import type { DeskState, Draft, NetworkStatus } from "@steed/engine/desk";
import type { ProofTiming } from "@steed/prover-worker";
import type { Receipt } from "@steed/schema";
import {
  onlineManager,
  QueryClient,
  QueryClientProvider,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { MotionConfig } from "motion/react";
import { usePathname, useRouter } from "next/navigation";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";
import {
  accessEvents,
  acknowledgeStart,
  actionNotice,
  passkeyRecovery,
  startKey,
  visibleSession,
  watchPrivateCases,
} from "../lib/access";
import { fundingIssue, reviewIssue } from "../lib/funding";
import { archiveOnly, protectedPreview } from "../lib/mode";
import {
  canSubmitStart,
  clearStart,
  definiteRejection,
  pendingStart,
  prepareStart,
  recoverStart,
} from "../lib/start-recovery";

export type DeskRun = Run<DeskState>;
export type ClaimTiming = ProofTiming & { confirmationMs: number };
export function useClaimTiming(s: DeskState) {
  const { session } = useWorkspace();
  return useQuery<ClaimTiming | null>({
    queryKey: ["private", session?.workspaceId, "timing", s.agreement.id, s.revision],
    enabled: false,
    queryFn: () => null,
  }).data;
}
type API = ReturnType<typeof createServiceClient<DeskState, Receipt>>;
type Context = {
  api: API;
  network: NetworkStatus | undefined;
  offline: boolean;
  clock: () => number;
  session: PublicSession | null | undefined;
  guest: (explicit?: boolean) => Promise<PublicSession>;
  savedSession: PublicSession | null | undefined;
  isCurrent: (expected: PublicSession) => boolean;
  forgetEnrollment: (pendingId: string) => boolean;
  notifyAccessChange: () => void;
  accessNotice: string | null;
  walletIssue: boolean;
  checkWallet: () => Promise<void>;
  lostAccess: (reason?: string) => void;
  account: Account | null;
  owner: () => Promise<SteedAccounts>;
  step: AccountStep | null;
  manage: () => void;
  accessOpen: boolean;
  setAccessOpen: (open: boolean) => void;
  signOut: () => Promise<void>;
  syncAccount: (authenticated?: SteedAccounts, reason?: string) => Promise<void>;
  retry: () => void;
};
const Desk = createContext<Context | null>(null);
export function useWorkspace() {
  const value = useContext(Desk);
  if (!value) throw Error("Missing workspace");
  return value;
}
export const errorMessage = (error: unknown) => {
  if (error instanceof ClientError) return error.detail.message;
  if (error instanceof Error && error.name === "AccountError") return error.message;
  if (error instanceof Error && error.name === "ProofError") {
    if (error.message === "ARTIFACT_MISMATCH")
      return "The proving files have changed. Refresh before trying again.";
    if (error.message === "EVIDENCE_INCOMPLETE")
      return "The evidence is incomplete. Reload the case to check its latest state.";
    return "The local proof could not be verified. Reload to check the proving files and try again.";
  }
  if (error instanceof UserNotice) return error.message;
  return "Something interrupted this action. Refresh to check the case before trying again.";
};
export class UserNotice extends Error {}
// The account drawer owns these notices. A second copy on a case would survive sign-in.
class AccessReview extends UserNotice {}
export function Workspace({ children }: { children: ReactNode }) {
  const [client] = useState(
    () =>
      new QueryClient({
        defaultOptions: { queries: { retry: 1, retryDelay: 600, refetchOnWindowFocus: true } },
      }),
  );
  return (
    <QueryClientProvider client={client}>
      <MotionConfig reducedMotion="user">
        <Scope>{children}</Scope>
      </MotionConfig>
    </QueryClientProvider>
  );
}
const accessChanged =
  "Your session ended or changed. Sign in again or choose guest access before starting another agreement.";
const accessKey = "steed.access";
const networkFreshMs = 60_000;
function rememberAccess(value: "review" | "owner" | null) {
  try {
    if (value) sessionStorage.setItem(accessKey, value);
    else sessionStorage.removeItem(accessKey);
  } catch {
    // Tab storage is optional. No credential, address or workspace id is persisted.
  }
}
function needsReview(fresh: PublicSession | null) {
  try {
    const marker = sessionStorage.getItem(accessKey);
    return marker === "review" || (marker === "owner" && !fresh?.principalId);
  } catch {
    return false;
  }
}
function sessionGone(error: unknown) {
  return error instanceof ClientError && (error.status === 401 || error.detail.code === "NO_SESSION");
}
export function sessionChanged(before: PublicSession | null | undefined, fresh: PublicSession | null) {
  if (before === undefined) return false;
  if (before === null) return !!fresh?.principalId;
  return (
    !fresh ||
    before.workspaceId !== fresh.workspaceId ||
    before.principalId !== fresh.principalId ||
    before.csrfToken !== fresh.csrfToken
  );
}
// A cold service can time out on the first read. Never retry an action or
// let an older request restore access after a sign-out or account change.
export async function restoreOnOpen(api: Pick<API, "restore">, stillOpening: () => boolean) {
  try {
    return await api.restore();
  } catch (error) {
    if (
      !(error instanceof ClientError) ||
      error.detail.code !== "SERVICE_UNAVAILABLE" ||
      !error.detail.retryable ||
      ![0, 502, 503, 504].includes(error.status) ||
      !stillOpening()
    )
      throw error;
    await new Promise((resolve) => setTimeout(resolve, 600));
    if (!stillOpening()) throw error;
    return api.restore();
  }
}
export async function fundingSession(
  api: Pick<API, "guest" | "restore">,
  before: PublicSession | null | undefined,
  { clock, review, explicit }: { clock: () => number; review?: string | null; explicit?: boolean },
) {
  if (review && !explicit) return { state: before ?? null, blocked: review };
  // A POST creates a sponsored guest when a cookie is absent. Never use it to probe a known session.
  const restored = before === null ? null : await api.restore();
  const state = before || restored ? restored : await api.guest();
  if (!state || state.expiresAt <= clock() || sessionChanged(before, state))
    return { state, blocked: accessChanged };
  if (explicit && state.principalId)
    return { state, blocked: "Disconnect your account before continuing as a guest." };
  return { state, blocked: null };
}

function Scope({ children }: { children: ReactNode }) {
  const router = useRouter();
  const pathname = usePathname();
  const page = useMemo(() => ({ pathname }), [pathname]);
  const currentPage = useRef(page);
  useLayoutEffect(() => {
    currentPage.current = page;
  }, [page]);
  const query = useQueryClient();
  const [api] = useState(() =>
    createServiceClient<DeskState, Receipt>({ protectedPreview: protectedPreview() }),
  );
  const [accessOpen, setAccessOpen] = useState(false);
  const [account, setAccount] = useState<Account | null>(null);
  const [step, setStep] = useState<AccountStep | null>(null);
  const controller = useRef<SteedAccounts | null>(null);
  const controllerRelease = useRef<{ core: string; epoch: string } | null>(null);
  const publicPage =
    pathname.startsWith("/r/") ||
    pathname.startsWith("/verify") ||
    pathname.startsWith("/docs") ||
    pathname === "/examples" ||
    pathname.startsWith("/examples/") ||
    pathname === "/receipts/compare";
  const net = useQuery({
    queryKey: ["network"],
    enabled: !archiveOnly,
    queryFn: async () => {
      const data = await api.network<NetworkStatus>();
      return { ...data, offset: data.now - Date.now() / 1000 };
    },
    staleTime: networkFreshMs,
    refetchInterval: 90000,
  });
  const [session, setSession] = useState<PublicSession | null | undefined>(
    archiveOnly ? null : undefined,
  );
  const [notice, setNotice] = useState<string | null>(null);
  const [walletIssue, setWalletIssue] = useState(false);
  const serverSession = useRef<PublicSession | null | undefined>(undefined);
  const decision = useRef<string | null>(null);
  const revision = useRef(0);
  const [checked, setChecked] = useState(archiveOnly);
  const waiting = useRef(!archiveOnly);
  const peer = useRef<ReturnType<typeof accessEvents> | null>(null);
  const suspend = useCallback(() => {
    revision.current++;
    waiting.current = true;
    setChecked(false);
  }, []);
  const network = net.data;
  const offset = network?.offset ?? 0;
  const clock = () => Date.now() / 1000 + offset;
  useEffect(() => {
    if (archiveOnly) return;
    return watchPrivateCases(query, () => Date.now() / 1000 + offset, document);
  }, [query, offset]);

  const update = useCallback(
    (fresh: PublicSession | null, mode: "restore" | "accept" | "end", reason?: string) => {
      const before = serverSession.current;
      const changed = sessionChanged(before, fresh);
      const review =
        reason ??
        (mode === "restore"
          ? (decision.current ?? (changed || (!before && needsReview(fresh)) ? accessChanged : null))
          : null);
      revision.current++;
      waiting.current = false;
      setChecked(true);
      serverSession.current = fresh;
      if (changed || before?.workspaceId !== fresh?.workspaceId || mode === "end")
        void query.invalidateQueries({ queryKey: ["network"], exact: true });
      decision.current = review;
      rememberAccess(review ? "review" : fresh?.principalId ? "owner" : null);
      if (changed || review || mode === "end") {
        query.removeQueries({ queryKey: ["private"] });
        if (!controller.current?.pendingOperationId && mode !== "accept") controller.current = null;
        setWalletIssue(false);
      }
      const active = controller.current?.account;
      setAccount(!review && active?.address === fresh?.principalId ? (active ?? null) : null);
      setSession(fresh);
      setNotice(review);
      setStep(null);
      return review;
    },
    [query],
  );

  const lostAccess = useCallback(
    (reason = accessChanged) => {
      update(null, "end", reason);
    },
    [update],
  );

  const checkWallet = useCallback(async () => {
    const owner = controller.current;
    if (!owner || owner.isBusy || owner.account?.mode !== "external") return;
    try {
      await owner.checkWallet();
      if (controller.current === owner) setWalletIssue(false);
    } catch (error) {
      if (controller.current !== owner) return;
      if (!owner.account) {
        lostAccess(errorMessage(error));
        peer.current?.send();
      } else setWalletIssue(true);
    }
  }, [lostAccess]);

  const refresh = useCallback(async () => {
    if (archiveOnly || controller.current?.isBusy) return;
    const token = ++revision.current;
    try {
      const fresh = await restoreOnOpen(
        api,
        () =>
          waiting.current &&
          revision.current === token &&
          !controller.current?.isBusy &&
          onlineManager.isOnline(),
      );
      if (revision.current !== token || controller.current?.isBusy) return;
      update(fresh, "restore");
      await checkWallet();
    } catch {
      // An interrupted read cannot prove the user signed out. A known session still expires on time.
      if (revision.current !== token || controller.current?.isBusy) return;
      if (waiting.current || serverSession.current === undefined)
        lostAccess("We couldn’t restore your session. Check your connection and try again.");
      else await checkWallet();
    }
  }, [api, checkWallet, lostAccess, update]);
  const watchSession = !archiveOnly && (!publicPage || accessOpen);
  const visible = archiveOnly || (watchSession && checked);
  const client = useMemo(
    () => (session && visible ? { ...api, ...api.commands(session) } : api),
    [api, session, visible],
  );
  // Browsing a public receipt should not keep a private desk ready to paint on Back.
  useLayoutEffect(() => {
    if (!archiveOnly && !watchSession) suspend();
  }, [watchSession, suspend]);
  useEffect(() => {
    if (archiveOnly) return;
    const events = accessEvents(() => {
      // Hide the old snapshot first. Only a fresh server reply can restore it.
      // An unchanged cookie may survive an interrupted sign-in in another tab.
      if (serverSession.current) {
        if (controller.current?.isBusy) lostAccess();
        else suspend();
      }
      if (watchSession) void refresh();
    }, window);
    peer.current = events;
    return () => {
      peer.current = null;
      events.close();
    };
  }, [watchSession, lostAccess, refresh, suspend]);
  useEffect(() => {
    if (!watchSession) return;
    const hide = (event: PageTransitionEvent) => {
      if (event.persisted) flushSync(suspend);
    };
    const active = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    active();
    document.addEventListener("visibilitychange", active);
    window.addEventListener("pagehide", hide);
    window.addEventListener("pageshow", active);
    window.addEventListener("focus", active);
    return () => {
      document.removeEventListener("visibilitychange", active);
      window.removeEventListener("pagehide", hide);
      window.removeEventListener("pageshow", active);
      window.removeEventListener("focus", active);
    };
  }, [watchSession, refresh, suspend]);
  useEffect(() => {
    if (!session) return;
    const timer = setTimeout(
      () => {
        if (serverSession.current === session) lostAccess();
      },
      Math.max(0, (session.expiresAt - offset) * 1000 - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [session, offset, lostAccess]);
  useEffect(
    () =>
      query.getQueryCache().subscribe((event) => {
        if (event.type !== "updated" || event.action.type !== "error") return;
        const [scope, id] = event.query.queryKey;
        if (
          scope === "private" &&
          id === serverSession.current?.workspaceId &&
          sessionGone(event.action.error)
        )
          lostAccess();
      }),
    [query, lostAccess],
  );

  const syncAccount = async (authenticated?: SteedAccounts, reason?: string) => {
    const owner = authenticated ?? controller.current;
    const principal = owner?.account?.address;
    revision.current++;
    let state: PublicSession | null;
    try {
      state = await api.restore();
    } catch (error) {
      lostAccess(reason ?? "The session could not be confirmed. Sign in again before starting work.");
      throw error;
    }
    if (principal && principal !== state?.principalId) {
      lostAccess();
      throw new UserNotice(accessChanged);
    }
    // A concurrent private read can see the old session revoked while a new owner logs in.
    // Only the controller that just authenticated can reclaim the matching fresh session.
    if (authenticated && principal) controller.current = authenticated;
    const changed = !serverSession.current || sessionChanged(serverSession.current, state);
    update(state, principal && authenticated ? "accept" : "restore", reason);
    if (authenticated?.confirmedChange || (authenticated && principal && changed && !reason))
      peer.current?.send();
    query.removeQueries({ queryKey: ["private"] });
    setWalletIssue(false);
  };

  const guest = async (explicit = false) => {
    if (archiveOnly) throw new UserNotice("This archive is read-only.");
    const before = serverSession.current;
    const token = ++revision.current;
    const { state, blocked } = await fundingSession(api, before, {
      clock,
      explicit,
      review: decision.current ?? (!before && needsReview(null) ? accessChanged : null),
    });
    if (page !== currentPage.current) throw new AccessReview(accessChanged);
    if (token !== revision.current) {
      setAccessOpen(true);
      throw new UserNotice("Your session changed. Review access before starting again.");
    }
    if (blocked || !state) {
      update(state, "restore", blocked ?? accessChanged);
      setAccessOpen(true);
      throw new AccessReview(blocked ?? accessChanged);
    }
    update(state, explicit ? "accept" : "restore");
    if (!before && !state.principalId) peer.current?.send();
    return state;
  };
  const owner = async () => {
    if (!network?.core || network.network !== "testnet")
      throw new UserNotice("Account access requires an active Testnet deployment.");
    if (!controller.current) {
      const { createSteedAccounts } = await import("@steed/accounts");
      if (!controller.current) {
        const access = createSteedAccounts({
          core: network.core,
          recovery: archiveOnly ? undefined : passkeyRecovery(network),
          onStep: setStep,
          onSession: (next) => {
            // An owner change revokes prior sessions before the follow-up
            // passkey prompt. It may be cancelled or left open indefinitely.
            if (next || !access.confirmedChange) return;
            if (controller.current === access) suspend();
            peer.current?.send();
          },
        });
        controllerRelease.current = { core: network.core, epoch: network.epoch };
        controller.current = access;
      }
    }
    if (
      controllerRelease.current?.core !== network.core ||
      controllerRelease.current.epoch !== network.epoch
    )
      throw new UserNotice("The Testnet deployment changed. Reload before using account controls.");
    return controller.current;
  };
  const signOut = async () => {
    const previous = controller.current;
    revision.current++;
    try {
      const current = serverSession.current;
      if (previous?.account && previous.account.address === current?.principalId)
        await previous.disconnect();
      else if (current) await api.logout(current);
    } catch (error) {
      if (
        error instanceof ClientError &&
        error.status === 403 &&
        error.detail.code === "NOT_AUTHORIZED"
      ) {
        // A replacement cookie can no longer be logged out with the old token.
        // Refresh for review, without retrying under the replacement identity.
        lostAccess();
        await refresh();
        throw new AccessReview(accessChanged);
      }
      if (!sessionGone(error)) {
        lostAccess("We couldn’t confirm sign-out. Reconnect and try disconnecting again.");
        await refresh();
        throw error;
      }
    }
    // The original guest is required to check a first enrollment. An owner
    // change can still be checked after a fresh login to the same account.
    if (!previous?.pendingOwnerAddress) controller.current = null;
    peer.current?.send();
    update(null, "end", "Signed out. Sign in or choose guest access to start a new agreement.");
    setAccessOpen(false);
    router.replace("/app");
  };
  return (
    <Desk.Provider
      value={{
        api: client,
        network,
        offline: net.isError,
        session: visibleSession(session, visible, notice, clock()),
        savedSession: visible ? session : undefined,
        forgetEnrollment: (pendingId) => {
          const owner = controller.current;
          if (!owner) return true;
          if (owner.isBusy || owner.pendingOwnerAddress || owner.pendingOperationId !== pendingId)
            return false;
          controller.current = null;
          setStep(null);
          return true;
        },
        notifyAccessChange: () => peer.current?.send(),
        isCurrent: (expected) =>
          page === currentPage.current &&
          !waiting.current &&
          !decision.current &&
          expected.expiresAt > clock() &&
          !sessionChanged(expected, serverSession.current ?? null),
        accessNotice: visible ? notice : null,
        walletIssue: visible && walletIssue,
        checkWallet,
        lostAccess,
        account: visible ? account : null,
        step,
        guest,
        clock,
        manage: () => setAccessOpen(true),
        accessOpen,
        setAccessOpen,
        owner,
        signOut,
        syncAccount,
        retry: () => {
          void net.refetch();
          void refresh();
        },
      }}
    >
      {children}
    </Desk.Provider>
  );
}

export function useList() {
  const { api, session } = useWorkspace();
  return useQuery({
    queryKey: ["private", session?.workspaceId, "runs"],
    queryFn: api.runs,
    enabled: !!session,
    refetchInterval: (q) => (q.state.data?.some((r) => !r.terminal) ? 8000 : false),
  });
}

function resumable(status?: NetworkStatus) {
  return (
    status?.network === "testnet" &&
    (status.paused === false || (status.paused === true && status.admissionPausedOnly === true))
  );
}

/** Timers and in-flight operations can outlive the render that scheduled them. */
export async function resumeExisting(
  query: QueryClient,
  api: Pick<API, "commands">,
  isCurrent: Context["isCurrent"],
  expected: PublicSession,
  id: string,
) {
  const status = query.getQueryState<NetworkStatus>(["network"]);
  if (
    !onlineManager.isOnline() ||
    !isCurrent(expected) ||
    status?.status !== "success" ||
    status.fetchStatus !== "idle" ||
    !resumable(status.data)
  )
    return null;
  const age = Date.now() - status.dataUpdatedAt;
  if (status.isInvalidated || age < 0 || age >= networkFreshMs) {
    void query.refetchQueries({ queryKey: ["network"], exact: true, type: "active" });
    return null;
  }
  return (await api.commands(expected).resume(id)).operation;
}

export function useRun(id?: string) {
  const { api, session, isCurrent, clock, network, offline } = useWorkspace();
  const query = useQueryClient();
  const view = useQuery<DeskRun | null>({
    queryKey: ["private", session?.workspaceId, "run", id],
    queryFn: ({ signal }) => api.run(id!, signal),
    enabled: !!id && !!session,
    retry: (count, error) => count < 1 && !(error instanceof ClientError && error.status === 404),
    refetchInterval: (q) => {
      const r = q.state.data;
      if (!r || r.terminal) return false;
      const s = r.state;
      if (r.progress || r.settling) return 950;
      if (!s) return 1200;
      if (s.stage === "executing") return s.mission && clock() < s.mission.endsAt - 1 ? 2400 : 850;
      return s.agreement.claimEnd < clock() + 2 ? 1700 : 10000;
    },
  });
  const opened = view.data?.state ? view.data.kind : null;
  useEffect(() => {
    if (!session || !id || !opened || !isCurrent(session)) return;
    try {
      void acknowledgeStart(startKey(session, opened), id, sessionStorage, async (intent) => {
        const result = await api.commands(session).findStart(intent);
        return isCurrent(session) ? result : { operation: null };
      }).catch(() => {});
    } catch {
      // Keep the retry key if tab storage or the session lookup is unavailable.
    }
  }, [id, opened, session, api, isCurrent]);
  const active = view.data && !view.data.terminal ? view.data : null;
  const offset =
    network && "offset" in network && typeof network.offset === "number" ? network.offset : 0;
  const next =
    active?.state?.stage === "executing"
      ? (active.state.mission?.endsAt ?? active.state.agreement.openedAt + 1)
      : (active?.state?.agreement.claimEnd ?? 0);
  const workspace = session?.workspaceId;
  const delegated = Boolean(active && workspace && resumable(network) && !offline);
  useEffect(() => {
    if (!delegated || !id || !session) return;
    let stop = false;
    let timer: ReturnType<typeof setTimeout>;
    const check = async () => {
      if (stop) return;
      try {
        // Resume the existing operation after an interrupted worker. The server alone decides what is due.
        const operation = await resumeExisting(query, api, isCurrent, session, id);
        if (!stop && operation)
          await query.invalidateQueries({ queryKey: ["private", workspace, "run", id] });
      } catch {
        /* A GET will surface session or connectivity failures. */
      }
      if (!stop)
        timer = setTimeout(check, Math.max(7000, Math.min(45000, (next - offset) * 1000 - Date.now())));
    };
    timer = setTimeout(check, 700);
    return () => {
      stop = true;
      clearTimeout(timer);
    };
  }, [api, id, delegated, workspace, next, offset, query, session, isCurrent]);
  return {
    data: view.data ?? undefined,
    error:
      view.data === null
        ? new UserNotice("This private case is unavailable. You can still open a saved public receipt.")
        : view.error,
  };
}
export function useNow(ms = 1000) {
  const { clock } = useWorkspace();
  const [local, setLocal] = useState<number | null>(null);
  useEffect(() => {
    setLocal(Date.now() / 1000);
    const interval = setInterval(() => setLocal(Date.now() / 1000), ms);
    return () => clearInterval(interval);
  }, [ms]);
  return local === null ? 0 : clock();
}
export function runLink(run: DeskRun) {
  return (run.kind === "mission" ? "/missions/" : "/payments/") + encodeURIComponent(run.runId);
}

export function useActions(run?: DeskRun) {
  const w = useWorkspace();
  const query = useQueryClient();
  const router = useRouter();
  const abort = useRef<AbortController | null>(null);
  const active = useRef(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<{ message: string; pendingAt?: number } | null>(null);
  const [proving, setProving] = useState(false);
  const present = useRef(false);
  useLayoutEffect(() => {
    present.current = true;
    return () => {
      present.current = false;
      abort.current?.abort();
    };
  }, []);
  const guard = async (label: string, fn: (bind: (session: PublicSession) => void) => Promise<void>) => {
    if (active.current) return;
    active.current = true;
    setBusy(label);
    setError(null);
    let expected = w.session;
    try {
      await fn((next) => {
        expected = next;
      });
    } catch (e) {
      if (e instanceof AccessReview || !present.current || (expected && !w.isCurrent(expected))) return;
      if (sessionGone(e)) {
        w.lostAccess();
        w.manage();
        return;
      }
      if (e instanceof Error && e.name === "AccountError" && "code" in e) {
        if (["ACCOUNT_CHANGED", "WRONG_NETWORK", "REVOKED", "SIGN_IN"].includes(String(e.code))) {
          w.lostAccess(errorMessage(e));
          w.notifyAccessChange();
          w.manage();
          return;
        } else if (e.code === "WALLET_UNAVAILABLE") {
          w.manage();
        }
      }
      if (!(e instanceof DOMException && e.name === "AbortError"))
        setError({
          message: errorMessage(e),
          ...(e instanceof ClientError && e.detail.code === "OPERATION_PENDING"
            ? { pendingAt: run?.revision }
            : {}),
        });
    } finally {
      abort.current = null;
      active.current = false;
      setBusy(null);
      setProving(false);
      await query.invalidateQueries({ queryKey: ["private"] });
    }
  };
  function requireSession(expected = w.session) {
    if (!present.current || !expected || !w.isCurrent(expected)) throw new AccessReview(accessChanged);
    return expected;
  }
  async function resolve(job: Operation, expected = w.session) {
    const workspace = requireSession(expected).workspaceId;
    let op = job;
    const key = ["private", workspace, "run", op.runId];
    // Read the server's pending projection as soon as a command is accepted.
    // Waiting for the old detail poll could leave an expired action on screen.
    if (run?.runId === op.runId && op.status !== "succeeded" && op.status !== "failed")
      void query.invalidateQueries({ queryKey: key, exact: true });
    const started = Date.now();
    let resumeAt = started + 7000;
    while (!["succeeded", "failed"].includes(op.status)) {
      setBusy(op.status === "pending" ? "Checking confirmation…" : "Processing…");
      if (Date.now() - started > 110_000)
        throw new UserNotice(
          "This operation is still pending. Check your execution desk before retrying.",
        );
      await new Promise((r) => setTimeout(r, 1050));
      requireSession(expected);
      op = await w.api.operation(op.operationId);
      const session = requireSession(expected);
      if (Date.now() > resumeAt && !["succeeded", "failed"].includes(op.status)) {
        resumeAt = Date.now() + 8000;
        await resumeExisting(query, w.api, w.isCurrent, session, job.runId).catch(() => {});
      }
    }
    if (op.status !== "succeeded")
      throw new UserNotice(op.error?.message ?? "This action could not be completed.");
    const updated = await w.api.run(op.runId);
    await query.cancelQueries({ queryKey: key, exact: true });
    requireSession(expected);
    query.setQueryData<DeskRun>(key, (previous) =>
      previous && previous.revision > updated.revision ? previous : updated,
    );
    return updated;
  }
  function start(input: StartInput) {
    return guard("Funding agreement…", async (bind) => {
      const review = "Check the previous funding request on the execution desk before trying again.";
      const known = w.session;
      const previous = known ? pendingStart(sessionStorage, known, input.kind) : null;
      if (known && previous) {
        setBusy("Checking previous request…");
        const result = await recoverStart(
          previous,
          input.kind,
          known,
          sessionStorage,
          (expected) => present.current && w.isCurrent(expected),
          w.api.commands(known).findStart,
          w.api.run,
        );
        requireSession(known);
        if (result.status === "found") return router.push(runLink(result.run));
        if (result.status === "failed")
          throw new UserNotice("The previous request failed. Review the terms before starting again.");
        if (result.status !== "missing" || !canSubmitStart(sessionStorage, previous.key, previous))
          throw new UserNotice(review);
      }
      if (w.offline || w.network?.paused !== false)
        throw new UserNotice("Sponsorship is unavailable. Refresh to check service status.");
      const limit = fundingIssue(w.network, input.kind);
      if (limit) throw new UserNotice(limit);
      const session = await w.guest();
      bind(session);
      requireSession(session);
      if (w.network.network === "testnet") {
        setBusy("Checking sponsorship…");
        const live = await w.api.network<NetworkStatus>();
        requireSession(session);
        const issue = reviewIssue(w.network, live, input);
        if (issue) {
          void query.invalidateQueries({ queryKey: ["network"], exact: true });
          throw new UserNotice(issue);
        }
      }
      const funding = w.api.commands(session);
      const key = startKey(session, input.kind);
      if (!canSubmitStart(sessionStorage, key, previous)) throw new UserNotice(review);
      setBusy("Funding agreement…");
      if (session.principalId) {
        const owner = await w.owner();
        requireSession(session);
        if (owner.account?.address !== session.principalId) {
          w.manage();
          throw new UserNotice("Sign in again to authorize this agreement.");
        }
        const draft = await funding.draft<Draft>(input);
        requireSession(session);
        setBusy("Approve with your account…");
        const signed = await owner.signIntent(draft.intent);
        input = {
          ...input,
          approval: {
            ...signed,
            owner: draft.intent.owner,
            expires: draft.intent.expires,
            nonce: draft.nonce,
          },
        };
        setBusy("Funding agreement…");
      }
      requireSession(session);
      const intent = prepareStart(sessionStorage, key, previous);
      if (!intent) throw new UserNotice(review);
      let op: Operation;
      try {
        op = await funding.start(input, intent.requestKey);
      } catch (e) {
        if (present.current && w.isCurrent(session) && definiteRejection(e, !!previous))
          clearStart(sessionStorage, intent);
        else if (
          e instanceof ClientError &&
          (e.detail.code === "SERVICE_UNAVAILABLE" || e.detail.code === "IDEMPOTENCY_CONFLICT")
        )
          throw new UserNotice(
            "We couldn’t confirm funding. Open the execution desk to recover this request.",
          );
        throw e;
      } finally {
        if (w.network.network === "testnet")
          void query.invalidateQueries({ queryKey: ["network"], exact: true });
      }
      requireSession(session);
      if (op.status === "failed") clearStart(sessionStorage, intent);
      const activeRun = await resolve(op, session);
      requireSession(session);
      if (sessionStorage.getItem(key) === intent.requestKey) router.push(runLink(activeRun));
    });
  }
  function command(kind: "deviation" | "finish" | "repair" | "check-scope" | "revoke" | "close") {
    const prompts = {
      deviation: "Changing course…",
      finish: "Checking evidence…",
      repair: "Completing transfer…",
      "check-scope": "Checking limits…",
      revoke: "Revoking access…",
      close: "Returning funds…",
    };
    return guard(prompts[kind], async () => {
      if (!run?.state) return;
      if (kind === "revoke" && run.state.owner !== run.state.agreement.sponsor) {
        const owner = await w.owner();
        if (owner.account?.address !== run.state.owner) {
          w.manage();
          throw new UserNotice("Sign in with this agreement’s owner to revoke access.");
        }
        const signed = await owner.signRevocation({
          owner: run.state.owner,
          core: run.state.agreement.core,
          id: run.state.agreement.id,
        });
        requireSession();
        await resolve(await w.api.revoke(run.runId, signed));
      } else {
        await resolve(await w.api.command(run.runId, kind));
      }
    });
  }
  function claim() {
    return guard("Preparing proof…", async () => {
      const state = run?.state;
      if (!run || !state?.request || state.stage !== "provable")
        throw new UserNotice("Wait for the complete record.");
      const controller = new AbortController();
      abort.current = controller;
      setProving(true);
      const { proveInWorker } = await import("@steed/prover-worker");
      const measurement: { proof?: ProofTiming } = {};
      const result = await proveInWorker(state.request, {
        protectedPreview: protectedPreview(),
        onTiming: (sample) => {
          measurement.proof = sample;
        },
        manifestSha256: process.env.NEXT_PUBLIC_PROOFS_HASH!,
        splitLargeAssets: process.env.NEXT_PUBLIC_SPLIT_PROOFS === "1",
        signal: controller.signal,
        onProgress: (p) =>
          setBusy(
            p.phase === "loading"
              ? "Loading proof files…"
              : p.phase === "proving"
                ? "Proving in browser…"
                : "Checking proof…",
          ),
      });
      controller.signal.throwIfAborted();
      requireSession();
      setProving(false);
      setBusy("Settling fee…");
      const proof = { ...result.proof, protocol: "groth16" as const, curve: "bn128" as const };
      const sentAt = performance.now();
      const settled = await resolve(
        await w.api.claim(run.runId, {
          revision: state.revision,
          proof,
          publicSignals: result.publicSignals,
        }),
      );
      if (measurement.proof && settled.state) {
        const timing: ClaimTiming = { ...measurement.proof, confirmationMs: performance.now() - sentAt };
        query.setQueryData(
          ["private", w.session?.workspaceId, "timing", state.agreement.id, settled.state.revision],
          timing,
        );
      }
    });
  }
  return {
    busy,
    error: actionNotice(error, run?.revision),
    proving,
    cancel: () => abort.current?.abort(),
    start,
    command,
    claim,
  };
}
export type Actions = ReturnType<typeof useActions>;
