import type {
  ClaimInput,
  Command,
  Operation,
  OwnerAuthorization,
  PaymentProgress,
  PublicSession,
  Run,
  RunEvent,
  ServiceFailure,
  StartInput,
} from "@steed/db";

type Transport = (request: string, init?: RequestInit) => Promise<Response>;

export class ClientError extends Error {
  constructor(
    readonly status: number,
    readonly detail: ServiceFailure,
    /** Reuse this key to recover a write after a transport failure. */
    readonly requestKey?: string,
  ) {
    super(detail.message);
    this.name = "ClientError";
  }
}

export type ClaimReplay = {
  network: "local" | "testnet";
  publicId: string;
  revision: number;
  ledger: number | null;
  reason: "STALE_REVISION";
  additionalStroops: "0";
};

export interface ClientOptions {
  baseUrl?: string;
  fetch?: Transport;
  /** Include the hosting provider's same-origin access cookie on read-only paths. */
  protectedPreview?: boolean;
}

type Action = Exclude<Command, "start" | "claims">;

function id(value: string): string {
  if (!/^[a-zA-Z0-9_-]{6,127}$/.test(value)) throw new Error("Invalid record ID");
  return value;
}

/** Session credentials remain in an HttpOnly cookie. Never persist a copied CSRF value. */
export function createServiceClient<State = unknown, Bundle = unknown>(options: ClientOptions = {}) {
  const base = (options.baseUrl ?? "/api/v1").replace(/\/$/, "");
  const send = options.fetch ?? globalThis.fetch;
  let csrf: string | undefined;

  async function request<T>(
    path: string,
    input?: object,
    requestKey?: string,
    signal?: AbortSignal,
    sessionToken = csrf,
  ): Promise<T> {
    const headers = new Headers({ accept: "application/json" });
    if (input) {
      headers.set("content-type", "application/json");
      if (sessionToken) headers.set("x-csrf-token", sessionToken);
      if (requestKey) headers.set("idempotency-key", requestKey);
    }
    const unavailable = {
      code: "SERVICE_UNAVAILABLE",
      message: "The service could not be reached. Check the operation before retrying.",
      retryable: true,
    } as const;
    let result: unknown;
    let response: Response;
    try {
      const timeout = AbortSignal.timeout(input ? 195_000 : 16_000);
      const active = signal ? AbortSignal.any([signal, timeout]) : timeout;
      active.throwIfAborted();
      response = await send(base + path, {
        method: input ? "POST" : "GET",
        ...(input ? { body: JSON.stringify(input) } : {}),
        credentials: path.startsWith("/public/") && !options.protectedPreview ? "omit" : "same-origin",
        headers,
        signal: active,
        cache: "no-store",
        redirect: "error",
      });
      result = await response.json();
      // A late response from an older poll must not replace a newer committed run.
      active.throwIfAborted();
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new ClientError(0, unavailable, requestKey);
    }
    if (!response.ok) {
      if (response.status === 401 && csrf === sessionToken) csrf = undefined;
      const detail = (result as { error?: ServiceFailure } | null)?.error;
      throw new ClientError(response.status, detail?.code ? detail : unavailable, requestKey);
    }
    return result as T;
  }

  async function session(): Promise<PublicSession> {
    const actor = await request<PublicSession>("/guest-sessions");
    csrf = actor.csrfToken;
    return actor;
  }
  async function guest(): Promise<PublicSession> {
    const actor = await request<PublicSession>("/guest-sessions", {});
    csrf = actor.csrfToken;
    return actor;
  }
  async function post<T>(path: string, body: object, key?: string): Promise<T> {
    if (!csrf) await session();
    return request<T>(path, body, key ?? crypto.randomUUID());
  }
  // Keep each write tied to the workspace that initiated it, even after a passive refresh.
  function commands(expected?: PublicSession) {
    function write<T>(path: string, body: object, key?: string) {
      return expected
        ? request<T>(path, body, key ?? crypto.randomUUID(), undefined, expected.csrfToken)
        : post<T>(path, body, key);
    }
    return {
      draft: <T = unknown>(input: Omit<StartInput, "approval">) => write<T>("/draft", input),
      findStart: (key: string) => write<{ operation: Operation | null }>("/runs/lookup", {}, key),
      start: (input: StartInput, key?: string) => write<Operation>("/runs", input, key),
      command: (runId: string, kind: Action, key?: string) =>
        write<Operation>(`/runs/${id(runId)}/${kind}`, {}, key),
      revoke: (runId: string, approval?: OwnerAuthorization, key?: string) =>
        write<Operation>(`/runs/${id(runId)}/revoke`, approval ?? {}, key),
      checkRepeat: (runId: string, publicId: string) =>
        write<ClaimReplay>(`/runs/${id(runId)}/claim-replay/${id(publicId)}`, {}),
      claim: (runId: string, input: ClaimInput, key?: string) =>
        write<Operation>(`/runs/${id(runId)}/claims`, input, key),
      resume: (runId: string) => write<{ operation: Operation | null }>(`/runs/${id(runId)}/resume`, {}),
    };
  }
  return {
    session,
    guest,
    async restore() {
      const existing = await request<PublicSession | null>("/session");
      csrf = existing?.csrfToken;
      return existing;
    },
    async logout(expected?: PublicSession): Promise<void> {
      // A different tab may have replaced the session cookie. A logout that
      // began in the old workspace must never acquire its replacement's CSRF.
      const token = expected?.csrfToken ?? csrf ?? (await session()).csrfToken;
      await request("/guest-sessions/logout", {}, crypto.randomUUID(), undefined, token);
      if (csrf === token) csrf = undefined;
    },
    ...commands(),
    commands,
    operation: (operationId: string, signal?: AbortSignal) =>
      request<Operation>(`/operations/${id(operationId)}`, undefined, undefined, signal),
    run: (runId: string, signal?: AbortSignal) =>
      request<Run<State>>(`/runs/${id(runId)}`, undefined, undefined, signal),
    runs: async () => (await request<{ runs: Run<State>[] }>("/runs")).runs,
    events: (runId: string, after = 0) =>
      request<{ events: RunEvent[]; cursor: number }>(`/runs/${id(runId)}/events?after=${after}`),
    latestReceipt: (publicId: string) => request<Bundle>(`/public/receipts/${id(publicId)}/latest`),
    receipt: (publicId: string) => request<Bundle>(`/public/receipts/${id(publicId)}/bundle`),
    health: () => request<{ ok: boolean; network: "local" | "testnet"; paused: boolean }>("/health"),
    network: <T = unknown>() => request<T>("/network"),
  };
}

export type {
  ClaimInput,
  Command,
  Operation,
  OwnerAuthorization,
  PaymentProgress,
  PublicSession,
  Run,
  RunEvent,
  ServiceFailure,
  StartInput,
};
