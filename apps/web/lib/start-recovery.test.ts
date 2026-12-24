import { expect, test } from "bun:test";
import {
  ClientError,
  createServiceClient,
  type Operation,
  type PublicSession,
  type Run,
  type ServiceFailure,
} from "@steed/api/client";
import { QueryClient } from "@tanstack/react-query";
import { resumeExisting, sessionChanged } from "../components/workspace";
import { acknowledgeStart, startKey } from "./access";
import {
  canSubmitStart,
  clearStart,
  definiteRejection,
  pendingStart,
  prepareStart,
  recoverStart,
  reviewStart,
} from "./start-recovery";

const guest: PublicSession = {
  workspaceId: "guest-workspace",
  principalId: null,
  csrfToken: "guest-session",
  expiresAt: 1234,
};
const owner = {
  ...guest,
  workspaceId: "owner-workspace",
  principalId: "owner",
  csrfToken: "owner-session",
};
const commandKey = "first-request";
const job: Operation = {
  operationId: "original-job",
  runId: "original-run",
  status: "pending",
  revision: 0,
};

function fixture(session = guest, kind: Run["kind"] = "mission") {
  const key = startKey(session, kind);
  const saved = new Map([[key, commandKey]]);
  const storage = {
    getItem: (name: string) => saved.get(name) ?? null,
    setItem: (name: string, value: string) => saved.set(name, value),
    removeItem: (name: string) => saved.delete(name),
  };
  const previous = pendingStart(storage, session, kind)!;
  const calls: string[] = [];
  const server = {
    lookup: { operation: job } as unknown,
    read: { runId: job.runId, kind, terminal: false, state: null } as unknown,
    existing: session as PublicSession | null,
    now: 123,
    onCall: (_path: string) => {},
  };
  const current = (expected: PublicSession) =>
    !sessionChanged(expected, server.existing) && expected.expiresAt > server.now;
  const api = createServiceClient({
    fetch: async (url, init) => {
      const path = url.slice("/api/v1".length);
      calls.push(`${init?.method} ${path}`);
      expect(init?.credentials).toBe("same-origin");
      const headers = new Headers(init?.headers);
      if (init?.method === "POST") expect(headers.get("x-csrf-token")).toBe(session.csrfToken);
      server.onCall(path);
      if (path === "/runs/lookup") {
        expect(headers.get("idempotency-key")).toBe(commandKey);
        return Response.json(server.lookup);
      }
      if (path === "/runs/original-run") return Response.json(server.read);
      if (path === "/runs/original-run/resume") return Response.json(server.lookup);
      throw Error(`Unexpected request ${path}`);
    },
  });
  const find = api.commands(session).findStart;
  const check = () => recoverStart(previous, kind, session, storage, current, find, api.run);
  return { key, storage, server, api, current, previous, check, calls, find };
}

test("a lost start is looked up during an admission pause and only the original job can wake", async () => {
  for (const session of [guest, owner]) {
    for (const kind of ["mission", "payments"] as const) {
      const { storage, check, calls, current, api, key, find, server } = fixture(session, kind);
      const query = new QueryClient();
      query.setQueryData(["network"], { network: "testnet", paused: true, admissionPausedOnly: true });
      for (const status of ["queued", "running", "pending"]) {
        server.lookup = { operation: { ...job, status } };
        const result = await check();
        if (result.status !== "found") throw Error("Original case unavailable");
        expect(result.run.kind).toBe(kind);
        expect(result.run.runId).toBe(job.runId);
        expect(storage.getItem(key)).toBe(commandKey);
      }
      expect(calls).toEqual(Array(3).fill(["POST /runs/lookup", "GET /runs/original-run"]).flat());
      await resumeExisting(query, api, current, session, job.runId);
      expect(calls.at(-1)).toBe("POST /runs/original-run/resume");
      await acknowledgeStart(key, job.runId, storage, find);
      expect(storage.getItem(key)).toBe(commandKey);
      server.lookup = { operation: { ...job, status: "succeeded" } };
      server.read = { runId: job.runId, kind, state: {}, terminal: true };
      expect((await check()).status).toBe("found");
      expect(storage.getItem(key)).toBe(commandKey);
      await acknowledgeStart(key, job.runId, storage, find);
      expect(storage.getItem(key)).toBeNull();
      query.clear();
    }
  }
});

test("an absent start requires an explicit review and a retry consumes it once using the original key", async () => {
  const { storage, key, previous, check, calls, server } = fixture(owner);
  server.lookup = { operation: null };
  expect(await check()).toEqual({ status: "missing" });
  expect(calls).toEqual(["POST /runs/lookup"]);
  expect(canSubmitStart(storage, key, previous)).toBeFalse();
  expect(prepareStart(storage, key, null)).toBeNull();
  expect(prepareStart(storage, key, previous)).toBeNull();
  expect(storage.getItem(key)).toBe(commandKey);
  expect(reviewStart(storage, previous)).toBeTrue();
  expect(canSubmitStart(storage, key, previous)).toBeTrue();
  expect(prepareStart(storage, key, previous)).toEqual(previous);
  expect(prepareStart(storage, key, previous)).toBeNull();
  expect(storage.getItem(key)).toBe(commandKey);
  expect(calls).toEqual(["POST /runs/lookup"]);
});

test("a definite failure retires only its own intent and never submits a replacement", async () => {
  const { storage, key, check, server, calls, previous } = fixture();
  server.lookup = { operation: { ...job, status: "failed" } };
  expect(await check()).toEqual({ status: "failed" });
  expect(calls).toEqual(["POST /runs/lookup"]);
  expect(storage.getItem(key)).toBeNull();
  const newer = prepareStart(storage, key, null)!;
  expect(newer.requestKey).not.toBe(commandKey);
  expect(clearStart(storage, previous)).toBeFalse();
  expect(reviewStart(storage, previous)).toBeFalse();
  expect(prepareStart(storage, key, previous)).toBeNull();
  expect(storage.getItem(key)).toBe(newer.requestKey);
});

test("a late lookup or detail cannot cross sessions or erase a more recent attempt", async () => {
  for (const path of ["/runs/lookup", "/runs/original-run"]) {
    for (const existing of [null, owner, { ...guest, csrfToken: "replacement" }]) {
      const { server, check, key, storage } = fixture();
      server.onCall = (url) => {
        if (path === url) server.existing = existing;
      };
      expect(await check()).toEqual({ status: "changed" });
      expect(storage.getItem(key)).toBe(commandKey);
    }
    const { storage, server, check, key } = fixture();
    if (path === "/runs/lookup") server.lookup = { operation: { ...job, status: "failed" } };
    server.onCall = (url) => {
      if (path === url) storage.setItem(key, "later-request");
    };
    expect(await check()).toEqual({ status: "changed" });
    expect(storage.getItem(key)).toBe("later-request");
  }
  const { server, calls, check, storage } = fixture();
  server.now = guest.expiresAt;
  expect(await check()).toEqual({ status: "changed" });
  expect(calls).toEqual([]);
  expect(pendingStart(storage, owner, "mission")).toBeNull();
  expect(pendingStart(storage, guest, "payments")).toBeNull();
});

test("errors, malformed responses and mismatched cases never turn into retry permission", async () => {
  for (const configure of [
    { lookup: {} },
    { lookup: { operation: { status: "failed" } } },
    { lookup: { operation: { ...job, status: "unknown" } } },
    { lookup: { operation: { ...job, status: "succeeded" } } },
    { read: { runId: job.runId, kind: "payments" } },
    { read: { runId: "wrong-run", kind: "mission" } },
    { read: { runId: job.runId, kind: "mission", terminal: true, state: null } },
    {
      onCall: () => {
        throw Error("network down");
      },
    },
  ]) {
    const { storage, key, server, check, previous, calls } = fixture();
    Object.assign(server, configure);
    await expect(check()).rejects.toThrow();
    expect(storage.getItem(key)).toBe(commandKey);
    expect(prepareStart(storage, key, previous)).toBeNull();
    expect(calls).not.toContain("POST /runs");
  }
});

test("only a definitive first rejection or an expired operation releases a request key", () => {
  const error = (status: number, code: ServiceFailure["code"]) =>
    new ClientError(status, { code, message: "test", retryable: true });
  for (const failure of [
    error(0, "SERVICE_UNAVAILABLE"),
    error(401, "NO_SESSION"),
    error(403, "NOT_AUTHORIZED"),
    error(404, "NOT_FOUND"),
    error(409, "IDEMPOTENCY_CONFLICT"),
    error(503, "PENDING_CHAIN"),
    error(503, "SERVICE_UNAVAILABLE"),
  ])
    expect(definiteRejection(failure, false)).toBeFalse();
  for (const failure of [error(429, "LIMIT_EXCEEDED"), error(503, "SPONSOR_PAUSED")]) {
    expect(definiteRejection(failure, false)).toBeTrue();
    expect(definiteRejection(failure, true)).toBeFalse();
  }
  expect(definiteRejection(error(404, "NOT_FOUND"), true)).toBeTrue();
});
