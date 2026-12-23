import { expect, test } from "bun:test";
import {
  type ApprovalIntent,
  assertApproval,
  assertRevocation,
  createSteedAccounts,
  PROBLEMS,
  type StellarWallet,
  walletMessage,
} from "@steed/accounts";
import { hash, Keypair, Networks, StrKey } from "@stellar/stellar-sdk";
import { authHarness, ORIGIN } from "./harness";

function fixture() {
  const key = Keypair.random();
  const owner = key.publicKey();
  const core = StrKey.encodeContract(crypto.getRandomValues(new Uint8Array(32)));
  const current = { address: owner, network: String(Networks.TESTNET), cancel: false, connected: true };
  const wallet: StellarWallet = {
    isConnected: async () => ({ isConnected: current.connected }),
    requestAccess: async () => ({ address: current.address }),
    getNetwork: async () => ({ networkPassphrase: current.network }),
    getAddress: async () => ({ address: current.address }),
    signMessage: async (message) => ({
      signerAddress: owner,
      signedMessage: current.cancel ? null : Buffer.from(key.signMessage(message)).toString("base64"),
    }),
    signAuthEntry: async (preimage) => ({
      signerAddress: owner,
      signedAuthEntry: current.cancel
        ? null
        : Buffer.from(key.sign(hash(Buffer.from(preimage, "base64")))).toString("base64"),
    }),
    disconnect: async () => {
      current.connected = false;
    },
  };
  const profile = authHarness().profile();
  const controller = createSteedAccounts({
    core,
    wallet,
    origin: ORIGIN,
    fetch: profile.fetch,
    latestLedger: async () => 760,
  });
  const intent: ApprovalIntent = {
    core,
    owner,
    expires: Math.floor(Date.now() / 1000) + 300,
    mandateHash: "88".repeat(32),
  };
  return { controller, current, wallet, intent, profile };
}

test("real Stellar signatures bind external login, approval, revocation and disconnect", async () => {
  const { controller, intent, profile, current } = fixture();
  const guest = profile.start();
  const account = await controller.connectVarial();
  expect(account).toEqual({ address: intent.owner, mode: "external", owners: [] });
  expect(profile.session()?.principalId).toEqual(intent.owner);
  expect(profile.session()?.csrfToken).not.toBe(guest.csrfToken);
  const payload = await controller.signIntent(intent);
  expect(assertApproval(intent, payload, 763).credentials.type).toBe("sorobanCredentialsAddress");
  const revoke = { core: intent.core, owner: intent.owner, id: "77".repeat(32) };
  expect(assertRevocation(revoke, await controller.signRevocation(revoke), 763)).toBeDefined();
  await controller.disconnect();
  expect(controller.account).toBeNull();
  expect(current.connected).toBeFalse();
  expect(profile.session()).toBeUndefined();
  await expect(controller.signIntent(intent)).rejects.toThrow(PROBLEMS.SIGN_IN);
});

test("session and Testnet network are rechecked before and after every signing prompt", async () => {
  const { controller, intent, current, profile, wallet } = fixture();
  current.network = Networks.PUBLIC;
  await expect(controller.connectVarial()).rejects.toThrow(PROBLEMS.WRONG_NETWORK);
  current.network = Networks.TESTNET;
  current.cancel = true;
  await expect(controller.connectVarial()).rejects.toThrow(PROBLEMS.CANCELLED);
  current.cancel = false;
  await controller.connectFreighter();
  current.cancel = true;
  await expect(controller.signIntent(intent)).rejects.toThrow(PROBLEMS.CANCELLED);
  expect(controller.account?.address).toBe(intent.owner);
  current.cancel = false;
  await expect(controller.signIntent({ ...intent, core: "wrong" })).rejects.toThrow(PROBLEMS.SCOPE);
  const original = wallet.signAuthEntry;
  wallet.signAuthEntry = async (...args) => {
    const result = await original(...args);
    current.address = Keypair.random().publicKey();
    return result;
  };
  await expect(controller.signIntent(intent)).rejects.toThrow(PROBLEMS.ACCOUNT_CHANGED);
  expect(controller.account).toBeNull();
  expect(profile.session()).toBeUndefined();
});

test("sign-in rejects challenge replay, another guest, wrong origin, expiry, and unsupported passkeys", async () => {
  let now = Math.floor(Date.now() / 1000);
  const { profile } = authHarness({ now: () => now });
  const first = profile();
  const second = profile();
  first.start();
  second.start();
  const key = Keypair.random();
  const address = key.publicKey();
  const body = { purpose: "external", address };
  expect((await first.post("challenges", body, "https://preview.vercel.app")).status).toBe(403);
  const challenge = await (await first.post("challenges", body)).json();
  const message = walletMessage(ORIGIN, address, challenge.nonce, challenge.expires);
  const login = {
    challengeId: challenge.challengeId,
    signature: Buffer.from(key.signMessage(message)).toString("base64"),
  };
  expect((await second.post("verify", login)).ok).toBeFalse();
  expect((await first.post("verify", login)).ok).toBeTrue();
  expect((await first.post("verify", login)).ok).toBeFalse();
  const late = await (await first.post("challenges", body)).json();
  now += 121;
  const expired = await first.post("verify", { ...login, challengeId: late.challengeId });
  expect((await expired.json()).code).toBe("EXPIRED");
  const auth = createSteedAccounts({ origin: ORIGIN, fetch: second.fetch });
  expect(await auth.capabilities()).toMatchObject({
    passkey: false,
    sponsorship: false,
    external: true,
  });
  await expect(auth.createPasskey()).rejects.toThrow(PROBLEMS.UNSUPPORTED);
  await expect(auth.signIn()).rejects.toThrow(PROBLEMS.UNSUPPORTED);
});
