import { createServiceClient } from "@steed/api/client";
import { asHex } from "@steed/chain";
import type { DeskState } from "@steed/engine/desk";
import type { Receipt } from "@steed/schema";
import { hash, xdr } from "@stellar/stellar-sdk";
import {
  type AccountOptions,
  createSteedAccounts,
  type StellarWallet,
  TESTNET,
  walletMessage,
} from "../../packages/accounts/src";
import { NETWORK_ID } from "../../packages/provision/src";
import { API, check, ORIGIN } from "../account-check/state";
import type { Wallet } from "./state";

export type Transport = NonNullable<AccountOptions["fetch"]>;

// No injected browser, private-key import, external wallet, or arbitrary transaction signer.
// Use the real Steed account controller, with a synthetic Varial-compatible interface.
export function profile(wallet: Wallet, send: Transport, latestLedger: () => Promise<number>) {
  const { key, deployment, progress } = wallet;
  const owner = key.publicKey();
  let connected = true;
  let expected: xdr.HostFunction | undefined;
  const driver: StellarWallet = {
    isConnected: async () => ({ isConnected: connected }),
    requestAccess: async () => ({ address: owner }),
    getAddress: async () => ({ address: owner }),
    getNetwork: async () => ({ networkPassphrase: TESTNET.networkPassphrase }),
    signMessage: async (message, options) => {
      const lines = message.split("\n");
      const nonce = lines[4]?.slice("Challenge ".length);
      const expires = Date.parse(lines[5]?.slice("Expires ".length) ?? "") / 1000;
      check(
        connected &&
          options.address === owner &&
          options.networkPassphrase === TESTNET.networkPassphrase &&
          nonce &&
          /^[\w-]{43}$/.test(nonce) &&
          expires > Date.now() / 1000 &&
          message === walletMessage(ORIGIN, owner, nonce, expires),
        "LOGIN_SCOPE",
      );
      return { signerAddress: owner, signedMessage: key.signMessage(message) };
    },
    signAuthEntry: async (payload, options) => {
      const preimage = xdr.HashIdPreimage.fromXdr(payload, "base64");
      check(
        connected &&
          options.address === owner &&
          options.networkPassphrase === TESTNET.networkPassphrase &&
          preimage.type === "envelopeTypeSorobanAuthorization",
        "SIGNER_SCOPE",
      );
      const { networkId, invocation } = preimage.sorobanAuthorization;
      check(
        asHex(networkId.toBytes()) === NETWORK_ID &&
          !invocation.subInvocations.length &&
          invocation.function.type === "sorobanAuthorizedFunctionTypeContractFn" &&
          expected?.type === "hostFunctionTypeInvokeContract" &&
          invocation.function.contractFn.equals(expected.invokeContract),
        "INVOCATION_SCOPE",
      );
      expected = undefined;
      return {
        signerAddress: owner,
        signedAuthEntry: Buffer.from(key.sign(hash(preimage.toXdr()))).toString("base64"),
      };
    },
    disconnect: async () => {
      connected = false;
    },
  };

  let token = "";
  const baseUrl = `${ORIGIN}/api/v1`;
  const request = async (url: string, init: RequestInit = {}) => {
    const path = url.slice(baseUrl.length);
    check(url === baseUrl + path && /^\/[a-zA-Z0-9/_-]+$/.test(path), "ORIGIN");
    const headers = new Headers(init.headers);
    headers.set("Origin", ORIGIN);
    if (token && init.credentials !== "omit") headers.set("Cookie", `steed_testnet=${token}`);
    const response = await send(API + path, {
      ...init,
      headers,
      redirect: "error",
    });
    check(!response.redirected, "REDIRECT");
    for (const incoming of response.headers.getSetCookie()) {
      if (!incoming.startsWith("steed_testnet=")) continue;
      token = incoming.slice("steed_testnet=".length).split(";")[0]!;
      check(!token || /^[\w-]{43}$/.test(token), "COOKIE");
    }
    return response;
  };
  const api = createServiceClient<DeskState, Receipt>({ baseUrl, fetch: request });
  const accounts = createSteedAccounts({
    core: deployment.core,
    origin: ORIGIN,
    wallet: driver,
    fetch: request,
    latestLedger,
  });
  return {
    api,
    accounts,
    allow(func: xdr.HostFunction) {
      expected = func;
    },
    async login() {
      const account = await accounts.connectVarial();
      const session = await api.session();
      check(
        session.principalId === owner &&
          account.address === owner &&
          account.mode === "external" &&
          (!progress.workspace || progress.workspace === session.workspaceId),
        "SESSION",
      );
      progress.workspace = session.workspaceId;
      wallet.save();
    },
    async logout() {
      await accounts.disconnect();
      check(!connected && !token && !accounts.account && (await api.restore()) === null, "DISCONNECT");
    },
  };
}

export type Profile = ReturnType<typeof profile>;
