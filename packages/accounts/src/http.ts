import {
  AccountError,
  type AccountErrorCode,
  type AccountResult,
  type Capabilities,
  PROBLEMS,
  requireAccount,
  type Session,
} from "./protocol";
import type { AuthRequest, Ceremony, ChallengeResponse, ConfirmedChange, RelayRequest } from "./wire";

export type AccountTransport = (url: string, init: RequestInit) => Promise<Response>;

export class SessionApi {
  private csrf?: string;

  constructor(
    private readonly origin: string,
    private readonly request: AccountTransport,
    private readonly onSession?: (session: Session | null) => void,
  ) {}

  private async send<T>(path: string, data?: unknown, createGuest = false): Promise<T> {
    const headers = new Headers({ Accept: "application/json" });
    if (data !== undefined) {
      headers.set("Content-Type", "application/json");
      headers.set("Idempotency-Key", crypto.randomUUID());
      if (this.csrf && !createGuest) headers.set("X-CSRF-Token", this.csrf);
    }
    const response = await this.request(this.origin + "/api/v1/" + path, {
      method: data === undefined ? "GET" : "POST",
      headers,
      credentials: "same-origin",
      body: data === undefined ? undefined : JSON.stringify(data),
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(60_000),
    });
    if (response.status === 204 && response.ok) return undefined as T;
    const body = await response.json().catch(() => null);
    if (!response.ok) {
      const code = body?.code ?? body?.error?.code;
      if (typeof code === "string" && Object.hasOwn(PROBLEMS, code))
        throw new AccountError(code as AccountErrorCode);
      throw new AccountError(
        response.status === 401 || response.status === 403 ? "SIGN_IN" : "UNAVAILABLE",
      );
    }
    const rotated = response.headers.get("X-CSRF-Token");
    if (rotated) this.csrf = rotated;
    return body as T;
  }

  private remember(session: Session) {
    requireAccount(
      session?.csrfToken && session.workspaceId && session.expiresAt > Date.now() / 1000,
      "SIGN_IN",
    );
    this.csrf = session.csrfToken;
    this.onSession?.({ ...session });
    return session;
  }

  forget() {
    this.csrf = undefined;
    this.onSession?.(null);
  }

  async resume(createIfExpired: boolean) {
    try {
      return this.remember(await this.send<Session>("guest-sessions"));
    } catch (e) {
      if (!createIfExpired || !(e instanceof AccountError && e.code === "SIGN_IN")) throw e;
      return this.remember(await this.send<Session>("guest-sessions", {}, true));
    }
  }

  async requirePrincipal(address: string) {
    const session = await this.resume(false);
    requireAccount(session.principalId === address, "SIGN_IN");
  }

  async logout() {
    try {
      await this.resume(false);
      await this.send("guest-sessions/logout", {});
    } catch (e) {
      if (!(e instanceof AccountError && e.code === "SIGN_IN")) throw e;
    } finally {
      this.forget();
    }
  }

  async capabilities() {
    await this.resume(true);
    const capabilities = await this.send<Capabilities>("auth/capabilities");
    requireAccount(capabilities?.origin === this.origin, "ORIGIN");
    return capabilities;
  }

  async challenge(ceremony: Ceremony) {
    if ("address" in ceremony && ceremony.purpose !== "external" && ceremony.purpose !== "login") {
      await this.requirePrincipal(ceremony.address);
    } else {
      await this.resume(true);
    }
    const result = await this.send<ChallengeResponse>("auth/challenges", ceremony);
    requireAccount(result?.purpose === ceremony.purpose && result.challengeId, "SCOPE");
    requireAccount(result.expires > Date.now() / 1000, "EXPIRED");
    return result;
  }

  async verify(body: AuthRequest) {
    const result = await this.send<AccountResult>("auth/verify", body);
    requireAccount(
      result?.account?.address && result.session?.principalId === result.account.address,
      "SIGN_IN",
    );
    this.remember(result.session);
    await this.requirePrincipal(result.account.address);
    return result;
  }

  async relay(request: RelayRequest) {
    return this.send<ConfirmedChange>("auth/relay", request);
  }

  async reconcile(operationId: string) {
    await this.resume(false);
    return this.send<ConfirmedChange>("auth/reconcile", { operationId });
  }
}
