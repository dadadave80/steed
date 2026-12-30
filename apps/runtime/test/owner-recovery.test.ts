import { expect, test } from "bun:test";
import { createSteedAccounts, PROBLEMS } from "@steed/accounts";
import { openStore, publicSponsorship } from "@steed/db";
import { SyntheticAuthenticator } from "../../../packages/auth-service/test/authenticator";
import { authHarness, ORIGIN } from "../../../packages/auth-service/test/harness";
import { simulatedRpc } from "../../../packages/auth-service/test/simulated-rpc";
import { serializedSponsor } from "../src/guard";

test.serial(
  "a failing admission read refuses a stale registration without a pending action",
  async () => {
    const rpc = simulatedRpc();
    try {
      let open = true;
      const tab = authHarness({
        sponsor: rpc.sponsor,
        async canCreate() {
          if (!open) throw Error("status unavailable");
          return true;
        },
      }).profile();
      const keys = new SyntheticAuthenticator();
      const browser = createSteedAccounts({
        origin: ORIGIN,
        passkeys: keys,
        fetch: async (url, init) => {
          if (url.endsWith("/auth/relay")) open = false;
          return tab.fetch(url, init);
        },
      });
      await expect(browser.createPasskey()).rejects.toThrow(PROBLEMS.DISABLED);
      expect(browser.pendingOperationId).toBeNull();
      expect(await browser.capabilities()).toMatchObject({ sponsorship: false });
      await expect(browser.createPasskey()).rejects.toThrow(PROBLEMS.DISABLED);
      expect(keys.keys.size).toBe(1);
      expect(rpc.txs.size).toBe(0);
    } finally {
      rpc.stop();
    }
  },
);

test.serial(
  "the last sponsored job stops neither a new account nor an existing one, and both consume the passkeys' own quota",
  async () => {
    const store = await openStore({
      sqlitePath: ":memory:",
      network: "testnet",
      epoch: "synthetic-recovery",
      encryptionKey: crypto.getRandomValues(new Uint8Array(32)),
      sponsorship: { ...publicSponsorship, epochXlm: 100 },
    });
    const rpc = simulatedRpc();
    try {
      const now = Math.floor(Date.now() / 1000);
      const { profile } = authHarness({
        now: () => now,
        canCreate: async () => (await store.health()).available,
        sponsor: serializedSponsor(store, "passkey-payer", rpc.sponsor),
        limits: { globalPerDay: 4, createPerDay: 1 },
      });
      const browser = (keys: SyntheticAuthenticator) =>
        createSteedAccounts({ origin: ORIGIN, passkeys: keys, fetch: profile().fetch });
      const { actor } = await store.createSession();
      const tab = profile();
      const keys = new SyntheticAuthenticator();
      const first = createSteedAccounts({
        origin: ORIGIN,
        passkeys: keys,
        fetch: async (url, init) => {
          // The final mission is admitted between challenge issuance and submission.
          if (url.endsWith("/auth/relay") && !rpc.txs.size)
            await store.enqueue(actor, {
              kind: "start",
              input: { kind: "mission" },
              key: crypto.randomUUID(),
            });
          return tab.fetch(url, init);
        },
      });
      const { address } = await first.createPasskey();
      const primary = keys.chosen;
      expect(await store.health()).toEqual({ available: true, paused: true });
      const blocked = new SyntheticAuthenticator();
      await expect(browser(blocked).createPasskey()).rejects.toThrow(PROBLEMS.DISABLED);
      expect(blocked.keys.size).toBe(0);
      expect(rpc.txs.size).toBe(1);

      const consent = { acceptFullOwnership: true } as const;
      await first.addBackup(consent);
      const backup = browser(keys.isolated(keys.chosen));
      expect(await backup.signIn({ address })).toMatchObject({ address, ruleId: 1 });
      const replacement = await backup.replacePasskey(0, consent);
      expect(replacement.address).toBe(address);
      expect(replacement.owners.map((o) => o.ruleId)).toEqual([1, 2]);
      await expect(browser(keys.isolated(primary)).signIn({ address })).rejects.toThrow(
        PROBLEMS.SIGN_IN,
      );
      await expect(backup.revokePasskey(1)).rejects.toThrow(PROBLEMS.DISABLED);
      expect(rpc.txs.size).toBe(4);
      expect([...rpc.rules.keys()]).toEqual([1, 2]);
    } finally {
      rpc.stop();
      await store.close();
    }
  },
);
