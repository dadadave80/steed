// SPDX-License-Identifier: GPL-3.0-only
// For synthetic Testnet journeys only. The application and public SDK never use this client.
type Env = Readonly<Record<string, string | undefined>>;
type Transport = (url: string, init: RequestInit) => Promise<Response>;

export function rehearsalClient(env: Env, send: Transport = fetch) {
  const identity = env.VERCEL_OIDC_TOKEN;
  const [project, team] = (env.STEED_PREVIEW_SCOPE ?? "").split(":");
  const deployment = env.STEED_PREVIEW_DEPLOYMENT;
  const label = project + "-" + deployment + "-" + team;
  if (
    !project ||
    !team ||
    !deployment ||
    project + ":" + team !== env.STEED_PREVIEW_SCOPE ||
    ![project, team].every((name) => /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(name)) ||
    !/^[a-z0-9]{9}$/.test(deployment) ||
    label.length > 63 ||
    !identity ||
    !env.STEED_TESTNET_DIR ||
    env.STEED_TESTNET_CONFIG ||
    env.STEED_DATABASE_URL ||
    env.STEED_HOSTED ||
    (env.STEED_NETWORK && env.STEED_NETWORK !== "testnet")
  )
    throw Error("Use an isolated development identity and a pinned Testnet Preview");
  const origin = "https://" + label + ".vercel.app";
  const request = async (path: string, init: RequestInit = {}) => {
    if (!/^\/api\/v1\/[a-zA-Z0-9_/-]+$/.test(path)) throw Error("Expected a Steed API route");
    const headers = new Headers(init.headers);
    headers.set("origin", origin);
    headers.set("x-vercel-trusted-oidc-idp-token", identity);
    const result = await send(origin + path, {
      ...init,
      headers,
      redirect: "error",
      cache: "no-store",
      credentials: "omit",
    });
    if (result.redirected) throw Error("Unexpected preview redirect");
    return result;
  };
  return { origin, request };
}
