import type { AccountOptions } from "@steed/accounts";
import { ClientError, type Operation, type PublicSession, type Run } from "@steed/api/client";
import type { NetworkStatus } from "@steed/engine/desk";
import { hashParts } from "@steed/schema";
import type { QueryClient } from "@tanstack/react-query";

type PasskeyRecovery = NonNullable<AccountOptions["recovery"]>;
type PasskeyScope = Parameters<PasskeyRecovery["read"]>[0];
const operation = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

/** A workspace-specific tab hint. No address, session token or signed request is written.
 * The live controller and server independently recheck scope before any status lookup. */
export function passkeyRecovery(
  release: Pick<NetworkStatus, "network" | "epoch" | "core"> | undefined,
  tab: () => Pick<Storage, "getItem" | "setItem" | "removeItem"> = () => sessionStorage,
): PasskeyRecovery | undefined {
  if (release?.network !== "testnet" || !release.epoch || !release.core) return;
  const { epoch, core } = release;
  function key({ workspaceId, principalId }: PasskeyScope) {
    if (!workspaceId || (principalId !== null && !/^C[A-Z2-7]{55}$/.test(principalId))) return;
    const bytes = new TextEncoder().encode(JSON.stringify([epoch, core, workspaceId, principalId]));
    return `steed.passkey.${hashParts("steed/testnet/passkey/1", bytes)}`;
  }
  return {
    read(scope) {
      try {
        const name = key(scope);
        const value = name && tab().getItem(name);
        return value && operation.test(value) ? value : null;
      } catch {
        return null;
      }
    },
    save(scope, id) {
      try {
        const name = key(scope);
        if (name && operation.test(id)) tab().setItem(name, id);
      } catch {
        // A blocked or full tab store must not interfere with in-memory recovery.
      }
    },
    clear(scope, id) {
      try {
        const name = key(scope);
        if (name && tab().getItem(name) === id) tab().removeItem(name);
      } catch {
        // Confirmation still stands if the browser has since disabled storage.
      }
    },
  };
}

// This message is a hint to discard a snapshot and ask the server again. It
// cannot grant access and never carries the identity, CSRF value or a case ID.
const signalName = "steed.session.changed";
export function accessEvents(
  onChange: () => void,
  host: Pick<Window, "addEventListener" | "removeEventListener" | "localStorage">,
  connect: () => BroadcastChannel = () => new BroadcastChannel(signalName),
) {
  try {
    const channel = connect();
    channel.onmessage = (event) => {
      if (event.data === "changed") onChange();
    };
    return {
      send: () => channel.postMessage("changed"),
      close: () => channel.close(),
    };
  } catch {
    const changed = (event: StorageEvent) => {
      if (event.key === signalName && event.newValue === "changed") onChange();
    };
    host.addEventListener("storage", changed);
    return {
      send() {
        try {
          host.localStorage.setItem(signalName, "changed");
          host.localStorage.removeItem(signalName);
        } catch {
          // Storage may be blocked. Navigation and foreground checks still run.
        }
      },
      close: () => host.removeEventListener("storage", changed),
    };
  }
}

export function visibleSession(
  session: PublicSession | null | undefined,
  checked: boolean,
  notice: string | null,
  at: number,
) {
  if (notice || (session && session.expiresAt <= at)) return null;
  return checked ? session : undefined;
}

/** Completed cases stop polling. A fresh login can outlive the private evidence
 * it opened. Remove the list and detail copies together, including offline. */
export function watchPrivateCases(
  client: QueryClient,
  clock: () => number,
  page: Pick<Document, "addEventListener" | "removeEventListener">,
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pruning = false;
  const hide = (workspace: string, id: string) => {
    client.setQueryData<Run | null>(["private", workspace, "run", id], (data) =>
      data ? null : undefined,
    );
    client.setQueryData<Run[]>(["private", workspace, "runs"], (runs) =>
      runs?.some((r) => r.runId === id) ? runs.filter((r) => r.runId !== id) : undefined,
    );
  };
  const check = () => {
    if (pruning) return;
    clearTimeout(timer);
    const now = clock();
    let next = Infinity;
    pruning = true;
    try {
      for (const [key, data] of client.getQueriesData<Run | Run[]>({ queryKey: ["private"] })) {
        const [, workspace, kind] = key;
        if (typeof workspace !== "string" || (kind !== "run" && kind !== "runs") || !data) continue;
        for (const run of Array.isArray(data) ? data : [data]) {
          if (run.privateUntil === undefined) continue;
          if (run.privateUntil <= now) hide(workspace, run.runId);
          else next = Math.min(next, run.privateUntil);
        }
      }
    } finally {
      pruning = false;
    }
    if (next < Infinity) timer = setTimeout(check, Math.ceil((next - now) * 1000));
  };
  const stop = client.getQueryCache().subscribe((event) => {
    if (event.type !== "updated" || pruning) return;
    const [scope, workspace, kind, id] = event.query.queryKey;
    if (scope !== "private" || (kind !== "run" && kind !== "runs")) return;
    const { action } = event;
    if (action.type === "success") check();
    if (
      action.type === "error" &&
      action.error instanceof ClientError &&
      action.error.detail.code === "NOT_FOUND" &&
      kind === "run" &&
      typeof workspace === "string" &&
      typeof id === "string"
    )
      hide(workspace, id);
  });
  page.addEventListener("visibilitychange", check);
  check();
  return () => {
    clearTimeout(timer);
    stop();
    page.removeEventListener("visibilitychange", check);
  };
}

export function actionNotice(error: { message: string; pendingAt?: number } | null, revision?: number) {
  if (!error || (error.pendingAt !== undefined && revision !== error.pendingAt)) return null;
  return error.message;
}

export function startKey(session: PublicSession, kind: Run["kind"]) {
  return `steed.fund.${session.workspaceId}.${kind}`;
}

// The caller may have left before funding replied and then resumed from the desk.
// Clear only the exact operation now visible. An older page must never erase a new intent.
export async function acknowledgeStart(
  key: string,
  runId: string,
  storage: Pick<Storage, "getItem" | "removeItem">,
  find: (intent: string) => Promise<{ operation: Pick<Operation, "runId" | "status"> | null }>,
) {
  const original = storage.getItem(key);
  if (!original) return;
  const { operation } = await find(original);
  if (
    operation?.runId === runId &&
    operation.status === "succeeded" &&
    storage.getItem(key) === original
  )
    storage.removeItem(key);
}
