import { expect, test } from "bun:test";
import { hash, Keypair, Networks, StrKey } from "@stellar/stellar-sdk";
import { SyntheticAuthenticator } from "../../auth-service/test/authenticator";
import { authHarness, ORIGIN } from "../../auth-service/test/harness";
import { simulatedRpc } from "../../auth-service/test/simulated-rpc";
import {
  type AccountOptions,
  type AccountStep,
  createSteedAccounts,
  PROBLEMS,
  type StellarWallet,
} from "../src";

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
  return { controller, wallet, calls, address, profile, revoke, key };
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

test.serial(
  "each enrollment and removal prompt names the key the authenticator actually uses",
  async () => {
    const rpc = simulatedRpc();
    try {
      const profile = authHarness({ sponsor: rpc.sponsor }).profile();
      const keys = new SyntheticAuthenticator();
      const { register, assert } = keys;
      const ids: string[] = [];
      const prompts: string[] = [];
      let step: AccountStep | undefined;
      keys.register = async (options) => {
        const registration = await register(options);
        ids.push(registration.id);
        prompts.push(`${step} ${ids.indexOf(registration.id)}`);
        return registration;
      };
      keys.assert = async (options) => {
        const assertion = await assert(options);
        // Initial deployment may require more than one signature by the new key.
        const current = `${step} ${ids.indexOf(assertion.id)}`;
        if (current !== prompts.at(-1)) prompts.push(current);
        return assertion;
      };
      const controller = createSteedAccounts({
        origin: ORIGIN,
        passkeys: keys,
        fetch: profile.fetch,
        onStep: (phase) => {
          step = phase;
        },
      });
      const consent = { acceptFullOwnership: true } as const;
      await controller.createPasskey();
      expect(prompts.splice(0)).toEqual(["enroll 0", "verify-new 0", "sign-in-new 0"]);
      await controller.addBackup(consent);
      expect(prompts.splice(0)).toEqual(["enroll 1", "verify-new 1", "approve-add 0", "sign-in-new 1"]);
      await controller.replacePasskey(0, consent);
      expect(prompts.splice(0)).toEqual([
        "enroll 2",
        "verify-new 2",
        "approve-add 1",
        "sign-in-new 2",
        "revoke-replaced 2",
        "sign-in-remaining 2",
      ]);
      await controller.revokePasskey(1);
      expect(prompts).toEqual(["revoke 2", "sign-in-remaining 2"]);
    } finally {
      rpc.stop();
    }
  },
);

test.serial("confirmed Testnet changes remain visible after a cancelled follow-up prompt", async () => {
  const rpc = simulatedRpc();
  try {
    const session = authHarness({ sponsor: rpc.sponsor }).profile();
    const keys = new SyntheticAuthenticator();
    const events: string[] = [];
    const controller = createSteedAccounts({
      origin: ORIGIN,
      passkeys: keys,
      onSession(session) {
        if (!session) events.push("forget");
      },
      onStep(step) {
        if (step === "sign-in") events.push("prompt");
      },
      fetch: async (url, init) => {
        const response = await session.fetch(url, init);
        if (url.endsWith("/auth/relay") && response.ok) {
          events.push("commit");
          keys.cancel = true;
        }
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
    events.length = 0;
    await expect(add()).rejects.toThrow(PROBLEMS.CANCELLED);
    expect(events).toEqual(["commit", "forget", "prompt"]);
    expect(controller.confirmedChange).toEqual({ type: "add", ruleId: 1 });
    expect(controller.account).toBeNull();
    keys.cancel = false;
    expect((await controller.signIn()).ruleId).toBe(1);
    events.length = 0;
    await expect(controller.revokePasskey(0)).rejects.toThrow(PROBLEMS.CANCELLED);
    expect(events).toEqual(["commit", "forget", "prompt"]);
    expect(controller.confirmedChange).toEqual({ type: "remove", ruleId: 0 });
    expect([...rpc.rules.keys()]).toEqual([1]);
    keys.cancel = false;
    expect((await controller.signIn()).address).toBe(initial.address);
  } finally {
    rpc.stop();
  }
});

for (const sameOwner of [false, true]) {
  test(
    "a signed action interrupted by a new " +
      (sameOwner ? "same-owner" : "different-owner") +
      " session leaves the replacement intact",
    async () => {
      const { profile, controller, wallet, address, key, revoke } = fixture();
      let disconnected = 0;
      wallet.disconnect = async () => {
        disconnected++;
      };
      await controller.connectVarial();
      const original = profile.session()!;
      const other = createSteedAccounts({
        origin: ORIGIN,
        wallet: sameOwner ? wallet : fixture().wallet,
        fetch: profile.fetch,
      });
      wallet.signAuthEntry = async (preimage) => {
        await other.connectVarial();
        return {
          signerAddress: address,
          signedAuthEntry: Buffer.from(key.sign(hash(Buffer.from(preimage, "base64")))).toString(
            "base64",
          ),
        };
      };
      await expect(revoke()).rejects.toThrow(PROBLEMS.SIGN_IN);
      expect(controller.account).toBeNull();
      expect(profile.session()?.principalId).toBe(other.account!.address);
      expect(profile.session()?.csrfToken).not.toBe(original.csrfToken);
      if (sameOwner) expect(profile.session()?.workspaceId).toBe(original.workspaceId);
      expect(disconnected).toBe(0);
      await other.disconnect();
      expect(profile.session()).toBeUndefined();
    },
  );
}

test("disconnect from a stale tab drops only the stale signer", async () => {
  const { profile, controller, wallet } = fixture();
  let disconnected = 0;
  wallet.disconnect = async () => {
    disconnected++;
  };
  await controller.connectVarial();
  const second = createSteedAccounts({ origin: ORIGIN, wallet, fetch: profile.fetch });
  await second.connectVarial();
  const next = profile.session()!;
  await controller.disconnect();
  expect(controller.account).toBeNull();
  expect(disconnected).toBe(0);
  expect(profile.session()).toEqual(next);
  await second.disconnect();
  expect(disconnected).toBe(1);
  expect(profile.session()).toBeUndefined();
});

test.serial(
  "reload recovers only a scoped ID and never retries the signed passkey request",
  async () => {
    const rpc = simulatedRpc();
    try {
      let now = Math.floor(Date.now() / 1000);
      const { profile } = authHarness({ sponsor: rpc.sponsor, now: () => now });
      const browser = profile();
      const other = profile().start();
      const core = StrKey.encodeContract(crypto.getRandomValues(new Uint8Array(32)));
      const passkeys = new SyntheticAuthenticator();
      let saved: { id: string; workspace: string; principal: string | null } | undefined;
      const recovery: NonNullable<AccountOptions["recovery"]> = {
        read: ({ workspaceId, principalId }) =>
          saved?.workspace === workspaceId && saved.principal === principalId ? saved.id : null,
        save(scope, id) {
          expect(Object.keys(scope).sort()).toEqual(["principalId", "workspaceId"]);
          saved = { id, workspace: scope.workspaceId, principal: scope.principalId };
        },
        clear(scope, id) {
          if (recovery.read(scope) === id) saved = undefined;
        },
      };
      let requests = 0;
      let relays = 0;
      let checks = 0;
      let wrongResult = true;
      let switched = false;
      const reload = () =>
        createSteedAccounts({
          origin: ORIGIN,
          core,
          passkeys,
          recovery,
          fetch: async (url, init) => {
            requests++;
            if (switched && url.endsWith("/guest-sessions")) return Response.json(other);
            if (url.endsWith("/auth/relay")) {
              relays++;
              expect(saved?.id).toBe(JSON.parse(String(init.body)).challengeId);
              if (relays < 3) await browser.fetch(url, init);
              throw Error("Reloaded before receiving a reply");
            }
            const result = await browser.fetch(url, init);
            if (url.endsWith("/auth/reconcile")) {
              checks++;
              expect(JSON.parse(String(init.body))).toEqual({ operationId: saved!.id });
              if (wrongResult) {
                const actual = await result.json();
                return Response.json({
                  ...actual,
                  type: actual.type === "create" ? "remove" : "create",
                });
              }
            }
            return result;
          },
        });
      const setup = reload();
      await expect(setup.createPasskey()).rejects.toThrow(PROBLEMS.PENDING);
      const guest = browser.session()!;
      const guestRequests = requests;
      const second = reload();
      expect(second.restorePending(other)).toBeNull();
      expect(second.restorePending(guest)).toBe(setup.pendingOperationId);
      expect(second.account).toBeNull();
      expect(requests).toBe(guestRequests);
      await expect(second.createPasskey()).rejects.toThrow(PROBLEMS.PENDING);
      switched = true;
      await expect(second.reconcile()).rejects.toThrow(PROBLEMS.SIGN_IN);
      expect(checks).toBe(0);
      expect(saved!.id).toBe(setup.pendingOperationId!);
      switched = false;
      await expect(second.reconcile()).rejects.toThrow(PROBLEMS.SCOPE);
      expect(second.pendingOperationId).toBe(saved!.id);
      wrongResult = false;
      expect((await second.reconcile()).type).toBe("create");
      expect(saved).toBeUndefined();
      expect(second.account).toBeNull();
      const { address } = await second.signIn();
      await expect(second.addBackup({ acceptFullOwnership: true })).rejects.toThrow(PROBLEMS.PENDING);
      expect(browser.session()).toBeUndefined();
      const third = reload();
      expect(third.restorePending(guest)).toBeNull();
      expect((await third.signIn()).address).toBe(address);
      await expect(third.signRevocation({ core, owner: address, id: "1".repeat(64) })).rejects.toThrow(
        PROBLEMS.PENDING,
      );
      expect(third.restorePending(browser.session()!)).toBe(second.pendingOperationId);
      expect(checks).toBe(2);
      wrongResult = true;
      await expect(third.reconcile()).rejects.toThrow(PROBLEMS.SCOPE);
      expect(saved!.id).toBe(second.pendingOperationId!);
      wrongResult = false;
      expect(await third.reconcile()).toMatchObject({ type: "add", address, ruleId: 1 });
      expect(saved).toBeUndefined();

      await expect(third.revokePasskey(0)).rejects.toThrow(PROBLEMS.PENDING);
      const fourth = reload();
      expect(fourth.restorePending(browser.session()!)).toBe(third.pendingOperationId);
      await expect(fourth.reconcile()).rejects.toThrow(PROBLEMS.SIGN_IN);
      expect(checks).toBe(4);
      await fourth.signIn();
      await expect(fourth.reconcile()).rejects.toThrow(PROBLEMS.PENDING);
      expect(saved!.id).toBe(third.pendingOperationId!);
      now += 120;
      await expect(fourth.reconcile()).rejects.toThrow(PROBLEMS.UNSUBMITTED);
      expect(saved).toBeUndefined();
      expect(fourth.pendingOperationId).toBeNull();
      expect(fourth.account?.owners).toHaveLength(2);
      expect(relays).toBe(3);
      expect(rpc.txs.size).toBe(2);
      expect(checks).toBe(6);
    } finally {
      rpc.stop();
    }
  },
);

test.serial(
  "lost add and remove replies recover only on the original account without resubmission",
  async () => {
    const rpc = simulatedRpc();
    try {
      const profile = authHarness({ sponsor: rpc.sponsor }).profile();
      const passkeys = new SyntheticAuthenticator();
      let drop = false;
      let relays = 0;
      let checks = 0;
      const loginAddresses: string[] = [];
      const controller = createSteedAccounts({
        origin: ORIGIN,
        passkeys,
        fetch: async (url, init) => {
          if (url.endsWith("/auth/challenges")) {
            const body = JSON.parse(String(init.body));
            if (body.purpose === "login") loginAddresses.push(body.address);
          }
          if (url.endsWith("/auth/reconcile")) checks++;
          const response = await profile.fetch(url, init);
          if (url.endsWith("/auth/relay")) {
            relays++;
            if (drop && response.ok) throw Error("Lost reply after commit");
          }
          return response;
        },
      });
      const { address } = await controller.createPasskey();
      const initial = passkeys.chosen;
      const workspace = profile.session()!.workspaceId;
      const consent = { acceptFullOwnership: true } as const;
      drop = true;
      await expect(controller.addBackup(consent)).rejects.toThrow(PROBLEMS.PENDING);
      const operation = controller.pendingOperationId!;
      expect(operation).toBeTruthy();
      expect(controller.pendingOwnerAddress).toBe(address);
      expect(profile.session()).toBeUndefined();
      await expect(
        controller.signIn({ address: StrKey.encodeContract(new Uint8Array(32)) }),
      ).rejects.toThrow(PROBLEMS.SCOPE);
      await expect(controller.reconcile(crypto.randomUUID())).rejects.toThrow(PROBLEMS.SCOPE);
      await expect(controller.addBackup(consent)).rejects.toThrow(PROBLEMS.PENDING);
      await expect(controller.createPasskey()).rejects.toThrow(PROBLEMS.PENDING);
      await expect(controller.replacePasskey(0, consent)).rejects.toThrow(PROBLEMS.PENDING);
      await expect(controller.revokePasskey(0)).rejects.toThrow(PROBLEMS.PENDING);
      await expect(controller.connectVarial()).rejects.toThrow(PROBLEMS.PENDING);
      await expect(
        controller.signRevocation({ core: address, owner: address, id: "a".repeat(64) }),
      ).rejects.toThrow(PROBLEMS.PENDING);
      await expect(controller.reconcile()).rejects.toThrow(PROBLEMS.SIGN_IN);
      expect(controller.pendingOperationId).toBe(operation);
      expect(checks).toBe(0);
      const other = createSteedAccounts({
        origin: ORIGIN,
        wallet: fixture().wallet,
        fetch: profile.fetch,
      });
      await other.connectVarial();
      const foreign = profile.session();
      await expect(controller.signIn()).rejects.toThrow(PROBLEMS.SIGN_IN);
      await controller.disconnect();
      expect(profile.session()).toEqual(foreign);
      expect(controller.pendingOperationId).toBe(operation);
      await other.disconnect();
      passkeys.cancel = true;
      await expect(controller.signIn()).rejects.toThrow(PROBLEMS.CANCELLED);
      expect(controller.pendingOperationId).toBe(operation);
      passkeys.cancel = false;
      const backup = passkeys.chosen;
      expect((await controller.signIn()).ruleId).toBe(1);
      expect(profile.session()?.workspaceId).toBe(workspace);
      // Another tab rotates the cookie between recovery and the pending check.
      await other.connectVarial();
      const replacement = profile.session();
      await expect(controller.reconcile()).rejects.toThrow(PROBLEMS.SIGN_IN);
      expect(controller.pendingOperationId).toBe(operation);
      expect(profile.session()).toEqual(replacement);
      expect(checks).toBe(0);
      await other.disconnect();
      await controller.signIn();
      await expect(controller.revokePasskey(0)).rejects.toThrow(PROBLEMS.PENDING);
      expect(await controller.reconcile()).toMatchObject({
        operationId: operation,
        address,
        type: "add",
        ruleId: 1,
      });
      expect(controller.pendingOperationId).toBeNull();
      expect(controller.account?.address).toBe(address);
      expect(controller.account?.owners).toHaveLength(2);
      expect(relays).toBe(2);
      expect(checks).toBe(1);

      await expect(controller.revokePasskey(0)).rejects.toThrow(PROBLEMS.PENDING);
      const removal = controller.pendingOperationId;
      expect(removal).not.toBe(operation);
      expect(profile.session()).toBeUndefined();
      passkeys.chosen = initial;
      await expect(controller.signIn()).rejects.toThrow(PROBLEMS.SIGN_IN);
      expect(controller.pendingOperationId).toBe(removal);
      passkeys.chosen = backup;
      await controller.signIn();
      expect(await controller.reconcile()).toMatchObject({
        operationId: removal,
        address,
        type: "remove",
        ruleId: 0,
      });
      expect(controller.pendingOperationId).toBeNull();
      expect(controller.account?.owners).toEqual([{ ruleId: 1, role: "backup", verified: true }]);
      expect(loginAddresses.every((a) => a === address)).toBeTrue();
      expect(profile.session()?.workspaceId).toBe(workspace);
      expect(checks).toBe(2);
      expect(relays).toBe(3);
      expect(rpc.txs.size).toBe(3);
    } finally {
      rpc.stop();
    }
  },
);

test.serial(
  "a delayed add closes the old session on reconciliation and accepts a fresh owner login",
  async () => {
    const rpc = simulatedRpc();
    try {
      const profile = authHarness({ sponsor: rpc.sponsor }).profile();
      const passkeys = new SyntheticAuthenticator();
      const controller = createSteedAccounts({ origin: ORIGIN, passkeys, fetch: profile.fetch });
      const { address } = await controller.createPasskey();
      rpc.state.delayed = true;
      await expect(controller.addBackup({ acceptFullOwnership: true })).rejects.toThrow(
        PROBLEMS.PENDING,
      );
      expect(profile.session()?.principalId).toBe(address);
      await expect(controller.reconcile()).rejects.toThrow(PROBLEMS.PENDING);
      rpc.state.delayed = false;
      expect(await controller.reconcile()).toMatchObject({ address, type: "add", ruleId: 1 });
      expect(controller.pendingOperationId).toBeNull();
      expect(controller.account).toBeNull();
      expect(profile.session()).toBeUndefined();
      expect(await controller.signIn({ address })).toMatchObject({ address, ruleId: 1 });
      expect(rpc.txs.size).toBe(2);
    } finally {
      rpc.stop();
    }
  },
);

/** A device that keeps what it was asked at each registration, and refuses one that asks for a secret answer. */
function asking(refusal?: () => Error) {
  const keys = new SyntheticAuthenticator();
  const { register, assert } = keys;
  const asked: (object | undefined)[] = [];
  const signed: (object | undefined)[] = [];
  keys.register = async (options) => {
    asked.push(options.extensions);
    if (refusal && options.extensions && "prf" in options.extensions) throw refusal();
    const made = await register(options);
    return { ...made, clientExtensionResults: { credProps: { rk: true }, prf: { enabled: true } } };
  };
  keys.assert = (options) => {
    signed.push(options.extensions);
    return assert(options);
  };
  return { keys, asked, signed };
}
const withSteed = async (
  work: (
    steed: (keys: SyntheticAuthenticator) => ReturnType<typeof createSteedAccounts>,
  ) => Promise<void>,
) => {
  const rpc = simulatedRpc();
  try {
    const harness = authHarness({ sponsor: rpc.sponsor });
    // Every press has a controller of its own, as on the page.
    await work((passkeys) =>
      createSteedAccounts({ origin: ORIGIN, passkeys, fetch: harness.profile().fetch }),
    );
  } finally {
    rpc.stop();
  }
};
const codeOf = (work: Promise<unknown>) =>
  work.then(
    () => "made",
    (error) => error.code,
  );

test.serial(
  "a new passkey is asked for a secret answer of its own, and a sign-in never is",
  async () => {
    await withSteed(async (steed) => {
      const { keys, asked, signed } = asking();
      const controller = steed(keys);
      await controller.createPasskey();
      await controller.addBackup({ acceptFullOwnership: true });
      expect(asked).toHaveLength(2);
      // What the server asked for stays, and the request holds no words to answer.
      for (const extensions of asked) expect(extensions).toEqual({ credProps: true, prf: {} });
      expect(signed.length).toBeGreaterThan(2);
      for (const extensions of signed) expect(extensions && "prf" in extensions).toBeFalsy();
    });
  },
);

test.serial(
  "a browser that refuses to be asked for it still makes a company at the next press",
  async () => {
    await withSteed(async (steed) => {
      for (const refusal of [
        () => new TypeError("Unknown extension"),
        () => new DOMException("Not supported", "NotSupportedError"),
      ]) {
        const { keys, asked } = asking(refusal);
        expect(await codeOf(steed(keys).createPasskey())).toBe("UNAVAILABLE");
        expect(await codeOf(steed(keys).createPasskey())).toBe("made");
        expect(asked).toEqual([{ credProps: true, prf: {} }, { credProps: true }]);
      }
    });
  },
);

test.serial(
  "a closed window is no refusal, and a browser that says so each time still makes a company",
  async () => {
    await withSteed(async (steed) => {
      // The person closed the window once. The next passkey can hold a one-time address as well.
      const once = asking();
      once.keys.cancel = true;
      expect(await codeOf(steed(once.keys).createPasskey())).toBe("CANCELLED");
      once.keys.cancel = false;
      expect(await codeOf(steed(once.keys).createPasskey())).toBe("made");
      expect(once.asked).toEqual(Array(2).fill({ credProps: true, prf: {} }));
      // A browser may call its own refusal a closed window. After the second one it is asked without.
      const always = asking(() => new DOMException("Dismissed", "NotAllowedError"));
      for (const said of ["CANCELLED", "CANCELLED", "made"])
        expect(await codeOf(steed(always.keys).createPasskey())).toBe(said);
      expect(always.asked.map((extensions) => !!extensions && "prf" in extensions)).toEqual([
        true,
        true,
        false,
      ]);
    });
  },
);
