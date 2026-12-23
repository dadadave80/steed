import { expect, test } from "bun:test";
import { createSteedAccounts, PROBLEMS } from "@steed/accounts";
import { StrKey } from "@stellar/stellar-sdk";
import { SQL } from "bun";
import { AccountStore } from "../src";
import { SyntheticAuthenticator } from "./authenticator";
import { authHarness, ORIGIN } from "./harness";
import { simulatedRpc } from "./simulated-rpc";

async function setup() {
  const rpc = simulatedRpc();
  const db = new SQL("sqlite://:memory:");
  const store = new AccountStore(db, `${ORIGIN}|testnet|1`);
  const { profile } = authHarness({ sponsor: rpc.sponsor, store });
  function open(keys = new SyntheticAuthenticator()) {
    const session = profile();
    const controller = createSteedAccounts({ origin: ORIGIN, passkeys: keys, fetch: session.fetch });
    return { session, controller, keys };
  }
  async function cleanup() {
    rpc.stop();
    await db.close();
  }
  try {
    const current = open();
    const { address } = await current.controller.createPasskey();
    const primary = current.keys.isolated(current.keys.chosen);
    await current.controller.addBackup({ acceptFullOwnership: true });
    const backup = current.keys.isolated(current.keys.chosen);
    return { address, current, primary, backup, store, rpc, open, [Symbol.asyncDispose]: cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

test.serial(
  "T14 · an explicit address recovers an independent backup when discovery fails",
  async () => {
    await using fixture = await setup();
    const { open, backup, store, address, current, rpc } = fixture;
    const { controller, session } = open(backup);
    let attempts = 0;
    store.find = async () => {
      attempts++;
      throw Error("Credential discovery unavailable");
    };
    await expect(controller.signIn()).rejects.toThrow(PROBLEMS.UNAVAILABLE);
    expect(session.session()?.principalId).toBeNull();
    const lookedUp: string[] = [];
    const read = store.owners.bind(store);
    store.owners = async (target) => {
      lookedUp.push(target);
      return read(target);
    };
    const account = await controller.signIn({ address });
    expect(account).toMatchObject({ address, mode: "passkey", ruleId: 1 });
    expect(session.session()?.principalId).toBe(address);
    expect(session.session()?.workspaceId).toBe(current.session.session()?.workspaceId);
    expect(lookedUp).toEqual([address, address]);
    expect(attempts).toBe(1);
    expect(rpc.txs.size).toBe(2);
  },
);

test.serial(
  "T14 · account lookup discloses no credential IDs and rejects another session or replay",
  async () => {
    await using fixture = await setup();
    const { address, store, backup, open } = fixture;
    const first = open().session;
    const second = open().session;
    first.start();
    second.start();
    const request = (address: string) => first.post("challenges", { purpose: "login", address });
    expect((await request("not-an-address")).status).toBe(400);
    const unknown = StrKey.encodeContract(crypto.getRandomValues(new Uint8Array(32)));
    const read = store.owners.bind(store);
    const lookedUp: string[] = [];
    store.owners = async (target) => {
      lookedUp.push(target);
      return read(target);
    };
    for (const target of [address, unknown]) {
      const challenge = await (await request(target)).json();
      expect(challenge.purpose).toBe("login");
      expect(challenge.authentication.allowCredentials ?? []).toEqual([]);
      expect(JSON.stringify(challenge)).not.toContain(backup.chosen);
      expect(JSON.stringify(challenge)).not.toContain(target);
    }
    const challenge = await (await request(unknown)).json();
    const reply = {
      challengeId: challenge.challengeId,
      assertion: await backup.assert(challenge.authentication),
    };
    expect(await (await second.post("verify", reply)).json()).toEqual({ code: "EXPIRED" });
    expect(lookedUp).toEqual([]);
    expect(await (await first.post("verify", reply)).json()).toEqual({ code: "SIGN_IN" });
    expect(await (await first.post("verify", reply)).json()).toEqual({ code: "EXPIRED" });
    expect(lookedUp).toEqual([unknown]);
    expect(first.session()?.principalId).toBeNull();
    expect(second.session()?.principalId).toBeNull();
  },
);

test.serial(
  "T14 · supplied address still requires the exact rule, fresh UV and current ledger owner",
  async () => {
    await using fixture = await setup();
    const { address, open, primary, current, rpc } = fixture;
    const { session, controller } = open(primary);
    await expect(controller.signIn({ address, ruleId: 1 })).rejects.toThrow(PROBLEMS.SIGN_IN);
    primary.rpId = "other.test";
    await expect(controller.signIn({ address })).rejects.toThrow(PROBLEMS.SIGN_IN);
    primary.rpId = "localhost";
    primary.flags = 1;
    await expect(controller.signIn({ address })).rejects.toThrow(PROBLEMS.SIGN_IN);
    primary.flags = 5;
    const old = rpc.rules.get(0)!;
    rpc.rules.delete(0);
    await expect(controller.signIn({ address })).rejects.toThrow(PROBLEMS.REVOKED);
    rpc.rules.set(0, old);
    await current.controller.revokePasskey(0);
    await expect(controller.signIn({ address })).rejects.toThrow(PROBLEMS.SIGN_IN);
    expect(session.session()?.principalId).toBeNull();
    expect(controller.account).toBeNull();
    expect(current.controller.account?.address).toBe(address);
  },
);

test.serial(
  "T14 · missing authoritative data cannot fall through to another lookup or upgrade a guest",
  async () => {
    await using fixture = await setup();
    const { open, backup, store, address } = fixture;
    const { session, controller } = open(backup);
    const before = session.start();
    let discovery = 0;
    const find = store.find.bind(store);
    store.find = async (credential) => {
      discovery++;
      return find(credential);
    };
    const read = store.owners.bind(store);
    store.owners = async () => {
      throw Error("Owner store offline");
    };
    await expect(controller.signIn({ address })).rejects.toThrow(PROBLEMS.UNAVAILABLE);
    expect(discovery).toBe(0);
    let reads = 0;
    store.owners = async (target) => (++reads === 1 ? read(target) : []);
    await expect(controller.signIn({ address })).rejects.toThrow(PROBLEMS.REVOKED);
    expect(session.session()).toEqual(before);
    expect(controller.account).toBeNull();
    store.owners = read;
    expect((await controller.signIn()).address).toBe(address);
    expect(discovery).toBe(1);
  },
);
