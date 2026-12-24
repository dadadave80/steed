import { expect, test } from "bun:test";
import { createServiceClient, type PublicSession } from "@steed/api/client";
import { onlineManager, QueryClient, QueryObserver } from "@tanstack/react-query";
import { resumeExisting, sessionChanged } from "./workspace";

const original: PublicSession = {
  workspaceId: "workspace",
  principalId: null,
  csrfToken: "initial-session",
  expiresAt: 1000,
};
const open = { network: "testnet", paused: false };
const limited = { network: "testnet", paused: true, admissionPausedOnly: true };
const key = ["network"];

function fixture() {
  const query = new QueryClient();
  const sent: string[] = [];
  const actor = { current: original as PublicSession | null, now: 100 };
  const api = createServiceClient({
    fetch: async (url, init) => {
      const token = new Headers(init?.headers).get("x-csrf-token");
      sent.push(`${init?.method} ${url} ${token}`);
      return Response.json({ operation: null });
    },
  });
  const current = (expected: PublicSession) =>
    !sessionChanged(expected, actor.current) && expected.expiresAt > actor.now;
  // Keep the original callback alive as both a scheduled timer and a pending command would.
  const retry = () => resumeExisting(query, api, current, original, "existing-run");
  return { query, sent, retry, actor };
}

test("T20 / T21 · a pending retry reads the latest pause state and sends only the original case resume", async () => {
  const { query, sent, retry, actor } = fixture();
  await retry();
  for (const status of [
    { network: "testnet", paused: true },
    { ...limited, admissionPausedOnly: "true" },
    { network: "testnet", admissionPausedOnly: true },
    { ...limited, network: "local" },
  ]) {
    query.setQueryData(key, status);
    await retry();
  }
  expect(sent).toEqual([]);
  query.setQueryData(key, open);
  await retry();
  query.setQueryData(key, limited);
  await retry();
  query.setQueryData(key, { ...open, paused: true });
  await retry();
  query.setQueryData(key, limited);
  for (const session of [
    null,
    { ...original, workspaceId: "replacement" },
    { ...original, csrfToken: "new" },
  ]) {
    actor.current = session;
    await retry();
  }
  actor.current = original;
  actor.now = original.expiresAt;
  await retry();
  expect(sent).toEqual(Array(2).fill("POST /api/v1/runs/existing-run/resume initial-session"));
  query.clear();
});

test("T20 · an old or offline status cannot grant automatic recovery", async () => {
  const { query, sent, retry } = fixture();
  const online = onlineManager.isOnline();
  try {
    query.setQueryData(key, limited, { updatedAt: Date.now() - 60_001 });
    await retry();
    query.setQueryData(key, limited);
    await query.invalidateQueries({ queryKey: key, refetchType: "none" });
    await retry();
    query.setQueryData(key, limited);
    await expect(
      query.fetchQuery({
        queryKey: key,
        retry: false,
        queryFn: async () => {
          throw Error("unavailable");
        },
      }),
    ).rejects.toThrow("unavailable");
    await retry();
    query.setQueryData(key, limited);
    onlineManager.setOnline(false);
    await retry();
    expect(sent).toEqual([]);
  } finally {
    onlineManager.setOnline(online);
    query.clear();
  }
});

test("T20 · expired status triggers an active refresh before another wake", async () => {
  const { query, sent, retry } = fixture();
  const refresh = Promise.withResolvers<typeof limited>();
  query.setQueryData(key, open, { updatedAt: Date.now() - 60_001 });
  const network = new QueryObserver(query, {
    queryKey: key,
    queryFn: () => refresh.promise,
    refetchOnMount: false,
  });
  const stop = network.subscribe(() => {});
  try {
    await retry();
    expect(query.isFetching()).toBe(1);
    await retry();
    expect(sent).toEqual([]);
    refresh.resolve(limited);
    await network.refetch({ cancelRefetch: false });
    await retry();
    expect(sent).toEqual(["POST /api/v1/runs/existing-run/resume initial-session"]);
  } finally {
    stop();
    query.clear();
  }
});
