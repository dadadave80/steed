import { expect, test } from "bun:test";
import { ClientError, createServiceClient, type PublicSession } from "@steed/api/client";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import {
  accessEvents,
  acknowledgeStart,
  actionNotice,
  startKey,
  visibleSession,
  watchPrivateCases,
} from "./access";

const guest: PublicSession = {
  workspaceId: "first-space",
  csrfToken: "first-csrf",
  principalId: null,
  expiresAt: 100,
};
const owner: PublicSession = {
  ...guest,
  principalId: "second-person",
  workspaceId: "second-space",
  csrfToken: "second-csrf",
};

test("a private view is masked while returning from a public page and at the instant of expiry", () => {
  for (const s of [owner, guest]) {
    expect(visibleSession(s, false, null, 99)).toBeUndefined();
    expect(visibleSession(s, true, null, 99)).toEqual(s);
    expect(visibleSession(s, true, null, 100)).toBeNull();
    expect(visibleSession(s, true, "Sign in", 99)).toBeNull();
  }
  expect(visibleSession(null, true, null, 42)).toBeNull();
});

function privateTabs() {
  let at = 99;
  const page = new EventTarget();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const list = ["private", owner.workspaceId, "runs"];
  const key = ["private", owner.workspaceId, "run", "finished"];
  const ended = { runId: "finished", terminal: true, privateUntil: 100, state: { note: "private" } };
  const open = { runId: "other", terminal: false };
  const other = ["private", guest.workspaceId, "run", "finished"];
  const receipt = ["public", "receipt", "finished"];
  client.setQueryData(key, ended);
  client.setQueryData(list, [ended, open]);
  client.setQueryData(other, { ...ended, privateUntil: 110 });
  client.setQueryData(receipt, { paid: 75 });
  const stop = watchPrivateCases(client, () => at, page);
  const assertCleared = () => {
    expect(client.getQueryData(key)).toBeNull();
    expect(client.getQueryData(list)).toEqual([open]);
    expect(client.getQueryData(other)).toEqual({ ...ended, privateUntil: 110 });
    expect(client.getQueryData(receipt)).toEqual({ paid: 75 });
  };
  return {
    client,
    key,
    list,
    ended,
    open,
    assertCleared,
    stop,
    wake: () => {
      at = 100;
      page.dispatchEvent(new Event("visibilitychange"));
    },
  };
}

test("private evidence expires on wake without a network read, even if a late response arrives", () => {
  const { client, key, list, ended, open, assertCleared, wake, stop } = privateTabs();
  try {
    expect(client.getQueryData(key)).toEqual(ended);
    wake();
    assertCleared();
    client.setQueryData(list, [ended, open]);
    client.setQueryData(key, ended);
    assertCleared();
  } finally {
    stop();
  }
});

test("an open detail view loses its evidence at the cutoff with no focus change or poll", async () => {
  const client = new QueryClient();
  const queryKey = ["private", owner.workspaceId, "run", "last-second"];
  client.setQueryData(queryKey, { runId: "last-second", state: { note: "private" }, privateUntil: 100 });
  const expired = Promise.withResolvers<void>();
  const observer = new QueryObserver(client, { queryKey, enabled: false });
  const unsubscribe = observer.subscribe(({ data }) => {
    if (data === null) expired.resolve();
  });
  let at = 99.99;
  const stop = watchPrivateCases(client, () => at, new EventTarget());
  try {
    expect(observer.getCurrentResult().data).toHaveProperty("state");
    at = 100;
    await expired.promise;
    expect(observer.getCurrentResult().data).toBeNull();
    expect(client.isFetching()).toBe(0);
  } finally {
    stop();
    unsubscribe();
  }
}, 1500);

test("private reads distinguish a network failure from a confirmed missing case", async () => {
  const { client, key, ended, assertCleared, stop } = privateTabs();
  const read = async (failure: ClientError) => {
    await expect(
      client.fetchQuery({
        queryKey: key,
        queryFn: async () => {
          throw failure;
        },
      }),
    ).rejects.toBe(failure);
  };
  try {
    await read(
      new ClientError(503, { code: "SERVICE_UNAVAILABLE", message: "Unavailable", retryable: true }),
    );
    expect(client.getQueryData(key)).toEqual(ended);
    await read(new ClientError(404, { code: "NOT_FOUND", message: "Unavailable", retryable: false }));
    assertCleared();
  } finally {
    stop();
  }
});

test("a pending action warning ends when the case advances, but a hard error stays actionable", () => {
  const error = { message: "Awaiting handoff", pendingAt: 1 };
  expect(actionNotice(error, 1)).toBe(error.message);
  expect(actionNotice(error, 2)).toBeNull();
  expect(actionNotice(error, 3)).toBeNull();
  expect(actionNotice({ message: "Service interrupted" }, 2)).toBe("Service interrupted");
  expect(actionNotice(null, 2)).toBeNull();
});

test("tabs send only a constant invalidation and never accept credentials from a peer", () => {
  const sent: unknown[] = [];
  let closed = false;
  let changes = 0;
  const channel = {
    postMessage: (v: unknown) => sent.push(v),
    close: () => {
      closed = true;
    },
    onmessage: null,
  } as unknown as BroadcastChannel;
  const peer = accessEvents(
    () => changes++,
    {} as Window,
    () => channel,
  );
  peer.send();
  expect(sent).toEqual(["changed"]);
  for (const data of [guest, owner, "owner", "restore", "changed"]) {
    channel.onmessage?.({ data } as MessageEvent);
  }
  expect(changes).toBe(1);
  peer.close();
  expect(closed).toBe(true);
});

test("fallback storage signal is removed at once and denied storage does not interrupt sign-out", () => {
  const sent: string[][] = [];
  const h = Object.assign(new EventTarget(), {
    localStorage: {
      setItem: (...args: string[]) => sent.push(args),
      removeItem: (...args: string[]) => sent.push(args),
    },
  });
  let changes = 0;
  const peer = accessEvents(
    () => changes++,
    h as unknown as Window,
    () => {
      throw Error("blocked");
    },
  );
  peer.send();
  const key = "steed.session.changed";
  expect(sent).toEqual([[key, "changed"], [key]]);
  for (const [name, value] of [
    ["other", "changed"],
    [key, null],
    [key, "changed"],
  ])
    h.dispatchEvent(Object.assign(new Event("storage"), { key: name, newValue: value }));
  expect(changes).toBe(1);
  Object.defineProperty(h, "localStorage", {
    get() {
      throw Error("denied");
    },
  });
  expect(() => peer.send()).not.toThrow();
  peer.close();
  h.dispatchEvent(Object.assign(new Event("storage"), { key, newValue: "changed" }));
  expect(changes).toBe(1);
});

for (const status of [401, 403])
  test(`a stale logout binds only the original token and keeps its replacement on ${status}`, async () => {
    const sent: string[] = [];
    const client = createServiceClient({
      fetch: async (path, init) => {
        sent.push(`${init?.method} ${path} ${new Headers(init?.headers).get("x-csrf-token") ?? "-"}`);
        if (path.endsWith("/session")) return Response.json(owner);
        if (path.endsWith("/logout"))
          return Response.json(
            {
              error: {
                code: status === 401 ? "NO_SESSION" : "NOT_AUTHORIZED",
                message: "Check session",
              },
            },
            { status },
          );
        return Response.json({ operation: null });
      },
    });
    await client.restore();
    await expect(client.logout(guest)).rejects.toMatchObject({ status });
    await client.findStart("existing-op");
    expect(sent).toEqual([
      "GET /api/v1/session -",
      "POST /api/v1/guest-sessions/logout first-csrf",
      "POST /api/v1/runs/lookup second-csrf",
    ]);
  });

test("an interrupted write never migrates to a freshly restored workspace", async () => {
  const sent: (string | null)[] = [];
  const api = createServiceClient({
    fetch: async (path, init) => {
      if (path.endsWith("/session")) return Response.json(owner);
      sent.push(new Headers(init?.headers).get("x-csrf-token"));
      return Response.json({ operation: null });
    },
  });
  const draft = api.commands(guest);
  await api.restore();
  await draft.findStart("guest-op");
  await draft.resume("first-run");
  await api.findStart("owner-op");
  expect(sent).toEqual(["first-csrf", "first-csrf", "second-csrf"]);
});
test("resuming from the desk acknowledges only the already opened agreement", async () => {
  const key = startKey(guest, "payments");
  expect(key).not.toBe(startKey(guest, "mission"));
  expect(key).not.toBe(startKey(owner, "payments"));
  let item: string | null = "original";
  const storage = {
    getItem: (k: string) => (k === key ? item : null),
    removeItem: (k: string) => {
      expect(k).toBe(key);
      item = null;
    },
  };
  const lookup = async (wanted: string) => {
    expect(wanted).toBe("original");
    return { operation: { runId: "current", status: "succeeded" as const } };
  };
  await acknowledgeStart(key, "old", storage, lookup);
  expect(item).toBe("original");
  await acknowledgeStart(key, "current", storage, async () => ({
    operation: { runId: "current", status: "pending" },
  }));
  expect(item).toBe("original");
  await acknowledgeStart(key, "current", storage, async (id) => {
    item = "newer";
    return lookup(id);
  });
  expect(item).toBe("newer");
  item = "original";
  await acknowledgeStart(key, "current", storage, lookup);
  expect(item).toBeNull();
  await acknowledgeStart(key, "current", storage, async () => {
    throw Error("no lookup needed");
  });
});
