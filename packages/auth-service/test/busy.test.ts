import { expect, test } from "bun:test";
import { createSteedAccounts, PROBLEMS } from "@steed/accounts";
import { AccountError } from "@steed/accounts/protocol";
import { SQL } from "bun";
import { testDatabase } from "../../db/test/database";
import { type AuthOptions, prepareAccountSchema, type Sponsor } from "../src";
import { SyntheticAuthenticator } from "./authenticator";
import { authHarness, ORIGIN } from "./harness";
import { simulatedRpc } from "./simulated-rpc";

const prompts = (device: SyntheticAuthenticator) =>
  [...device.keys.values()].reduce((sum, key) => sum + key.counter, 0);

/** A Steed whose sender can be out of turn. */
async function steed(options: Omit<AuthOptions, "origin"> = {}) {
  const rpc = simulatedRpc();
  const db = new SQL(testDatabase().postgresUrl ?? "sqlite://:memory:");
  await prepareAccountSchema(db);
  const world = { refuse: null as Error | null, bodies: [] as Record<string, unknown>[] };
  const sponsor: Sponsor = async (request) => {
    if (world.refuse) throw world.refuse;
    return rpc.sponsor(request);
  };
  const { profile } = authHarness({ db, epoch: crypto.randomUUID(), sponsor, ...options });
  function person() {
    const device = new SyntheticAuthenticator();
    const tab = profile();
    const accounts = createSteedAccounts({
      origin: ORIGIN,
      passkeys: device,
      fetch: async (url, init) => {
        if (url.endsWith("/auth/relay")) world.bodies.push(JSON.parse(String(init.body)));
        return tab.fetch(url, init);
      },
    });
    return { device, accounts, tab };
  }
  return {
    rpc,
    db,
    world,
    person,
    async [Symbol.asyncDispose]() {
      rpc.stop();
      await db.close();
    },
  };
}

for (const [why, refusal] of [
  ["out of turn", new AccountError("BUSY")],
  ["unable to reach Stellar", Error("fetch failed")],
] as const)
  test.serial(
    `a Steed that is ${why} says that nothing was sent, and the next try uses the same passkey`,
    async () => {
      await using w = await steed();
      const { device, accounts } = w.person();
      w.world.refuse = refusal;
      await expect(accounts.createPasskey()).rejects.toThrow(PROBLEMS.BUSY);
      // Nothing is waited for, because nothing was sent.
      expect(accounts.pendingOperationId).toBeNull();
      expect([device.keys.size, w.rpc.txs.size]).toEqual([1, 0]);
      // Still out of turn: the same passkey, and one prompt a try.
      const asked = prompts(device);
      await expect(accounts.createPasskey()).rejects.toThrow(PROBLEMS.BUSY);
      expect([device.keys.size, prompts(device) - asked]).toEqual([1, 1]);
      w.world.refuse = null;
      const made = await accounts.createPasskey();
      expect([device.keys.size, w.rpc.txs.size]).toEqual([1, 1]);
      expect(accounts.owner).toMatchObject({
        address: made.address,
        credentialId: device.chosen,
        ruleId: 0,
      });
      // Only the first try shows the registration. The others show that the device still holds the passkey.
      expect(w.world.bodies.map((b) => "registration" in b)).toEqual([true, false, false]);
      expect(w.world.bodies.every((b) => "possession" in b)).toBe(true);
      // It is used up. A next company needs a next passkey.
      await accounts.disconnect();
      await accounts.createPasskey();
      expect(device.keys.size).toBe(2);
    },
  );

test.serial("a fourth company at the same moment is told the same, and can come back", async () => {
  await using w = await steed({ limits: { concurrent: 1 } });
  const [one, two] = [w.person(), w.person()];
  const go = Promise.withResolvers<void>();
  const sending = Promise.withResolvers<void>();
  const send = w.rpc.server.sendTransaction.bind(w.rpc.server);
  w.rpc.server.sendTransaction = async (tx) => {
    sending.resolve();
    await go.promise;
    return send(tx);
  };
  const first = one.accounts.createPasskey();
  await sending.promise;
  await expect(two.accounts.createPasskey()).rejects.toThrow(PROBLEMS.BUSY);
  go.resolve();
  await first;
  await two.accounts.createPasskey();
  expect([two.device.keys.size, w.rpc.txs.size]).toEqual([1, 2]);
});

test.serial("people who left before Stellar answered take nobody's turn for long", async () => {
  let now = Math.floor(Date.now() / 1000);
  await using w = await steed({ limits: { concurrent: 1 }, now: () => now });
  // Its answer is lost, and its browser never asks again.
  const send = w.rpc.server.sendTransaction.bind(w.rpc.server);
  w.rpc.server.sendTransaction = async (tx) => {
    await send(tx);
    throw Error("Connection lost after submission");
  };
  const [gone, next] = [w.person(), w.person()];
  await expect(gone.accounts.createPasskey()).rejects.toThrow(PROBLEMS.PENDING);
  w.rpc.server.sendTransaction = send;
  await expect(next.accounts.createPasskey()).rejects.toThrow(PROBLEMS.BUSY);
  now += 600;
  await next.accounts.createPasskey();
  expect(w.rpc.txs.size).toBe(2);
});

test.serial(
  "a kept passkey opens nothing without the device, in another browser, or after an hour",
  async () => {
    // A minute behind, so that the session outlives the hour.
    let now = Math.floor(Date.now() / 1000) - 60;
    await using w = await steed({ now: () => now });
    const { device, accounts, tab } = w.person();
    w.world.refuse = new AccountError("BUSY");
    await expect(accounts.createPasskey()).rejects.toThrow(PROBLEMS.BUSY);
    w.world.refuse = null;
    const { payload } = w.world.bodies[0] as { payload: object };
    /** The same request by hand: a challenge, and an answer to it by this device, or by none. */
    async function relay(by: SyntheticAuthenticator, at: typeof tab, challenge?: string) {
      const { challengeId, possession } = await (
        await at.post("challenges", { purpose: "create" })
      ).json();
      const answer = await by.assert({ ...possession, challenge: challenge ?? possession.challenge });
      const response = await at.post("relay", {
        challengeId,
        payload,
        possession: { ...answer, id: device.chosen, rawId: device.chosen },
      });
      return [response.status, (await response.json()).code];
    }
    const thief = new SyntheticAuthenticator();
    await thief.register({ challenge: "AAAA" } as Parameters<typeof thief.register>[0]);
    expect(await relay(thief, tab)).toEqual([403, "SIGN_IN"]);
    // An answer to another challenge, and one that this device gives for a sign-in.
    expect(await relay(device, tab, "AAAA")).toEqual([403, "SIGN_IN"]);
    const other = w.person();
    other.tab.start();
    expect(await relay(device, other.tab)).toEqual([400, "EXPIRED"]);
    now += 3600;
    tab.start();
    expect((await relay(device, tab))[1]).toBe("EXPIRED");
    expect(w.rpc.txs.size).toBe(0);
  },
);

test.serial(
  "a prompt that is closed on the second try, and a refusal for good, end with a new passkey",
  async () => {
    await using w = await steed();
    const { device, accounts } = w.person();
    w.world.refuse = new AccountError("BUSY");
    await expect(accounts.createPasskey()).rejects.toThrow(PROBLEMS.BUSY);
    device.cancel = true;
    await expect(accounts.createPasskey()).rejects.toThrow(PROBLEMS.CANCELLED);
    device.cancel = false;
    // The device may have lost it, so nobody is asked for it for ever.
    await expect(accounts.createPasskey()).rejects.toThrow(PROBLEMS.BUSY);
    expect(device.keys.size).toBe(2);
    w.world.refuse = new AccountError("SCOPE");
    await expect(accounts.createPasskey()).rejects.toThrow(PROBLEMS.SCOPE);
    w.world.refuse = null;
    await accounts.createPasskey();
    expect([device.keys.size, w.rpc.txs.size]).toEqual([3, 1]);
  },
);
