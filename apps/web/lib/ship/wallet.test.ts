import { afterEach, expect, test } from "bun:test";
import { AccountError } from "@steed/accounts/protocol";
import {
  Account,
  hash,
  Keypair,
  Networks,
  Operation,
  Transaction,
  TransactionBuilder,
} from "@stellar/stellar-sdk";
import { change } from "./store";
import { connectWallet, madeHere, seatOf, walletSigner, walletWords } from "./wallet";

const me = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 7));
const other = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 8));
const base64 = (raw: Uint8Array) => Buffer.from(raw).toString("base64");

/** A wallet that signs with one key and says it is on one address and network. */
function wallet(change: { key?: Keypair; address?: string; network?: string; no?: boolean } = {}) {
  const key = change.key ?? me;
  const signerAddress = me.publicKey();
  const no = change.no ? { error: "no" } : {};
  return async () => ({
    isConnected: async () => ({ isConnected: true }),
    requestAccess: async () => ({ address: change.address ?? signerAddress, ...no }),
    getAddress: async () => ({ address: change.address ?? signerAddress }),
    getNetwork: async () => ({ networkPassphrase: change.network ?? Networks.TESTNET }),
    signMessage: async (text: string) => ({
      signedMessage: base64(key.signMessage(text)),
      signerAddress,
      ...no,
    }),
    signAuthEntry: async (preimage: string) => ({
      signedAuthEntry: base64(key.sign(hash(Buffer.from(preimage, "base64")))),
      signerAddress,
      ...no,
    }),
    signTransaction: async (xdr: string) => {
      const tx = TransactionBuilder.fromXdr(xdr, Networks.TESTNET);
      tx.sign(key);
      return { signedTxXdr: tx.toXdr(), signerAddress, ...no };
    },
    disconnect: async () => {},
  });
}
const envelope = new TransactionBuilder(new Account(me.publicKey(), "1"), {
  fee: "100",
  networkPassphrase: Networks.TESTNET,
})
  .addOperation(Operation.createAccount({ destination: other.publicKey(), startingBalance: "5" }))
  .setTimeout(0)
  .build()
  .toXdr();
const preimage = base64(Buffer.from("any preimage"));

test("a wallet signs messages, authorizations and transactions as itself", async () => {
  const signer = walletSigner(me.publicKey(), wallet());
  expect(me.verifyMessage("hello", Buffer.from(await signer.message("hello"), "base64"))).toBe(true);
  expect(
    me.verify(
      hash(Buffer.from(preimage, "base64")),
      Buffer.from(await signer.authorize(preimage), "base64"),
    ),
  ).toBe(true);
  const signed = TransactionBuilder.fromXdr(await signer.transaction(envelope), Networks.TESTNET);
  expect(signed instanceof Transaction && signed.signatures.length).toBe(1);
  expect(await connectWallet(wallet())).toBe(me.publicKey());
});

test("a wallet that says no, or signs as somebody else, or is on another network, throws", async () => {
  const no = { code: "CANCELLED" };
  for (const [change, error] of [
    [{ no: true }, no],
    [{ key: other }, { code: "SCOPE" }],
    [{ address: other.publicKey() }, { code: "ACCOUNT_CHANGED" }],
    [{ network: Networks.PUBLIC }, { code: "WRONG_NETWORK" }],
  ] as const) {
    const signer = walletSigner(me.publicKey(), wallet(change));
    await expect(signer.message("hello")).rejects.toMatchObject(error);
    await expect(signer.authorize(preimage)).rejects.toMatchObject(error);
    await expect(signer.transaction(envelope)).rejects.toMatchObject(error);
  }
  await expect(connectWallet(wallet({ no: true }))).rejects.toMatchObject(no);
});

test("each way a wallet does not sign has its own words", () => {
  const words = (code: AccountError["code"], connecting?: boolean) =>
    walletWords(new AccountError(code), connecting);
  expect(words("CANCELLED")).toEqual(["The signing prompt was closed.", "Nothing was signed."]);
  expect(words("WALLET_UNAVAILABLE")).toEqual([
    "No Stellar wallet was found in this browser.",
    "Install one, or start without a wallet.",
  ]);
  expect(words("WRONG_NETWORK")).toEqual([
    "Your wallet is on another network.",
    "Switch it to Stellar Testnet. Nothing was sent.",
  ]);
  expect(words("ACCOUNT_CHANGED")).toEqual([
    "Your wallet is on another account.",
    "Choose the account you connected, or connect again. Nothing was sent.",
  ]);
  // Only an address the wallet gives while it connects can be an account of the earlier demos.
  expect(words("ACCOUNT_CHANGED", true)?.[0]).toBe(
    "Passkey accounts from the earlier demos cannot act as a company this time.",
  );
  expect(words("CANCELLED", true)?.[0]).toBe("The signing prompt was closed.");
  expect(walletWords(Error("other"))).toBeNull();
});

const before = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
afterEach(() => {
  if (before) Object.defineProperty(globalThis, "localStorage", before);
  else Reflect.deleteProperty(globalThis, "localStorage");
});
test("a company this browser forgot is no longer its own, also when the seat has a new one", () => {
  const held = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => held.get(key) ?? null,
      setItem: (key: string, value: string) => void held.set(key, value),
    },
  });
  const seat = seatOf(1, walletSigner(me.publicKey(), wallet()));
  const keep = (byte: string) =>
    change((s) => {
      s.companies = [{ seat: 1, secret: byte.repeat(32) }];
    });
  expect(madeHere(seat)).toBe(false);
  keep("07");
  expect(madeHere(seat)).toBe(true);
  keep("08");
  expect(madeHere(seat)).toBe(false);
});
