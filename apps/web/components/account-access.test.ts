import { expect, test } from "bun:test";
import { type Account, AccountError, type AccountStep } from "@steed/accounts";
import { createServiceClient, type PublicSession } from "@steed/api/client";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  AccessProgress,
  accessDescription,
  accessOptions,
  changeNotice,
  OwnerInstructions,
  OwnerList,
  PendingAccess,
  retiredOwnerRequest,
} from "./navigation";
import { fundingSession, sessionChanged } from "./workspace";

const guest: PublicSession = {
  workspaceId: "workspace-a",
  principalId: null,
  csrfToken: "guest-a",
  expiresAt: 1000,
};
const owner: PublicSession = { ...guest, principalId: "C-account", csrfToken: "owner-a" };

const access = { clock: () => 100 };
function fixture(session: PublicSession | null) {
  const requests: string[] = [];
  const api = createServiceClient({
    fetch: async (url, init) => {
      requests.push(`${init?.method} ${url}`);
      if (url === "/api/v1/session") return Response.json(session);
      if (url === "/api/v1/guest-sessions") return Response.json(session ?? guest);
      throw Error("Unexpected request");
    },
  });
  return { api, requests };
}

test("expiry of a known session never silently creates or funds a new guest", async () => {
  for (const before of [guest, owner]) {
    const { api, requests } = fixture(null);
    const { state, blocked } = await fundingSession(api, before, access);
    expect(state).toBeNull();
    expect(blocked).toContain("Sign in again");
    expect(requests).toEqual(["GET /api/v1/session"]);
  }
});

test("a first visit resumes the existing identity or starts a single sponsored workspace", async () => {
  const existing = fixture(owner);
  expect(await fundingSession(existing.api, undefined, access)).toEqual({ state: owner, blocked: null });
  expect(existing.requests).toEqual(["GET /api/v1/session"]);
  const initial = fixture(null);
  expect(await fundingSession(initial.api, null, access)).toEqual({ state: guest, blocked: null });
  expect(initial.requests).toEqual(["POST /api/v1/guest-sessions"]);
  expect(sessionChanged(null, guest)).toBeFalse();
});

test("switched account, workspace and session credentials require an access decision", async () => {
  for (const fresh of [
    guest,
    { ...owner, workspaceId: "workspace-b" },
    { ...owner, principalId: "G-wallet" },
    { ...owner, csrfToken: "owner-b" },
  ]) {
    const { api } = fixture(fresh);
    expect((await fundingSession(api, owner, access)).blocked).toContain("session ended or changed");
  }
  expect(sessionChanged(null, owner)).toBeTrue();
  expect(sessionChanged(guest, owner)).toBeTrue();
  expect(sessionChanged(owner, { ...owner, expiresAt: 1200 })).toBeFalse();
  expect(sessionChanged(undefined, owner)).toBeFalse();
});

test("a signed-out visitor must choose guest access, and an active owner must disconnect first", async () => {
  const signedOut = fixture(null);
  const review = "Choose access";
  expect((await fundingSession(signedOut.api, null, { ...access, review })).blocked).toBe(review);
  expect(signedOut.requests).toHaveLength(0);
  const explicit = { ...access, explicit: true, review };
  expect(await fundingSession(signedOut.api, null, explicit)).toEqual({ state: guest, blocked: null });
  expect(signedOut.requests).toEqual(["POST /api/v1/guest-sessions"]);
  const connected = fixture(owner);
  expect((await fundingSession(connected.api, owner, explicit)).blocked).toContain("Disconnect");
  expect(
    (await fundingSession(connected.api, owner, { clock: () => owner.expiresAt })).blocked,
  ).toContain("Sign in again");
  expect(connected.requests).toEqual(["GET /api/v1/session", "GET /api/v1/session"]);
});

test("restored sessions offer only the correct reauthentication method", () => {
  expect(accessOptions("G-wallet")).toEqual({ wallet: true, passkey: false, title: "Wallet session" });
  expect(accessOptions("C-account")).toEqual({ wallet: false, passkey: true, title: "Smart account" });
  expect(accessOptions(null)).toMatchObject({ wallet: true, passkey: true });
});

test("access guidance distinguishes local, disconnected, unsupported and wallet-only sessions", () => {
  const network = { network: "testnet" as const, wallet: true, passkeys: true };
  expect(accessDescription(undefined, true, null)).toContain("offline");
  expect(accessDescription({ ...network, network: "local" }, false, true)).toContain("local rehearsal");
  expect(accessDescription(network, false, false)).toContain("in this browser");
  expect(accessDescription({ ...network, passkeys: false }, false, true)).toContain(
    "on this deployment",
  );
  expect(accessDescription(network, false, false, "G-wallet")).toContain("same wallet");
  expect(accessDescription(network, false, true, "C-account")).toContain("verified owner");
});

test("a sign-in during recovery only survives retirement of the original owner's unused request", () => {
  const account: Account = {
    mode: "passkey",
    address: "C-account",
    ruleId: 1,
    owners: [{ ruleId: 1, role: "backup", verified: true }],
  };
  const clear = { account, pendingOperationId: null };
  const request = new AccountError("UNSUBMITTED");
  expect(retiredOwnerRequest(request, account.address, clear)).toBeTrue();
  for (const failure of [
    new AccountError("PENDING"),
    new AccountError("SCOPE"),
    new AccountError("UNAVAILABLE"),
    new Error("UNSUBMITTED"),
  ])
    expect(retiredOwnerRequest(failure, account.address, clear)).toBeFalse();
  expect(retiredOwnerRequest(request, "C-other", clear)).toBeFalse();
  expect(retiredOwnerRequest(request, null, clear)).toBeFalse();
  expect(retiredOwnerRequest(request, account.address, { ...clear, account: null })).toBeFalse();
  expect(
    retiredOwnerRequest(request, account.address, { ...clear, pendingOperationId: "active" }),
  ).toBeFalse();
});

test("each owner control names its target, with no removal action for the current key", () => {
  const account: Account = {
    mode: "passkey",
    address: "C-account",
    ruleId: 1,
    owners: [
      { ruleId: 0, role: "primary", verified: true },
      { ruleId: 1, role: "backup", verified: true },
      { ruleId: 2, role: "replacement", verified: false },
    ],
  };
  const html = renderToStaticMarkup(
    createElement(OwnerList, { account, disabled: true, choose: () => {} }),
  );
  expect(html).toContain('aria-label="Replace primary passkey 0"');
  expect(html).toContain('aria-label="Revoke replacement passkey 2"');
  expect(html).not.toContain("backup passkey 1");
  expect(html).toContain("In use");
  expect(html).toContain("Unverified");
  expect(html.match(/<button[^>]+disabled/g)).toHaveLength(5);
});

test("owners know which passkey to use before consenting and at each handoff", () => {
  const preview = (type: "add" | "replace" | "revoke") =>
    renderToStaticMarkup(createElement(OwnerInstructions, { request: { type, id: 7 } }));
  expect(preview("add")).toMatch(/verify the new passkey.*current passkey.*sign in with the new/);
  expect(preview("add")).not.toContain("remove");
  expect(preview("replace")).toContain("replacement to remove owner 7");
  expect(preview("revoke")).toContain("current passkey");
  expect(preview("revoke")).not.toContain("new");
  const progress = (step: AccountStep, active = true) =>
    renderToStaticMarkup(createElement(AccessProgress, { active, step }));
  for (const [step, phrase] of [
    ["verify-new", "passkey you just created"],
    ["approve-add", "current passkey"],
    ["sign-in-new", "new passkey"],
    ["revoke", "current passkey"],
    ["revoke-replaced", "replacement passkey"],
    ["sign-in-remaining", "passkey that approved removal"],
    ["reconcile", "original request"],
    ["confirm", "Testnet confirmation"],
  ] as const) {
    expect(progress(step)).toContain('role="status" aria-atomic="true"');
    expect(progress(step)).toContain(phrase);
    expect(progress(step, false)).not.toContain(phrase);
  }
});

test("a cancelled final sign-in describes the change already confirmed and the next step", () => {
  expect(changeNotice(undefined)).toBeUndefined();
  expect(changeNotice({ type: "create", ruleId: 0 })).toContain("account was created");
  const added = { type: "add" as const, ruleId: 1 };
  expect(changeNotice(added)).toContain("Sign in with that passkey");
  expect(changeNotice(added, true)).toContain("before removing the old passkey");
  expect(changeNotice(added, true, true)).toContain("pending removal");
  expect(changeNotice({ type: "remove", ruleId: 0 }, true)).toContain("Owner 0 was removed");
});

test("pending owner changes offer scoped reauthentication or a status check, never repeat enrollment", () => {
  const base = {
    owner: "C-original",
    principal: null,
    available: true,
    passkeys: true,
    busy: false,
    check: () => {
      throw Error("No action during render");
    },
  };
  const page = (props: Partial<Parameters<typeof PendingAccess>[0]>) =>
    renderToStaticMarkup(createElement(PendingAccess, { ...base, ...props }));
  for (const html of [page({}), page({ principal: "C-original" }), page({ active: "C-original" })]) {
    expect(html).toContain("Sign in and check change");
    expect(html).toContain("remaining owner passkey");
    expect(html).not.toMatch(/disabled=|C-original|Check pending change|Add backup|guest|Create/);
  }
  const available = page({ active: "C-original", principal: "C-original" });
  expect(available).toContain("Check pending change");
  expect(available).not.toContain("Sign in");
  const different = page({ principal: "C-another" });
  expect(different).toContain("Disconnect before continuing");
  expect(different).not.toMatch(/<button|C-original|C-another/);
  for (const disabled of [page({ busy: true }), page({ available: false }), page({ passkeys: false })]) {
    expect(disabled).toContain("disabled=");
  }
  const initial = page({ owner: null, passkeys: false });
  expect(initial).toContain("Check pending change");
  expect(initial).not.toMatch(/Sign in|disabled=/);
  const leave = () => {};
  const lost = page({ owner: null, available: false, leave });
  expect(lost).toContain("Return to sign-in");
  expect(lost).toContain("original guest");
  expect(lost).toContain("won’t cancel");
  expect(page({ leave })).not.toContain("Return to sign-in");
});
