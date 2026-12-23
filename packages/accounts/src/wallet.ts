import { authorizeEntry, Keypair, StrKey, type xdr } from "@stellar/stellar-sdk";
import { Buffer } from "buffer";
import { requireAccount, TESTNET, walletMessage } from "./protocol";

type ExtensionResult<T> = Promise<T & { error?: unknown }>;
type SignOptions = { networkPassphrase: string; address: string };

export type StellarWallet = {
  isConnected(): ExtensionResult<{ isConnected: boolean }>;
  requestAccess(): ExtensionResult<{ address: string }>;
  getAddress(): ExtensionResult<{ address: string }>;
  getNetwork(): ExtensionResult<{ networkPassphrase: string }>;
  signMessage(
    message: string,
    options: SignOptions,
  ): ExtensionResult<{ signedMessage: string | Uint8Array | null; signerAddress: string }>;
  signAuthEntry(
    preimage: string,
    options: SignOptions,
  ): ExtensionResult<{ signedAuthEntry: string | null; signerAddress: string }>;
  disconnect(): Promise<unknown>;
};

export async function varial(): Promise<StellarWallet> {
  const module = await import("@stellar/varial-sdk");
  return module.default;
}

export async function requireWallet(wallet: StellarWallet, address: string) {
  // An unavailable extension is not evidence of a different account or network.
  const status = await wallet.isConnected();
  requireAccount(!status.error, "WALLET_UNAVAILABLE");
  requireAccount(status.isConnected, "ACCOUNT_CHANGED");
  const [active, network] = await Promise.all([wallet.getAddress(), wallet.getNetwork()]);
  requireAccount(!active.error, "WALLET_UNAVAILABLE");
  requireAccount(active.address === address, "ACCOUNT_CHANGED");
  requireAccount(!network.error && network.networkPassphrase, "WALLET_UNAVAILABLE");
  requireAccount(network.networkPassphrase === TESTNET.networkPassphrase, "WRONG_NETWORK");
}

export async function connectWallet(wallet: StellarWallet) {
  requireAccount(
    [
      wallet.signMessage,
      wallet.signAuthEntry,
      wallet.requestAccess,
      wallet.disconnect,
      wallet.getAddress,
      wallet.getNetwork,
      wallet.isConnected,
    ].every((value) => typeof value === "function"),
    "WALLET_UNAVAILABLE",
  );
  const connected = await wallet.isConnected();
  requireAccount(!connected.error && connected.isConnected, "WALLET_UNAVAILABLE");
  const access = await wallet.requestAccess();
  requireAccount(!access.error && access.address, "CANCELLED");
  requireAccount(StrKey.isValidEd25519PublicKey(access.address), "ACCOUNT_CHANGED");
  await requireWallet(wallet, access.address);
  return access.address;
}

export async function signLogin(
  wallet: StellarWallet,
  origin: string,
  address: string,
  nonce: string,
  expires: number,
) {
  await requireWallet(wallet, address);
  const message = walletMessage(origin, address, nonce, expires);
  const result = await wallet.signMessage(message, {
    address,
    networkPassphrase: TESTNET.networkPassphrase,
  });
  requireAccount(!result.error && result.signedMessage, "CANCELLED");
  await requireWallet(wallet, address);
  requireAccount(result.signerAddress === address, "ACCOUNT_CHANGED");
  const signature =
    typeof result.signedMessage === "string"
      ? Buffer.from(result.signedMessage, "base64")
      : Buffer.from(result.signedMessage);
  requireAccount(
    signature.length === 64 && Keypair.fromPublicKey(address).verifyMessage(message, signature),
    "SIGN_IN",
  );
  return signature.toString("base64");
}

export async function signWithWallet(
  wallet: StellarWallet,
  address: string,
  entry: xdr.SorobanAuthorizationEntry,
  expiration: number,
) {
  await requireWallet(wallet, address);
  return authorizeEntry(
    entry,
    async (preimage) => {
      const result = await wallet.signAuthEntry(preimage.toXdr("base64"), {
        networkPassphrase: TESTNET.networkPassphrase,
        address,
      });
      requireAccount(!result.error && result.signedAuthEntry, "CANCELLED");
      await requireWallet(wallet, address);
      requireAccount(result.signerAddress === address, "ACCOUNT_CHANGED");
      const signature = Buffer.from(result.signedAuthEntry, "base64");
      requireAccount(signature.length === 64, "SCOPE");
      return { signature, publicKey: address };
    },
    expiration,
    TESTNET.networkPassphrase,
    address,
  );
}
