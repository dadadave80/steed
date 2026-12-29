import type { Keypair } from "@stellar/stellar-sdk";
import { walletMessage } from "../../../packages/accounts/src/protocol.ts";

export const origin = "http://localhost:4310";
type App = { request: (url: string, init?: RequestInit) => Response | Promise<Response> };

/** One browser: a cookie jar and one CSRF token for each seat. seat 0 is v1's own session. */
export function browser(app: App) {
  const jar = new Map<string, string>();
  const tokens = new Map<number, string>();
  async function send(
    method: "GET" | "POST",
    path: string,
    body?: unknown,
    seat = 0,
    extra: Record<string, string> = {},
  ) {
    const headers: Record<string, string> = {
      origin,
      ...(jar.size ? { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; ") } : {}),
      ...(seat ? { "steed-seat": String(seat) } : {}),
      ...(method === "POST"
        ? {
            "content-type": "application/json",
            "x-csrf-token": tokens.get(seat) ?? "",
            "idempotency-key": crypto.randomUUID(),
          }
        : {}),
      ...extra,
    };
    const response = await app.request(`/api/v1${path}`, {
      method,
      headers,
      ...(method === "POST" ? { body: JSON.stringify(body ?? {}) } : {}),
    });
    const cookies = response.headers.getSetCookie();
    for (const line of cookies) {
      const [name = "", value = ""] = (line.split(";")[0] ?? "").split("=");
      if (value) jar.set(name, value);
      else jar.delete(name);
    }
    const text = await response.text();
    // biome-ignore lint/suspicious/noExplicitAny: a test reads whatever the route answered
    return { status: response.status, text, cookies, data: (text ? JSON.parse(text) : null) as any };
  }
  async function guest(seat = 0) {
    const r = await send("POST", "/guest-sessions", {}, seat);
    if (r.status === 200) tokens.set(seat, r.data.csrfToken);
    return r;
  }
  async function signIn(pair: Keypair, seat = 0) {
    const address = pair.publicKey();
    const asked = await send("POST", "/auth/challenges", { purpose: "external", address }, seat);
    if (asked.status !== 200) return asked;
    const { challengeId, nonce, expires } = asked.data;
    const words = walletMessage(origin, address, nonce, expires);
    const signature = Buffer.from(pair.signMessage(words)).toString("base64");
    const r = await send("POST", "/auth/verify", { challengeId, signature }, seat);
    if (r.status === 200) tokens.set(seat, r.data.session.csrfToken);
    return r;
  }
  return { jar, tokens, send, guest, signIn };
}
export type Browser = ReturnType<typeof browser>;
