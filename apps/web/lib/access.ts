import type { Operation, PublicSession, Run } from "@steed/api/client";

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
