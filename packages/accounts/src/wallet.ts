import {
  authorizeEntry,
  Keypair,
  StrKey,
  Transaction,
  TransactionBuilder,
  type xdr,
} from "@stellar/stellar-sdk";
import { Buffer } from "buffer";
import { AccountError, requireAccount, TESTNET, walletMessage } from "./protocol";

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

type WalletState = Pick<StellarWallet, "isConnected" | "getAddress" | "getNetwork">;
export type TransactionExtension = WalletState &
  Pick<StellarWallet, "requestAccess"> & {
    signTransaction(
      transactionXdr: string,
      options: SignOptions,
    ): ExtensionResult<{ signedTxXdr: string; signerAddress: string }>;
  };

export async function varial(): Promise<StellarWallet & TransactionExtension> {
  const module = await import("@stellar/varial-sdk");
  return module.default;
}

export async function requireWallet(wallet: WalletState, address: string) {
  // An unavailable extension is not evidence of a different account or network.
  const status = await wallet.isConnected();
  requireAccount(!status.error, "WALLET_UNAVAILABLE");
  requireAccount(status.isConnected === true, "ACCOUNT_CHANGED");
  const [active, network] = await Promise.all([wallet.getAddress(), wallet.getNetwork()]);
  requireAccount(!active.error, "WALLET_UNAVAILABLE");
  requireAccount(active.address === address, "ACCOUNT_CHANGED");
  requireAccount(!network.error && network.networkPassphrase, "WALLET_UNAVAILABLE");
  requireAccount(network.networkPassphrase === TESTNET.networkPassphrase, "WRONG_NETWORK");
}

let prompting = false;
async function transactionPrompt<T>(action: () => Promise<T>): Promise<T> {
  requireAccount(!prompting, "BUSY");
  prompting = true;
  try {
    return await action();
  } catch (error) {
    // Never surface extension diagnostics, URLs, transaction bodies or native exceptions.
    throw new AccountError(error instanceof AccountError ? error.code : "WALLET_UNAVAILABLE");
  } finally {
    prompting = false;
  }
}

function transaction(value: string, address: string, signed: boolean) {
  try {
    requireAccount(typeof value === "string" && value.length > 0 && value.length <= 65536);
    const tx = TransactionBuilder.fromXdr(value, TESTNET.networkPassphrase);
    requireAccount(
      tx instanceof Transaction &&
        tx.toXdr() === value &&
        tx.source === address &&
        tx.operations.length === 1 &&
        tx.operations[0]?.type === "invokeHostFunction" &&
        (!tx.operations[0].source || tx.operations[0].source === address) &&
        tx.signatures.length === (signed ? 1 : 0),
    );
    return tx;
  } catch {
    throw new AccountError("SCOPE");
  }
}

// A transaction-only connection never creates a Steed session or signs a login,
// Soroban authorization entry or message. Only the SDK submits a reviewed transaction.
export function transactionWallet(load: () => Promise<TransactionExtension>) {
  return transactionPrompt(async () => {
    const wallet = await load();
    requireAccount(
      [
        wallet.isConnected,
        wallet.getAddress,
        wallet.getNetwork,
        wallet.requestAccess,
        wallet.signTransaction,
      ].every((method) => typeof method === "function"),
      "WALLET_UNAVAILABLE",
    );
    const status = await wallet.isConnected();
    requireAccount(!status.error && status.isConnected === true, "WALLET_UNAVAILABLE");
    const network = await wallet.getNetwork();
    requireAccount(!network.error && network.networkPassphrase, "WALLET_UNAVAILABLE");
    requireAccount(network.networkPassphrase === TESTNET.networkPassphrase, "WRONG_NETWORK");
    const { address, error } = await wallet.requestAccess();
    requireAccount(!error && address, "CANCELLED");
    requireAccount(StrKey.isValidEd25519PublicKey(address), "ACCOUNT_CHANGED");
    await requireWallet(wallet, address);
    return Object.freeze({
      address,
      sign: (value: string) =>
        transactionPrompt(async () => {
          const expected = transaction(value, address, false);
          await requireWallet(wallet, address);
          const { signedTxXdr, signerAddress, error } = await wallet.signTransaction(value, {
            address,
            networkPassphrase: TESTNET.networkPassphrase,
          });
          requireAccount(!error && signedTxXdr, "CANCELLED");
          await requireWallet(wallet, address);
          requireAccount(signerAddress === address, "ACCOUNT_CHANGED");
          const signed = transaction(signedTxXdr, address, true);
          const key = Keypair.fromPublicKey(address);
          const signature = signed.signatures[0]!;
          requireAccount(
            // The browser Buffer implementation requires another Buffer. Stellar SDK 17
            // returns Uint8Array for transaction hashes and XDR signature hints.
            Buffer.from(expected.hash()).equals(Buffer.from(signed.hash())) &&
              Buffer.from(key.signatureHint()).equals(Buffer.from(signature.hint.value)) &&
              key.verify(expected.hash(), signature.signature),
            "SCOPE",
          );
          return signedTxXdr;
        }),
    });
  });
}

/** Call on an explicit connect action. Each sign call prompts separately and submits nothing. */
export async function connectTransactionWallet(): Promise<{
  address: string;
  sign(xdr: string): Promise<string>;
}> {
  requireAccount(typeof window !== "undefined", "WALLET_UNAVAILABLE");
  return transactionWallet(varial);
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
