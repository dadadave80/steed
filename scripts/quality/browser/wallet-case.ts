import {
  Account,
  Contract,
  Keypair,
  Networks,
  StrKey,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import { AccountError } from "../../../packages/accounts/src/protocol";
import { type TransactionExtension, transactionWallet } from "../../../packages/accounts/src/wallet";

// Runs in an isolated blank browser page. Only the extension boundary is a stub.
// The random signer, unsigned request and signed XDR never leave this function.
export async function walletCase() {
  const signer = Keypair.random();
  const address = signer.publicKey();
  const networkPassphrase = Networks.TESTNET;
  const target = new Contract(StrKey.encodeContract(new Uint8Array(32).fill(7)));
  const timebounds = { minTime: 0, maxTime: Math.floor(Date.now() / 1000) + 120 };
  const close = (id: number) =>
    new TransactionBuilder(new Account(address, "1"), { networkPassphrase, timebounds, fee: "100" })
      .addOperation(target.call("close", xdr.ScVal.scvBytes(new Uint8Array(32).fill(id))))
      .build();
  const original = close(1);
  const reviewed = original.toXdr();
  let prompts = 0;
  const extension: TransactionExtension = {
    isConnected: async () => ({ isConnected: true }),
    requestAccess: async () => ({ address }),
    getAddress: async () => ({ address }),
    getNetwork: async () => ({ networkPassphrase }),
    signTransaction: async (body, options) => {
      if (
        body !== reviewed ||
        options.address !== address ||
        options.networkPassphrase !== networkPassphrase
      )
        throw Error("Wrong wallet request");
      // The same signer approves a different agreement on the second prompt.
      const tx = ++prompts === 1 ? TransactionBuilder.fromXdr(body, networkPassphrase) : close(2);
      tx.sign(signer);
      return { signerAddress: address, signedTxXdr: tx.toXdr() };
    },
  };
  const wallet = await transactionWallet(async () => extension);
  async function sign() {
    try {
      const tx = TransactionBuilder.fromXdr(await wallet.sign(reviewed), networkPassphrase);
      const signature = tx.signatures[0];
      return wallet.address === address &&
        tx.signatures.length === 1 &&
        signature &&
        signer.verify(original.hash(), signature.signature)
        ? "verified"
        : "unexpected signature";
    } catch (error) {
      return error instanceof AccountError ? error.code : "unexpected error";
    }
  }
  return { original: await sign(), changed: await sign(), prompts };
}

Object.assign(globalThis, { walletCase });
