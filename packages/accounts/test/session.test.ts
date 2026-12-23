import { expect, test } from "bun:test";
import { Keypair, Networks, StrKey } from "@stellar/stellar-sdk";
import { SyntheticAuthenticator } from "../../auth-service/test/authenticator";
import { authHarness, ORIGIN } from "../../auth-service/test/harness";
import { simulatedRpc } from "../../auth-service/test/simulated-rpc";
import { createSteedAccounts, PROBLEMS, type StellarWallet } from "../src";

function fixture() {
  const key = Keypair.random();
  const address = key.publicKey();
  const core = StrKey.encodeContract(crypto.getRandomValues(new Uint8Array(32)));
  const profile = authHarness().profile();
  const calls = { access: 0, login: 0, signing: 0 };
  const wallet: StellarWallet = {
    isConnected: async () => ({ isConnected: true }),
    getNetwork: async () => ({ networkPassphrase: Networks.TESTNET }),
    getAddress: async () => ({ address }),
    requestAccess: async () => {
      calls.access++;
      return { address };
    },
    signMessage: async (message) => {
      calls.login++;
      return { signedMessage: key.signMessage(message), signerAddress: address };
    },
    signAuthEntry: async () => {
      calls.signing++;
      throw Error("Unexpected authorization");
    },
    disconnect: async () => {},
  };
  const controller = createSteedAccounts({
    wallet,
    core,
    origin: ORIGIN,
    fetch: profile.fetch,
    latestLedger: async () => 730,
  });
  const revoke = () => controller.signRevocation({ core, owner: address, id: "11".repeat(32) });
  return { controller, wallet, calls, address, profile, revoke };
}

test("checking a wallet is prompt-free and reconnect must match a restored session", async () => {
  const { controller, calls, address, profile } = fixture();
  await controller.checkWallet();
  expect(calls.access).toBe(0);
  await expect(controller.connectVarial(Keypair.random().publicKey())).rejects.toThrow(
    PROBLEMS.ACCOUNT_CHANGED,
  );
  expect(calls).toEqual({ access: 1, login: 0, signing: 0 });
  expect(profile.session()).toBeUndefined();
  await controller.connectVarial(address);
  await controller.checkWallet();
  await controller.checkWallet();
  expect(controller.account?.address).toBe(address);
  expect(calls).toEqual({ access: 2, login: 1, signing: 0 });
});

test("wallet identity, lock, sign-out and network changes clear the signer and its session", async () => {
  for (const change of ["identity", "locked", "disconnected", "network"]) {
    const { controller, calls, profile, wallet, revoke } = fixture();
    await controller.connectVarial();
    if (change === "identity")
      wallet.getAddress = async () => ({ address: Keypair.random().publicKey() });
    if (change === "locked") wallet.getAddress = async () => ({ address: "" });
    if (change === "disconnected") wallet.isConnected = async () => ({ isConnected: false });
    if (change === "network") wallet.getNetwork = async () => ({ networkPassphrase: Networks.PUBLIC });
    await expect(controller.checkWallet()).rejects.toThrow(
      change === "network" ? PROBLEMS.WRONG_NETWORK : PROBLEMS.ACCOUNT_CHANGED,
    );
    expect(controller.account).toBeNull();
    expect(profile.session()).toBeUndefined();
    await controller.checkWallet();
    await expect(revoke()).rejects.toThrow(PROBLEMS.SIGN_IN);
    expect(calls).toEqual({ access: 1, login: 1, signing: 0 });
  }
});

test("temporary extension errors block signing without cancelling a verified session", async () => {
  const { controller, wallet, profile, calls, address, revoke } = fixture();
  const healthy = { ...wallet };
  await controller.connectVarial();
  for (const change of ["extension", "address", "network", "unavailable"]) {
    if (change === "extension")
      wallet.isConnected = async () => ({ isConnected: false, error: "timeout" });
    if (change === "address") wallet.getAddress = async () => ({ address: "", error: "timeout" });
    if (change === "network")
      wallet.getNetwork = async () => ({ networkPassphrase: "", error: "timeout" });
    if (change === "unavailable") wallet.getNetwork = async () => ({ networkPassphrase: "" });
    await expect(controller.checkWallet()).rejects.toThrow(PROBLEMS.WALLET_UNAVAILABLE);
    await expect(revoke()).rejects.toThrow(PROBLEMS.WALLET_UNAVAILABLE);
    expect(profile.session()?.principalId).toBe(address);
    expect(controller.account?.address).toBe(address);
    Object.assign(wallet, healthy);
    await controller.checkWallet();
  }
  expect(calls).toEqual({ access: 1, login: 1, signing: 0 });
});

test.serial("confirmed Testnet changes remain visible after a cancelled follow-up prompt", async () => {
  const rpc = simulatedRpc();
  try {
    const session = authHarness({ sponsor: rpc.sponsor }).profile();
    const keys = new SyntheticAuthenticator();
    const controller = createSteedAccounts({
      origin: ORIGIN,
      passkeys: keys,
      fetch: async (url, init) => {
        const response = await session.fetch(url, init);
        if (url.endsWith("/auth/relay") && response.ok) keys.cancel = true;
        return response;
      },
    });
    await expect(controller.createPasskey()).rejects.toThrow(PROBLEMS.CANCELLED);
    expect(controller.confirmedChange).toEqual({ type: "create", ruleId: 0 });
    keys.cancel = false;
    const initial = await controller.signIn();
    expect(controller.confirmedChange).toBeUndefined();
    const add = () => controller.addBackup({ acceptFullOwnership: true });
    keys.cancel = true;
    await expect(add()).rejects.toThrow(PROBLEMS.CANCELLED);
    expect(controller.confirmedChange).toBeUndefined();
    expect(controller.account).toEqual(initial);
    keys.cancel = false;
    await expect(add()).rejects.toThrow(PROBLEMS.CANCELLED);
    expect(controller.confirmedChange).toEqual({ type: "add", ruleId: 1 });
    expect(controller.account).toBeNull();
    keys.cancel = false;
    expect((await controller.signIn()).ruleId).toBe(1);
    await expect(controller.revokePasskey(0)).rejects.toThrow(PROBLEMS.CANCELLED);
    expect(controller.confirmedChange).toEqual({ type: "remove", ruleId: 0 });
    expect([...rpc.rules.keys()]).toEqual([1]);
    keys.cancel = false;
    expect((await controller.signIn()).address).toBe(initial.address);
  } finally {
    rpc.stop();
  }
});
