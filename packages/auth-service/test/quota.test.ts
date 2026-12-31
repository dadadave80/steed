import { expect, test } from "bun:test";
import { createSteedAccounts, PROBLEMS } from "@steed/accounts";
import { SQL } from "bun";
import { testDatabase } from "../../db/test/database";
import type { AuthOptions } from "../src";
import { AccountStore, DEFAULT_LIMITS, type PendingAction } from "../src/store";
import { SyntheticAuthenticator } from "./authenticator";
import { authHarness, ORIGIN } from "./harness";
import { simulatedRpc } from "./simulated-rpc";

const consent = { acceptFullOwnership: true as const };

/** People on the internet, each with a browser of their own. from is the network address the request carries. */
async function site(
  options: Omit<AuthOptions, "origin">,
  work: (w: Awaited<ReturnType<typeof open>>) => Promise<void>,
) {
  const w = await open(options);
  try {
    await work(w);
  } finally {
    w.rpc.stop();
    await w.db.close();
  }
}
async function open(options: Omit<AuthOptions, "origin">) {
  const rpc = simulatedRpc();
  const db = new SQL("sqlite://:memory:");
  const { profile } = authHarness({
    db,
    sponsor: rpc.sponsor,
    network: (from) => (from ? `digest of ${from}` : null),
    ...options,
  });
  return {
    rpc,
    db,
    visitor(from?: string) {
      const passkeys = new SyntheticAuthenticator();
      const tab = profile();
      const accounts = createSteedAccounts({
        origin: ORIGIN,
        passkeys,
        fetch: (url, init) => {
          const headers = new Headers(init.headers);
          if (from) headers.set("X-Forwarded-For", from);
          return tab.fetch(url, { ...init, headers });
        },
      });
      return { passkeys, accounts, open: async () => (await accounts.capabilities()).sponsorship };
    },
  };
}

test("the limits of a day: 48 changes in all, 32 of them new companies, 12 for one network address", () => {
  expect(DEFAULT_LIMITS).toEqual({
    globalPerDay: 48,
    createPerDay: 32,
    perNetworkPerDay: 12,
    perWorkspacePerDay: 8,
    concurrent: 3,
  });
});

test.serial("one network address runs out by itself, before a device makes a passkey", () =>
  site({ limits: { perNetworkPerDay: 2 } }, async ({ visitor, rpc, db }) => {
    const [one, two, three, elsewhere, unknown] = [
      visitor("203.0.113.9"),
      visitor("203.0.113.9"),
      visitor("203.0.113.9"),
      visitor("203.0.113.10"),
      visitor(),
    ];
    await one.accounts.createPasskey();
    // A change to a company counts as well.
    await one.accounts.addBackup(consent);
    for (const late of [two, three]) {
      expect(await late.open()).toBe(false);
      await expect(late.accounts.createPasskey()).rejects.toThrow(PROBLEMS.DISABLED);
      expect(late.passkeys.keys.size).toBe(0);
    }
    expect(await elsewhere.open()).toBe(true);
    await elsewhere.accounts.createPasskey();
    // A request that names no address still counts against everything else.
    await unknown.accounts.createPasskey();
    expect(rpc.txs.size).toBe(4);
    const rows =
      await db`SELECT bucket, spent FROM steed_auth_limits WHERE bucket NOT LIKE 'workspace-%' ORDER BY bucket`;
    expect(rows.map((r: { bucket: string; spent: number }) => [r.bucket, r.spent])).toEqual([
      ["create", 3],
      ["global", 4],
      ["net|digest of 203.0.113.10", 1],
      ["net|digest of 203.0.113.9", 2],
    ]);
  }),
);

test("requests that arrive together stay within every limit, and a refused one costs nothing", async () => {
  await using db = new SQL(testDatabase().postgresUrl ?? "sqlite://:memory:");
  const store = new AccountStore(db, crypto.randomUUID());
  const now = Math.floor(Date.now() / 1000);
  const limits = { ...DEFAULT_LIMITS, concurrent: 99 };
  const change = (type: "create" | "add", n: number): PendingAction => {
    const credentialId = `${type}-${n}`;
    const candidate = { credentialId, publicKey: credentialId, cose: "", counter: 0 };
    const base = {
      operationId: crypto.randomUUID(),
      workspaceId: `${type}-${n}`,
      contractId: credentialId,
      payloadHash: "",
      expiryLedger: 1,
    };
    const hash = "";
    return type === "create"
      ? { ...base, type, candidate: { ...candidate, role: "primary" }, birthConstructorArgsHash: hash }
      : {
          ...base,
          type,
          candidate: { ...candidate, role: "backup" },
          birth: { creationTransactionHash: hash, creationLedger: 1, birthConstructorArgsHash: hash },
        };
  };
  /** How many of these get through, all asked for at once. */
  const taken = async (type: "create" | "add", from: number, many: number, network: string | null) => {
    const all = Array.from({ length: many }, (_, n) =>
      store.reserve(change(type, from + n), limits, now, network),
    );
    const done = await Promise.allSettled(all);
    for (const d of done)
      if (d.status === "rejected") expect(d.reason).toMatchObject({ code: "DISABLED" });
    return done.filter((d) => d.status === "fulfilled").length;
  };
  expect(await taken("create", 0, 20, "one")).toBe(12);
  expect(await taken("add", 0, 3, "one")).toBe(0);
  expect(await taken("create", 100, 12, "two")).toBe(12);
  expect(await taken("create", 200, 12, null)).toBe(8);
  expect(await store.room("new", limits, now, null)).toBe(false);
  // 16 of the 48 are left, and only a company that exists already can use them.
  expect(await taken("add", 100, 12, "three")).toBe(12);
  expect(await taken("add", 200, 12, null)).toBe(4);
  // Another day starts at zero.
  expect(await store.room("new", limits, now + 86400, "one")).toBe(true);
});

test.serial("new companies cannot use up what is kept for the backups of others", () =>
  site({ limits: { globalPerDay: 4, createPerDay: 2 } }, async ({ visitor, rpc }) => {
    const [one, two, three] = [visitor(), visitor(), visitor()];
    await one.accounts.createPasskey();
    await two.accounts.createPasskey();
    expect(await three.open()).toBe(false);
    await expect(three.accounts.createPasskey()).rejects.toThrow(PROBLEMS.DISABLED);
    expect(three.passkeys.keys.size).toBe(0);
    await two.accounts.addBackup(consent);
    await two.accounts.addBackup(consent);
    // The total of a day still holds for everything.
    await expect(two.accounts.addBackup(consent)).rejects.toThrow(PROBLEMS.DISABLED);
    expect(rpc.txs.size).toBe(4);
  }),
);
