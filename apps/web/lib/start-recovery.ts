import { ClientError, type Operation, type PublicSession, type Run } from "@steed/api/client";
import { startKey } from "./access";

type StorageView = Pick<Storage, "getItem" | "setItem" | "removeItem">;
type Start = { key: string; requestKey: string };

// Only the tab's opaque command key survives a reload. The server checks the
// session, workspace and visibility window on both reads.
export function pendingStart(
  storage: Pick<StorageView, "getItem">,
  session: PublicSession,
  kind: Run["kind"],
): Start | null {
  const key = startKey(session, kind);
  const requestKey = storage.getItem(key);
  return requestKey === null ? null : { key, requestKey };
}

export function clearStart(storage: StorageView, { key, requestKey }: Start) {
  if (storage.getItem(key) !== requestKey) return false;
  storage.removeItem(key);
  storage.removeItem(`${key}.review`);
  return true;
}

export async function recoverStart<State>(
  previous: Start,
  kind: Run["kind"],
  session: PublicSession,
  storage: StorageView,
  current: (session: PublicSession) => boolean,
  findStart: (requestKey: string) => Promise<{ operation: Operation | null }>,
  read: (runId: string) => Promise<Run<State>>,
) {
  const { key, requestKey } = previous;
  const valid = () =>
    current(session) && key === startKey(session, kind) && storage.getItem(key) === requestKey;
  if (!valid()) return { status: "changed" } as const;
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{7,127}$/.test(requestKey)) throw Error("Invalid start key");
  const { operation } = await findStart(requestKey);
  if (!valid()) return { status: "changed" } as const;
  // A missing record can mean an earlier POST is still in flight. Never
  // manufacture a fresh key or create a guest to investigate an uncertain start.
  if (operation === null) return { status: "missing" } as const;
  if (!operation || !operation.operationId || !operation.runId || !Number.isInteger(operation.revision))
    throw Error("Incomplete start lookup");
  if (operation.status === "failed") {
    clearStart(storage, previous);
    return { status: "failed" } as const;
  }
  if (!["queued", "running", "pending", "succeeded"].includes(operation.status))
    throw Error("Unknown start status");
  const run = await read(operation.runId);
  if (!valid()) return { status: "changed" } as const;
  if (
    run.runId !== operation.runId ||
    run.kind !== kind ||
    typeof run.terminal !== "boolean" ||
    run.state === undefined ||
    (!run.state && (run.terminal || operation.status === "succeeded"))
  )
    throw Error("Start and case do not match");
  // The detail page acknowledges a committed start only once it is visible.
  return { status: "found", run } as const;
}

// Only an explicit choice on the desk after a null lookup permits another
// submission. This marker cannot authorize spending. The terms page must
// repeat the lookup, check admission, and obtain any required approval.
export function reviewStart(storage: StorageView, { key, requestKey }: Start) {
  if (storage.getItem(key) !== requestKey) return false;
  storage.setItem(`${key}.review`, requestKey);
  return true;
}

export function canSubmitStart(storage: StorageView, key: string, previous: Start | null) {
  return previous
    ? previous.key === key &&
        storage.getItem(key) === previous.requestKey &&
        storage.getItem(`${key}.review`) === previous.requestKey
    : storage.getItem(key) === null;
}

export function prepareStart(storage: StorageView, key: string, previous: Start | null): Start | null {
  if (!canSubmitStart(storage, key, previous)) return null;
  const requestKey = previous?.requestKey ?? crypto.randomUUID();
  storage.removeItem(`${key}.review`);
  storage.setItem(key, requestKey);
  return { key, requestKey };
}

export function definiteRejection(error: unknown, retry: boolean) {
  if (!(error instanceof ClientError)) return false;
  // A retained but expired operation can no longer be read or replaced.
  if (error.status === 404 && error.detail.code === "NOT_FOUND") return retry;
  // Rejection of a retry says nothing about the original attempt.
  return (
    !retry &&
    ["BAD_REQUEST", "WRONG_NETWORK", "EXPIRED", "LIMIT_EXCEEDED", "SPONSOR_PAUSED"].includes(
      error.detail.code,
    )
  );
}
