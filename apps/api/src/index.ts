import {
  type Actor,
  type Execute,
  type ExecutionInput,
  equalToken,
  type FundingRoute,
  isPublicId,
  isRequestKey,
  type PublicSession,
  type Run,
  ServiceError,
  type Session,
  type StartInput,
  type Store,
} from "@steed/db";
import { createWorker } from "@steed/worker";
import { type Context, type Env, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { assertJson, claims, draft, empty, parseBody, revision, revoke, start } from "./body.ts";
import type { ClaimReplay } from "./client.ts";

export type ServiceEnv = {
  Variables: {
    actor: Actor;
    upgradeSession: (principalId: string) => Promise<PublicSession>;
    revokeSessions: (principalId: string) => Promise<void>;
  };
};

type MaybePromise<T> = T | Promise<T>;
export interface ApiOptions<
  State = unknown,
  Bundle = unknown,
  A extends Env = Env,
  P extends Env = Env,
> {
  store: Store;
  /** Trusted sponsor configuration, never a field of the browser request. */
  fundingRoute?: FundingRoute;
  /** Exact public browser origins. Only local development may use HTTP. */
  origins?: string[];
  /** A short-lived co-located worker, intended for the local demo. */
  execute?: Execute<State, Bundle>;
  /** Hosted outbox delivery. Throwing leaves the durable intent available for recovery. */
  onEnqueued?: (operationId: string) => Promise<void>;
  auth?: Hono<A>;
  /** Machine-paid routes provide their own service authentication and payment checks. */
  paid?: Hono<P>;
  mount?: (router: Hono<ServiceEnv>) => void;
  /** Routes for a reader with a shared link. They see no session and must check the link themselves. */
  shared?: Hono;
  /** Workspace ids with an unfinished passkey action. Without it, no old account is cleaned up when auth is on. */
  unfinishedAccounts?: () => Promise<string[]>;
  draft?: (actor: Actor, input: StartInput) => MaybePromise<unknown>;
  networkStatus?: (actor?: Actor) => MaybePromise<unknown>;
  /** Reflect a runtime pause in the health response even while the store is available. */
  writesPaused?: boolean;
  /** Evaluate a previously successful claim only. No command or worker job is created. */
  checkRepeat?: (state: State, publicId: string) => Promise<ClaimReplay>;
  deployment?: (version: string) => MaybePromise<unknown>;
  /** Strip worker-only fields from both private run views. */
  projectState?: (state: State) => MaybePromise<unknown>;
  /** Validate/serialize a stored public bundle without reading any private session. */
  projectReceipt?: (bundle: Bundle, format: "summary" | "bundle") => MaybePromise<unknown>;
}

function safeError(c: Context, error: unknown) {
  const failure = error instanceof ServiceError ? error : new ServiceError("SERVICE_UNAVAILABLE");
  return c.json({ error: failure.asFailure() }, failure.status);
}

function json(c: Context, data: unknown) {
  return c.body(JSON.stringify(data), 200, { "Content-Type": "application/json; charset=utf-8" });
}

export function createApi<State = unknown, Bundle = unknown, A extends Env = Env, P extends Env = Env>(
  options: ApiOptions<State, Bundle, A, P>,
) {
  const { store, execute, auth, paid, onEnqueued } = options;
  if (execute && onEnqueued) throw new Error("Choose either local execution or hosted delivery");
  const origins = new Set(options.origins ?? ["http://localhost:4310", "http://127.0.0.1:4310"]);
  const secure = [...origins].every((origin) => origin.startsWith("https://"));
  if (!origins.size) throw new Error("Set a trusted application origin");
  for (const origin of origins) {
    const url = new URL(origin);
    if (
      url.origin !== origin ||
      (!secure &&
        (url.protocol !== "http:" || !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))
    ) {
      throw new Error("Use exact HTTPS origins or only HTTP loopback origins");
    }
  }
  const cookie = secure ? "__Host-steed" : store.network === "testnet" ? "steed_testnet" : "steed_local";
  const cookieOptions = { secure, path: "/", httpOnly: true, sameSite: "Strict" as const };
  // A browser may hold one more session per seat. Each seat signs in through the same routes.
  const jar = (c: Context) => {
    const seat = c.req.header("steed-seat");
    if (seat === undefined) return cookie;
    if (!/^[1-9]$/.test(seat)) throw new ServiceError("BAD_REQUEST");
    return cookie + "-" + seat;
  };
  const worker = execute ? createWorker({ store, execute }) : null;
  // An API retry can arrive before the first hosted delivery acquires a worker lease.
  // Coalesce only concurrent notifications. The outbox remains the source of truth.
  const notifying = new Map<string, number>();
  async function deliver(id: string) {
    if (worker) return worker.runOnce(id);
    if (!onEnqueued) return;
    const now = store.now();
    if ((notifying.get(id) ?? 0) > now) return;
    const until = now + store.leaseSeconds;
    notifying.set(id, until);
    try {
      await onEnqueued(id);
    } catch {
      // A failed notification still leaves a durable command for polling or explicit resume.
    } finally {
      if (notifying.get(id) === until) notifying.delete(id);
    }
  }
  const app = new Hono<ServiceEnv>().basePath("/api/v1");
  const writeCookie = (c: Context, session: Session) => {
    setCookie(c, jar(c), session.token, {
      ...cookieOptions,
      maxAge: Math.max(0, session.actor.expiresAt - store.now()),
    });
  };
  // The worker can be asleep while people make accounts, so the API cleans up as well.
  const unfinished = options.unfinishedAccounts ?? (auth ? undefined : async () => []);
  let nextCleanup = 0;
  async function cleanUp() {
    const now = store.now();
    if (now < nextCleanup) return;
    nextCleanup = now + 60;
    try {
      await store.purge(unfinished);
    } catch {
      // The account is already made. The next one tries again.
    }
  }
  const getSession = (c: Context) => store.getSession(getCookie(c, jar(c)));
  function requireCapacity(c: Context) {
    if (!store.saturated()) return;
    c.header("Retry-After", "1");
    throw new ServiceError("LIMIT_EXCEEDED");
  }
  function requireOrigin(c: Context) {
    const origin = c.req.header("origin");
    const site = c.req.header("sec-fetch-site");
    if (
      site === "cross-site" ||
      (origin && !origins.has(origin)) ||
      (c.req.method !== "GET" && c.req.method !== "HEAD" && !origin)
    ) {
      throw new ServiceError("NOT_AUTHORIZED");
    }
  }

  app.onError((error, c) => safeError(c, error));
  app.notFound((c) => safeError(c, new ServiceError("NOT_FOUND")));
  app.use("*", async (c, next) => {
    c.header("Cache-Control", "private, no-store");
    c.header("Referrer-Policy", "no-referrer");
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Cross-Origin-Resource-Policy", "same-origin");
    await next();
  });
  app.use(
    "*",
    bodyLimit({ maxSize: 65536, onError: (c) => safeError(c, new ServiceError("BAD_REQUEST")) }),
  );

  app.get("/health", async (c) => {
    const status = await store.health();
    return c.json(
      {
        ok: status.available,
        network: store.network,
        paused: options.writesPaused === true || status.paused,
      },
      status.available ? 200 : 503,
    );
  });
  app.get("/network", async (c) => {
    if (!options.networkStatus) throw new ServiceError("NOT_FOUND");
    if (store.network !== "testnet") return json(c, await options.networkStatus());
    // A passive status read never creates a guest or trusts a caller-supplied workspace.
    requireOrigin(c);
    const session = await getSession(c);
    return json(c, await options.networkStatus(session?.actor));
  });
  app.get("/public/deployments/:version", async (c) => {
    if (!options.deployment) throw new ServiceError("NOT_FOUND");
    return json(c, await options.deployment(c.req.param("version")));
  });
  app.get("/public/receipts/:publicId/latest", async (c) => {
    const id = c.req.param("publicId");
    if (!isPublicId(id)) throw new ServiceError("NOT_FOUND");
    const bundle = await store.getReceipt<Bundle>(id, "latest");
    return json(c, options.projectReceipt ? await options.projectReceipt(bundle, "bundle") : bundle);
  });
  for (const format of ["summary", "bundle"] as const) {
    const path = "/public/receipts/:publicId" + (format === "bundle" ? "/bundle" : "");
    app.get(path, async (c) => {
      const publicId = c.req.param("publicId");
      if (!publicId || !isPublicId(publicId)) throw new ServiceError("NOT_FOUND");
      const bundle = await store.getReceipt<Bundle>(publicId);
      return json(c, options.projectReceipt ? await options.projectReceipt(bundle, format) : bundle);
    });
  }
  if (paid) app.route("/paid", paid);
  if (options.shared) app.route("/public/shipments", options.shared);

  // Restore an existing workspace without starting a guest session on a passive page visit.
  app.get("/session", async (c) => {
    requireOrigin(c);
    const session = await getSession(c);
    return c.json(session?.view ?? null);
  });
  app.post("/guest-sessions", async (c) => {
    requireOrigin(c);
    await parseBody(c, empty);
    const current = await getSession(c);
    if (!current) requireCapacity(c);
    const session = current ?? (await store.createSession());
    if (!current) await cleanUp();
    writeCookie(c, session);
    return c.json(session.view);
  });

  app.use("*", async (c, next) => {
    requireOrigin(c);
    // Stop admitting new funding work before queuing another authentication query.
    // Session restore, /runs/lookup, signed claims and recovery remain available.
    if (c.req.method === "POST" && (c.req.path === "/api/v1/runs" || c.req.path === "/api/v1/draft")) {
      requireCapacity(c);
    }
    const session = await getSession(c);
    if (!session) throw new ServiceError("NO_SESSION");
    if (c.req.method !== "GET" && c.req.method !== "HEAD") {
      assertJson(c);
      if (!equalToken(session.view.csrfToken, c.req.header("x-csrf-token") ?? "")) {
        throw new ServiceError("NOT_AUTHORIZED");
      }
      if (c.req.path !== "/api/v1/draft" && !isRequestKey(c.req.header("idempotency-key") ?? "")) {
        throw new ServiceError("BAD_REQUEST");
      }
    }
    c.set("actor", session.actor);
    c.set("upgradeSession", async (principalId) => {
      const fresh = await store.upgradeSession(session.actor, principalId);
      await cleanUp();
      writeCookie(c, fresh);
      c.header("X-CSRF-Token", fresh.view.csrfToken);
      return fresh.view;
    });
    c.set("revokeSessions", async (principalId) => {
      await store.revokeSessions(principalId);
      if (principalId === session.actor.principalId) deleteCookie(c, jar(c), cookieOptions);
    });
    await next();
  });
  app.get("/guest-sessions", async (c) => {
    const session = await getSession(c);
    if (!session) throw new ServiceError("NO_SESSION");
    return c.json(session.view);
  });
  app.post("/guest-sessions/logout", async (c) => {
    await parseBody(c, empty);
    await store.logout(c.get("actor"));
    deleteCookie(c, jar(c), cookieOptions);
    return c.json({ ok: true });
  });
  if (auth) app.route("/auth", auth);
  options.mount?.(app);
  app.post("/draft", async (c) => {
    if (!options.draft) throw new ServiceError("NOT_FOUND");
    return json(c, await options.draft(c.get("actor"), await parseBody(c, draft)));
  });

  async function submit(c: Context<ServiceEnv>, command: ExecutionInput, runId?: string) {
    const actor = c.get("actor");
    if (command.kind === "start") requireCapacity(c);
    let result = await store.enqueue(
      actor,
      {
        ...command,
        key: c.req.header("idempotency-key") ?? "",
        expectedRevision: revision(c.req.header("if-match")),
        ...(runId ? { runId } : {}),
      },
      command.kind === "start" ? options.fundingRoute : undefined,
    );
    if (result.status === "queued" && (worker || onEnqueued)) {
      await deliver(result.operationId);
      result = await store.getOperation(actor, result.operationId);
    }
    return c.json(result, ["succeeded", "failed"].includes(result.status) ? 200 : 202);
  }
  app.post("/runs", async (c) => submit(c, { kind: "start", input: await parseBody(c, start) }));
  async function project(run: Run<State>) {
    if (!options.projectState || run.state === null) return run;
    return { ...run, state: await options.projectState(run.state) };
  }
  app.post("/runs/lookup", async (c) => {
    await parseBody(c, empty);
    const operation = await store.findStart(c.get("actor"), c.req.header("idempotency-key") ?? "");
    return c.json({ operation });
  });
  app.get("/runs", async (c) => {
    const runs = await store.listRuns<State>(c.get("actor"));
    return json(c, { runs: await Promise.all(runs.map(project)) });
  });
  app.get("/runs/:id", async (c) =>
    json(c, await project(await store.getRun<State>(c.get("actor"), c.req.param("id")))),
  );
  // An explicit CSRF-protected action so prefetchers cannot launch an expensive
  // simulation. Per-process limits cap both concurrent checks and retained counters.
  const running = new Set<string>();
  const recent: { workspace: string; at: number }[] = [];
  app.post("/runs/:id/claim-replay/:publicId", async (c) => {
    const actor = c.get("actor");
    const { id, publicId } = c.req.param();
    if (!options.checkRepeat || !isPublicId(id) || !isPublicId(publicId))
      throw new ServiceError("NOT_FOUND");
    await parseBody(c, empty);
    const run = await store.getRun<State>(actor, id);
    if (run.kind !== "payments" || !run.state) throw new ServiceError("NOT_FOUND");
    if (run.progress || run.settling) throw new ServiceError("OPERATION_PENDING");
    const workspace = actor.workspaceId;
    const at = store.now();
    while (recent[0] && recent[0].at <= at - 60) recent.shift();
    if (
      running.has(workspace) ||
      running.size >= 2 ||
      recent.length >= 20 ||
      recent.filter((item) => item.workspace === workspace).length >= 4
    )
      throw new ServiceError("LIMIT_EXCEEDED");
    recent.push({ workspace, at });
    running.add(workspace);
    try {
      const result = await options.checkRepeat(run.state, publicId);
      const after = await store.getRun<State>(actor, id);
      if (after.revision !== run.revision || after.progress || after.settling)
        throw new ServiceError("STALE_REVISION");
      return c.json(result);
    } finally {
      running.delete(workspace);
    }
  });
  app.get("/runs/:id/events", async (c) => {
    const after = c.req.query("after") ?? "0";
    if (!/^\d+$/.test(after)) throw new ServiceError("BAD_REQUEST");
    const events = await store.getEvents(c.get("actor"), c.req.param("id"), Number(after));
    return c.json({ events, cursor: events.at(-1)?.sequence ?? Number(after) });
  });
  for (const kind of ["deviation", "finish", "repair", "check-scope", "close"] as const) {
    app.post(`/runs/:id/${kind}`, async (c) => {
      await parseBody(c, empty);
      return submit(c, { kind, input: {} }, c.req.param("id"));
    });
  }
  app.post("/runs/:id/resume", async (c) => {
    await parseBody(c, empty);
    const actor = c.get("actor");
    const operationId = await store.readyOperation(actor, c.req.param("id"));
    if (!operationId) return c.json({ operation: null });
    await deliver(operationId);
    return c.json({ operation: await store.getOperation(actor, operationId) });
  });
  app.post("/runs/:id/revoke", async (c) =>
    submit(c, { kind: "revoke", input: await parseBody(c, revoke) }, c.req.param("id")),
  );
  app.post("/runs/:id/claims", async (c) =>
    submit(c, { kind: "claims", input: await parseBody(c, claims) }, c.req.param("id")),
  );
  app.get("/operations/:id", async (c) =>
    c.json(await store.getOperation(c.get("actor"), c.req.param("id"))),
  );

  return app;
}

export type {
  Actor,
  ClaimInput,
  Execute,
  Operation,
  OwnerAuthorization,
  PaymentProgress,
  PublicSession,
  Run,
  StartInput,
} from "@steed/db";
export { ServiceError } from "@steed/db";
