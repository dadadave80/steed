import { expect, test } from "bun:test";
import { createSteedAccounts, PROBLEMS } from "@steed/accounts";
import { SyntheticAuthenticator } from "./authenticator";
import { authHarness, ORIGIN } from "./harness";
import { simulatedRpc } from "./simulated-rpc";

const consent = { acceptFullOwnership: true as const };

test.serial(
  "dismissed creation, duplicate credential and cancelled backup cannot remove a working owner",
  async () => {
    const rpc = simulatedRpc();
    try {
      const session = authHarness({ sponsor: rpc.sponsor }).profile();
      const passkeys = new SyntheticAuthenticator();
      const controller = createSteedAccounts({ origin: ORIGIN, fetch: session.fetch, passkeys });
      passkeys.cancel = true;
      await expect(controller.createPasskey()).rejects.toThrow(PROBLEMS.CANCELLED);
      expect(rpc.txs.size).toBe(0);
      passkeys.cancel = false;
      const initial = await controller.createPasskey();
      const id = passkeys.chosen;
      passkeys.duplicate = true;
      await expect(controller.addBackup(consent)).rejects.toThrow(PROBLEMS.DUPLICATE);
      passkeys.duplicate = false;
      passkeys.cancelAfterRegistration = true;
      await expect(controller.addBackup(consent)).rejects.toThrow(PROBLEMS.CANCELLED);
      expect(rpc.txs.size).toBe(1);
      expect(controller.account).toEqual(initial);
      expect(session.session()?.principalId).toBe(initial.address);
      passkeys.cancel = false;
      passkeys.cancelAfterRegistration = false;
      passkeys.chosen = id;
      await controller.signIn({ address: initial.address });
      await controller.addBackup(consent);
      passkeys.cancelAfterRegistration = true;
      await expect(controller.replacePasskey(0, consent)).rejects.toThrow(PROBLEMS.CANCELLED);
      expect([...rpc.rules.keys()]).toEqual([0, 1]);
      expect(controller.account?.ruleId).toBe(1);
      expect(rpc.txs.size).toBe(2);
    } finally {
      rpc.stop();
    }
  },
);

test.serial(
  "WebAuthn exact origin, RP, UV, cross-origin, counter and address checks run before session upgrade",
  async () => {
    const rpc = simulatedRpc();
    try {
      const { profile } = authHarness({ sponsor: rpc.sponsor });
      const keys = new SyntheticAuthenticator();
      await createSteedAccounts({
        origin: ORIGIN,
        fetch: profile().fetch,
        passkeys: keys,
      }).createPasskey();
      const original = keys.chosen;
      const fresh = keys.isolated(original);
      const session = profile();
      const controller = createSteedAccounts({ origin: ORIGIN, fetch: session.fetch, passkeys: fresh });
      fresh.freezeCounter = true;
      await expect(controller.signIn()).rejects.toThrow(PROBLEMS.SIGN_IN);
      fresh.freezeCounter = false;
      fresh.origin = "https://usesteed.vercel.app";
      await expect(controller.signIn()).rejects.toThrow(PROBLEMS.ORIGIN);
      fresh.origin = ORIGIN;
      fresh.crossOrigin = true;
      await expect(controller.signIn()).rejects.toThrow(PROBLEMS.ORIGIN);
      fresh.crossOrigin = false;
      fresh.rpId = "other.test";
      await expect(controller.signIn()).rejects.toThrow(PROBLEMS.SIGN_IN);
      fresh.rpId = "localhost";
      fresh.flags = 1;
      await expect(controller.signIn()).rejects.toThrow(PROBLEMS.SIGN_IN);
      fresh.flags = 5;
      await expect(controller.signIn({ ruleId: 20 })).rejects.toThrow(PROBLEMS.SIGN_IN);
      expect(session.session()?.principalId).toBeNull();
      const account = await controller.signIn();
      expect(session.session()?.principalId).toBe(account.address);
    } finally {
      rpc.stop();
    }
  },
);

test.serial(
  "an interrupted confirmation can be reconciled while paused with no duplicate fee request",
  async () => {
    const rpc = simulatedRpc();
    try {
      rpc.state.delayed = true;
      let paused = false;
      const { profile } = authHarness({ sponsor: rpc.sponsor, paused: () => paused });
      const session = profile();
      const passkeys = new SyntheticAuthenticator();
      const controller = createSteedAccounts({ origin: ORIGIN, fetch: session.fetch, passkeys });
      await expect(controller.createPasskey()).rejects.toThrow(PROBLEMS.PENDING);
      expect(controller.account).toBeNull();
      expect(rpc.txs.size).toBe(1);
      const id = controller.pendingOperationId;
      expect(id).toBeTruthy();
      await expect(controller.createPasskey()).rejects.toThrow(PROBLEMS.PENDING);
      const another = profile();
      another.start();
      expect((await another.post("reconcile", { operationId: id })).ok).toBeFalse();
      rpc.state.delayed = false;
      paused = true;
      const receipt = await controller.reconcile();
      expect(receipt.type).toBe("create");
      expect(receipt.ruleId).toBe(0);
      expect(await controller.reconcile(id!)).toEqual(receipt);
      expect(controller.pendingOperationId).toBeNull();
      expect((await controller.signIn()).address).toBe(receipt.address);
      await expect(controller.addBackup(consent)).rejects.toThrow(PROBLEMS.DISABLED);
      expect(rpc.txs.size).toBe(1);
    } finally {
      rpc.stop();
    }
  },
);

test.serial(
  "a used-up day says no before the device makes a passkey, and the next day opens again",
  async () => {
    const rpc = simulatedRpc();
    try {
      let days = 0;
      const { profile } = authHarness({
        sponsor: rpc.sponsor,
        limits: { globalPerDay: 2, perWorkspacePerDay: 1 },
        now: () => Math.floor(Date.now() / 1000) - days * 86400,
      });
      const visitor = () => {
        const passkeys = new SyntheticAuthenticator();
        const { fetch } = profile();
        return { passkeys, accounts: createSteedAccounts({ origin: ORIGIN, passkeys, fetch }) };
      };
      const open = async (who: ReturnType<typeof visitor>) =>
        (await who.accounts.capabilities()).sponsorship;
      const refused = async (who: ReturnType<typeof visitor>, made: number) => {
        expect(await open(who)).toBe(false);
        await expect(who.accounts.createPasskey()).rejects.toThrow(PROBLEMS.DISABLED);
        expect(who.passkeys.keys.size).toBe(made);
      };
      const [one, two, three] = [visitor(), visitor(), visitor()];
      expect(await open(one)).toBe(true);
      await one.accounts.createPasskey();
      // This visitor's one is used. The site has one more, for somebody else.
      await refused(one, 1);
      expect(await open(two)).toBe(true);
      await two.accounts.createPasskey();
      await refused(three, 0);
      expect(rpc.txs.size).toBe(2);
      // Somebody who has a company still signs in.
      expect((await two.accounts.signIn()).address).toBe(two.accounts.owner.address);
      // Another day has its own count. The clock goes back, so that no session ends.
      days = 1;
      expect(await open(three)).toBe(true);
    } finally {
      rpc.stop();
    }
  },
);

test.serial("tampered host function and exhausted daily grant both stop before submission", async () => {
  const rpc = simulatedRpc();
  try {
    const session = authHarness({ sponsor: rpc.sponsor, limits: { perWorkspacePerDay: 1 } }).profile();
    const passkeys = new SyntheticAuthenticator();
    let corrupt = true;
    const controller = createSteedAccounts({
      origin: ORIGIN,
      passkeys,
      fetch: async (url, init) => {
        if (corrupt && url.endsWith("/auth/relay")) {
          const data = JSON.parse(String(init.body));
          data.payload.func = "AAAA";
          init = { ...init, body: JSON.stringify(data) };
        }
        return session.fetch(url, init);
      },
    });
    await expect(controller.createPasskey()).rejects.toThrow(PROBLEMS.SCOPE);
    expect(rpc.txs.size).toBe(0);
    corrupt = false;
    const account = await controller.createPasskey();
    await expect(controller.addBackup(consent)).rejects.toThrow(PROBLEMS.DISABLED);
    expect(rpc.txs.size).toBe(1);
    expect(controller.account).toEqual(account);
  } finally {
    rpc.stop();
  }
});
