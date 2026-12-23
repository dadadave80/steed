import type { AccountOptions, Session } from "@steed/accounts";
import { Hono } from "hono";
import { type AuthEnv, type AuthOptions, createAuthRouter } from "../src";

export const ORIGIN = "http://localhost:4310";

/** Cookie/session fixture with distinct browser profiles and in-process CSRF enforcement. */
export function authHarness(options: Omit<AuthOptions, "origin"> = {}) {
  const auth = createAuthRouter({ ...options, origin: ORIGIN });
  const sessions = new Map<string, Session>();
  const workspaces = new Map<string, string>();
  const now = () => Math.floor(Date.now() / 1000);

  function profile() {
    let sessionId = "";
    function setSession(principalId: string | null, workspaceId: string = crypto.randomUUID()) {
      const session: Session = {
        workspaceId,
        principalId,
        csrfToken: crypto.randomUUID(),
        expiresAt: now() + 3600,
      };
      sessions.delete(sessionId);
      sessionId = crypto.randomUUID();
      sessions.set(sessionId, session);
      return session;
    }
    const app = new Hono<AuthEnv>();
    app.get("/api/v1/guest-sessions", (c) => {
      const session = sessions.get(sessionId);
      return session ? c.json(session) : c.json({ code: "SIGN_IN" }, 401);
    });
    app.post("/api/v1/guest-sessions", (c) => c.json(setSession(null)));
    app.use("/api/v1/*", async (c, next) => {
      const session = sessions.get(sessionId);
      if (!session) return c.json({ code: "SIGN_IN" }, 401);
      if (c.req.method === "POST" && c.req.header("X-CSRF-Token") !== session.csrfToken) {
        return c.json({ code: "SCOPE" }, 403);
      }
      c.set("actor", { ...session, sessionId });
      c.set("upgradeSession", async (address) => {
        const workspace = workspaces.get(address) ?? session.workspaceId;
        workspaces.set(address, workspace);
        const upgraded = setSession(address, workspace);
        c.header("X-CSRF-Token", upgraded.csrfToken);
        return upgraded;
      });
      c.set("revokeSessions", async (address) => {
        for (const [key, value] of sessions) if (value.principalId === address) sessions.delete(key);
      });
      await next();
    });
    app.post("/api/v1/guest-sessions/logout", (c) => {
      sessions.delete(sessionId);
      return c.json({});
    });
    app.route("/api/v1/auth", auth);
    const fetch: NonNullable<AccountOptions["fetch"]> = async (url, init) => {
      const headers = new Headers(init.headers);
      if (init.method === "POST" && !headers.has("Origin")) headers.set("Origin", ORIGIN);
      return app.request(url, { ...init, headers });
    };
    const session = () => sessions.get(sessionId);
    const post = (path: string, value: unknown, origin = ORIGIN) =>
      fetch(ORIGIN + "/api/v1/auth/" + path, {
        method: "POST",
        body: JSON.stringify(value),
        headers: {
          "Content-Type": "application/json",
          Origin: origin,
          "Idempotency-Key": crypto.randomUUID(),
          "X-CSRF-Token": session()?.csrfToken ?? "",
        },
      });
    return { fetch, session, post, start: () => setSession(null) };
  }
  return { profile };
}
