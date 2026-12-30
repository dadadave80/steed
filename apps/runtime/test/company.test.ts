import { expect, spyOn, test } from "bun:test";
import { createSteedAccounts, PROBLEMS } from "@steed/accounts";
import { prepareAccountSchema } from "@steed/auth-service";
import { openStore, publicSponsorship } from "@steed/db";
import { Account, rpc as sdkRpc } from "@stellar/stellar-sdk";
import { SQL } from "bun";
import { SyntheticAuthenticator } from "../../../packages/auth-service/test/authenticator";
import { simulatedRpc } from "../../../packages/auth-service/test/simulated-rpc";
import { buildRelease, NETWORK_ID } from "../../../packages/provision/src/release";
import { browser, origin } from "../../api/test/browser";
import * as guard from "../src/guard";
import { testnetRuntime } from "../src/live";

/** The hosted API as it runs, with its own sender and limits. Stellar is in memory, and the old demos' contracts are gone. */
async function site({ writing = true } = {}) {
  const release = buildRelease(
    {
      version: 1,
      networkId: NETWORK_ID,
      seed: "ab".repeat(32),
      coreHash: "01".repeat(32),
      verifierHash: "02".repeat(32),
    },
    50,
  );
  const payer = release.accounts.passkeyPayer;
  const databaseKey = crypto.getRandomValues(new Uint8Array(32));
  const store = await openStore({
    sqlitePath: ":memory:",
    network: "testnet",
    epoch: release.deployment.epoch,
    encryptionKey: databaseKey,
    sponsorship: { ...publicSponsorship, epochXlm: 100 },
  });
  const accounts = new SQL("sqlite://:memory:");
  await prepareAccountSchema(accounts);
  const stellar = simulatedRpc(payer);
  const old = { checks: 0 };
  const spies = [
    spyOn(guard, "healthGuard").mockReturnValue(async () => {
      old.checks++;
      throw Error("The old contracts are not there any more");
    }),
    spyOn(guard, "sendDelivery").mockReturnValue(async () => {}),
    spyOn(sdkRpc.Server.prototype, "getAccount").mockImplementation(
      async () => new Account(payer.publicKey(), String(stellar.state.ledger)),
    ),
    spyOn(sdkRpc.Server.prototype, "sendTransaction").mockImplementation((tx) =>
      stellar.server.sendTransaction(tx),
    ),
  ];
  const { app } = testnetRuntime(
    {
      role: "api",
      hosted: true,
      port: 8080,
      origin,
      writing,
      workerUrl: new URL("https://worker.example"),
      databaseKey,
      deliveryKey: crypto.getRandomValues(new Uint8Array(32)),
    },
    release,
    store,
    accounts,
  );
  return {
    app,
    store,
    accounts,
    stellar,
    old,
    /** A person in a browser of their own, behind this network address. */
    person(from?: string) {
      const device = new SyntheticAuthenticator();
      const tab = browser(app);
      const steed = createSteedAccounts({
        origin,
        passkeys: device,
        fetch: async (url, init) => {
          const headers = {
            "x-csrf-token": new Headers(init.headers).get("x-csrf-token") ?? "",
            ...(from ? { "x-forwarded-for": from } : {}),
          };
          const path = url.slice(`${origin}/api/v1`.length);
          const data = init.body ? JSON.parse(String(init.body)) : undefined;
          const r = await tab.send(init.method as "GET", path, data, 9, headers);
          return new Response(r.text || null, { status: r.status });
        },
      });
      return { device, steed };
    },
    async [Symbol.asyncDispose]() {
      for (const spy of spies) spy.mockRestore();
      stellar.stop();
      await accounts.close();
      await store.close();
    },
  };
}

test.serial(
  "a company is made when the old demos' budget is spent and their contracts are gone",
  async () => {
    await using w = await site();
    const { actor } = await w.store.createSession();
    await w.store.enqueue(actor, {
      kind: "start",
      input: { kind: "mission" },
      key: crypto.randomUUID(),
    });
    expect(await w.store.health()).toEqual({ available: true, paused: true });
    const { steed, device } = w.person("203.0.113.9");
    expect((await steed.capabilities()).sponsorship).toBe(true);
    const { address } = await steed.createPasskey();
    expect(steed.owner).toMatchObject({ address, credentialId: device.chosen });
    await steed.addBackup({ acceptFullOwnership: true });
    expect(w.stellar.txs.size).toBe(2);
    expect(w.old.checks).toBe(0);
  },
);

test.serial("with writes switched off nobody makes a company", async () => {
  await using w = await site({ writing: false });
  const { steed, device } = w.person();
  await expect(steed.createPasskey()).rejects.toThrow(PROBLEMS.UNAVAILABLE);
  expect([device.keys.size, w.stellar.txs.size]).toEqual([0, 0]);
  // Also for a visitor whose session is older than the switch.
  const { token } = await w.store.createSession();
  const r = await w.app.request("/api/v1/auth/capabilities", {
    headers: { origin, cookie: `steed_testnet=${token}` },
  });
  expect(await r.json()).toMatchObject({ sponsorship: false });
});

test.serial("one network address makes 12 companies a day, and its address is not kept", async () => {
  await using w = await site();
  const from = "203.0.113.9";
  await w.person(from).steed.createPasskey();
  const [row] = await w.accounts`SELECT bucket, spent FROM steed_auth_limits WHERE bucket LIKE 'net|%'`;
  expect(row.spent).toBe(1);
  expect(row.bucket).toMatch(/^net\|[\w-]{43}$/);
  await w.accounts`UPDATE steed_auth_limits SET spent = 11 WHERE bucket = ${row.bucket}`;
  // What a proxy adds behind the first address changes nothing.
  await w.person(`${from}, 10.0.0.1`).steed.createPasskey();
  const late = w.person(from);
  await expect(late.steed.createPasskey()).rejects.toThrow(PROBLEMS.DISABLED);
  expect(late.device.keys.size).toBe(0);
  await w.person("203.0.113.10").steed.createPasskey();
  expect(w.stellar.txs.size).toBe(3);
});

test.serial("two people make a company at the same moment, and both have one", async () => {
  await using w = await site();
  const slow = Promise.withResolvers<void>();
  const sending = Promise.withResolvers<void>();
  const send = w.stellar.server.sendTransaction.bind(w.stellar.server);
  w.stellar.server.sendTransaction = async (tx) => {
    sending.resolve();
    await slow.promise;
    return send(tx);
  };
  const [one, two] = [w.person(), w.person()];
  const first = one.steed.createPasskey();
  await sending.promise;
  const second = two.steed.createPasskey();
  await Bun.sleep(700);
  expect([two.device.keys.size, w.stellar.txs.size]).toEqual([1, 0]);
  slow.resolve();
  const made = await Promise.all([first, second]);
  expect(new Set(made.map((m) => m.address)).size).toBe(2);
  expect([one.device.keys.size, two.device.keys.size, w.stellar.txs.size]).toEqual([1, 1, 2]);
});
