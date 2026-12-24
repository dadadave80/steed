// SPDX-License-Identifier: GPL-3.0-only
import { expect, test } from "bun:test";
import { rehearsalClient } from "./preview-client";

const env = {
  STEED_PREVIEW_SCOPE: "private-site:owner-team",
  STEED_PREVIEW_DEPLOYMENT: "test12345",
  STEED_TESTNET_DIR: "unused",
  VERCEL_OIDC_TOKEN: "test-client-only",
};
test("the rehearsal identity is limited to an exact same-project API and cannot follow a redirect", async () => {
  let calls = 0;
  const client = rehearsalClient(env, async (url, init) => {
    calls++;
    expect(url).toBe("https://private-site-test12345-owner-team.vercel.app/api/v1/network");
    const headers = new Headers(init.headers);
    expect(headers.get("origin")).toBe(client.origin);
    expect(headers.get("x-vercel-trusted-oidc-idp-token")).toBe(env.VERCEL_OIDC_TOKEN);
    expect(init.credentials).toBe("omit");
    expect(init.redirect).toBe("error");
    expect(init.cache).toBe("no-store");
    return Response.json({ ok: true });
  });
  expect(JSON.stringify(client)).not.toContain(env.VERCEL_OIDC_TOKEN);
  await client.request("/api/v1/network", { redirect: "follow", credentials: "include" });
  for (const path of [
    "/",
    "//somewhere.invalid/api/v1/",
    "https://elsewhere.invalid",
    "/api/v1/../admin",
    "/api/v1/%2E",
    "/api/v1/run?go=1",
  ]) {
    await expect(client.request(path)).rejects.toThrow("Steed API");
  }
  expect(calls).toBe(1);
});
test("an incomplete, untrusted or credential-bearing rehearsal environment fails closed", () => {
  for (const override of [
    { STEED_PREVIEW_SCOPE: "site:elsewhere.invalid" },
    { STEED_PREVIEW_SCOPE: "site:more:team" },
    { STEED_PREVIEW_SCOPE: "site:" },
    { STEED_PREVIEW_SCOPE: "a".repeat(62) + ":team" },
    { STEED_PREVIEW_DEPLOYMENT: "git-main" },
    { STEED_PREVIEW_DEPLOYMENT: "a/b/c/d/e" },
    { STEED_PREVIEW_DEPLOYMENT: undefined },
    { VERCEL_OIDC_TOKEN: undefined },
    { STEED_NETWORK: "mainnet" },
    { STEED_TESTNET_DIR: undefined },
    { STEED_HOSTED: "1" },
    { STEED_DATABASE_URL: "other" },
    { STEED_TESTNET_CONFIG: "private" },
  ])
    expect(() => rehearsalClient({ ...env, ...override })).toThrow("isolated development identity");
});
