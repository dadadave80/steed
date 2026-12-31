import { expect, test } from "bun:test";
import { type Account, AccountError, type AccountStep } from "@steed/accounts";
import { createServiceClient, type PublicSession } from "@steed/api/client";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { passkeyRecovery } from "../lib/access";
import { PASSKEY_REMOVED } from "../lib/ship/private/words";
import { caseAccess } from "./cases";
import {
  AccessProgress,
  accessDescription,
  accessMode,
  accessNotice,
  accessOptions,
  changeNotice,
  OwnerInstructions,
  OwnerList,
  PendingAccess,
  retiredOwnerRequest,
} from "./navigation";
import { fundingSession, restoreOnOpen, sessionChanged } from "./workspace";

const guest: PublicSession = {
  workspaceId: "workspace-a",
  principalId: null,
  csrfToken: "guest-a",
  expiresAt: 1000,
};
const owner: PublicSession = { ...guest, principalId: "C-account", csrfToken: "owner-a" };

const access = { clock: () => 100 };

test("passkey recovery keeps a single opaque ID per Testnet release, workspace and owner in this tab", () => {
  const data = new Map<string, string>();
  const tab = () => ({
    getItem: (name: string) => data.get(name) ?? null,
    setItem: (name: string, id: string) => {
      data.set(name, id);
    },
    removeItem: (name: string) => {
      data.delete(name);
    },
  });
  const release = { network: "testnet" as const, epoch: "epoch-a", core: "core-a" };
  const live = passkeyRecovery(release, tab)!;
  const principal = { ...owner, principalId: "C" + "A".repeat(55) };
  const id = crypto.randomUUID();
  live.save(principal, id);
  expect(data.size).toBe(1);
  const [name, value] = [...data][0]!;
  expect(name).toMatch(/^steed\.passkey\.[a-f0-9]{64}$/);
  expect(value).toBe(id);
  expect(
    passkeyRecovery(release, tab)!.read({ ...principal, csrfToken: "rotated" } as PublicSession),
  ).toBe(id);
  expect(live.read(guest)).toBeNull();
  expect(live.read({ ...principal, workspaceId: "other" })).toBeNull();
  expect(live.read({ ...principal, principalId: "C" + "B".repeat(55) })).toBeNull();
  expect(passkeyRecovery({ ...release, epoch: "another" }, tab)?.read(principal)).toBeNull();
  expect(passkeyRecovery({ ...release, core: "another" }, tab)?.read(principal)).toBeNull();
  expect(passkeyRecovery({ ...release, network: "local" }, tab)).toBeUndefined();
  expect(passkeyRecovery(undefined, tab)).toBeUndefined();
  const newer = crypto.randomUUID();
  live.save(principal, newer);
  live.clear(principal, id);
  expect(live.read(principal)).toBe(newer);
  live.clear(principal, newer);
  expect(data.size).toBe(0);
  live.save(guest, id);
  expect(live.read(principal)).toBeNull();
  expect(live.read(guest)).toBe(id);
  live.clear(guest, id);
  for (const invalid of ["", "not-a-uuid", JSON.stringify(principal), id + "/extra"]) {
    live.save(principal, invalid);
    expect(data.size).toBe(0);
    data.set(name, invalid);
    expect(live.read(principal)).toBeNull();
    data.delete(name);
  }
  const blocked = passkeyRecovery(release, () => {
    throw new DOMException("Blocked", "SecurityError");
  })!;
  blocked.save(guest, id);
  expect(blocked.read(guest)).toBeNull();
  blocked.clear(guest, id);
});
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

test("a cold start retries one session read without creating a guest", async () => {
  const requests: string[] = [];
  const api = createServiceClient({
    fetch: async (url, init) => {
      requests.push(`${init?.method} ${url}`);
      if (requests.length === 1) throw new TypeError("Connection interrupted");
      return Response.json(guest);
    },
  });
  expect(await restoreOnOpen(api, () => true)).toEqual(guest);
  expect(requests).toEqual(["GET /api/v1/session", "GET /api/v1/session"]);
});

test("session recovery stops after a second outage or an intervening access change", async () => {
  const unavailable = { code: "SERVICE_UNAVAILABLE", retryable: true };
  await Promise.all(
    [
      { status: 503, error: unavailable, attempts: 2 },
      { status: 503, error: unavailable, attempts: 1, changed: true },
      { status: 403, error: { code: "NOT_AUTHORIZED", retryable: false }, attempts: 1 },
      { status: 503, error: { code: "SPONSOR_PAUSED", retryable: true }, attempts: 1 },
    ].map(async ({ status, error, attempts, changed }) => {
      let reads = 0;
      let current = true;
      const api = createServiceClient({
        fetch: async () => {
          reads++;
          return Response.json({ error }, { status });
        },
      });
      const restore = restoreOnOpen(api, () => {
        if (changed) queueMicrotask(() => (current = false));
        return current;
      });
      await expect(restore).rejects.toMatchObject({ status, detail: error });
      expect(reads).toBe(attempts);
    }),
  );
});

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
  const network = { network: "testnet" as const, wallet: true, passkeys: true, paused: false };
  expect(accessDescription(undefined, true, null)).toContain("offline");
  expect(accessDescription({ ...network, network: "local" }, false, true)).toContain("local rehearsal");
  expect(accessDescription(network, false, false)).toContain("in this browser");
  expect(accessDescription({ ...network, passkeys: false }, false, true)).toContain(
    "on this deployment",
  );
  expect(accessDescription(network, false, false, "G-wallet")).toContain("same wallet");
  expect(accessDescription(network, false, true, "C-account")).toContain("verified owner");
});

test("a protected preview requires both the host marker and confirmed guest capabilities", () => {
  const network = { network: "testnet" as const, wallet: false, passkeys: false, paused: false };
  const mode = accessMode(network, false, true);
  expect(mode).toBe("preview");
  expect(accessDescription(network, false, true, null, mode)).toContain("sponsored guest access");
  expect(accessMode(network, false, false)).toBe("unavailable");
  expect(accessMode(undefined, false, true)).toBe("checking");
  expect(accessMode(network, true, true)).toBe("offline");
  const paused = { ...network, paused: true };
  expect(accessMode(paused, false, true)).toBe("unavailable");
  expect(accessDescription(paused, false, true)).not.toContain("guest");
  for (const account of [{ wallet: true }, { passkeys: true }]) {
    const enabled = accessMode({ ...paused, ...account }, false, false);
    expect(enabled).toBe("accounts");
    expect(caseAccess(enabled, false)?.action).toBe("Sign in");
  }
});

test("guest expiry, explicit sign-out and a changed session offer only valid recovery paths", async () => {
  const { blocked } = await fundingSession(fixture(null).api, guest, access);
  const signedOut = "Signed out. Sign in or choose guest access to start a new agreement.";
  for (const mode of ["local", "preview"] as const) {
    const expired = caseAccess(mode, false);
    expect(expired?.message).toContain("original guest session");
    expect(expired?.action).toBeUndefined();
    expect(caseAccess(mode, true)?.action).toBe("Review access");
    expect(accessNotice(blocked!, mode)).toContain(
      "Your session ended or changed. Select “Continue as guest”",
    );
    expect(accessNotice(signedOut, mode)).toBe(
      "Signed out. Select “Continue as guest” before starting a new run.",
    );
    const failure = "We couldn’t restore your session. Check your connection and try again.";
    expect(accessNotice(failure, mode)).toBe(failure);
  }
  expect(accessNotice(signedOut, "accounts")).toBe(signedOut);
  expect(caseAccess("checking", false)).toBeNull();
  for (const mode of ["offline", "unavailable"] as const) {
    expect(caseAccess(mode, false)?.action).toBe("Retry");
    expect(caseAccess(mode, false)?.retry).toBeTrue();
    expect(accessNotice(signedOut, mode)).toBe("Signed out.");
    expect(caseAccess(mode, false)?.message).not.toContain("guest");
  }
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
  // A passkey that accepted private orders as a stop is the only one that signs them.
  expect(preview("replace")).toContain(PASSKEY_REMOVED);
  expect(preview("revoke")).toContain(PASSKEY_REMOVED);
  expect(preview("add")).not.toContain(PASSKEY_REMOVED);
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
  expect(changeNotice(added, false, false, true)).toContain("An owner passkey was added");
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
  const restored = page({ restored: true, principal: "C-original" });
  expect(restored).toContain("This tab saved a request ID");
  expect(restored).toContain("Sign in and check change");
  expect(restored).not.toMatch(/C-original|Add backup|Create a passkey/);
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
