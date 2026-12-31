// Who can sign: the companies this browser made, and a wallet its owner connects.
import { AccountError, requireAccount, TESTNET } from "@steed/accounts/protocol";
import { rawDigest } from "@steed/schema";
import type { Signer } from "@steed/sdk/waybill-types";
import { hash, Keypair, TransactionBuilder } from "@stellar/stellar-sdk";
import {
  connectWallet as grant,
  requireWallet,
  type StellarWallet,
  type TransactionExtension,
  varial,
} from "../../../../packages/accounts/src/wallet";
import { sameTurn } from "./acting";
import { asking, telling } from "./asking";
import { passkeySigner } from "./passkey";
import { SEATS } from "./sample";
import { type Passkey, stored } from "./store";
import { type Seat, ShipFault } from "./types";

type Wallet = StellarWallet & TransactionExtension;
const bytes = (base64: string) => Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
const base64 = (raw: Uint8Array) => btoa(String.fromCharCode(...raw));

/** Asks the wallet in this browser for its address. Call it only when its owner presses a button. */
export const connectWallet = async (load: () => Promise<Wallet> = varial) => grant(await load());

/**
 * Signs as a connected wallet. Before and after each prompt the wallet must still be on this address and on Testnet,
 * and what comes back must be this address's signature on exactly what was asked. Anything else throws.
 */
export function walletSigner(address: string, load: () => Promise<Wallet> = varial): Signer {
  const key = Keypair.fromPublicKey(address);
  const options = { address, networkPassphrase: TESTNET.networkPassphrase };
  async function prompt<T extends { error?: unknown; signerAddress: string }>(
    ask: (wallet: Wallet) => Promise<T>,
  ): Promise<T> {
    const wallet = await load();
    await requireWallet(wallet, address);
    const answer = await ask(wallet);
    requireAccount(!answer.error, "CANCELLED");
    await requireWallet(wallet, address);
    requireAccount(answer.signerAddress === address, "ACCOUNT_CHANGED");
    return answer;
  }
  return {
    address,
    async message(text) {
      const { signedMessage } = await prompt((wallet) => wallet.signMessage(text, options));
      requireAccount(signedMessage, "CANCELLED");
      const raw = typeof signedMessage === "string" ? bytes(signedMessage) : signedMessage;
      requireAccount(raw.length === 64 && key.verifyMessage(text, raw), "SCOPE");
      return base64(raw);
    },
    async authorize(preimage) {
      const { signedAuthEntry } = await prompt((wallet) => wallet.signAuthEntry(preimage, options));
      requireAccount(signedAuthEntry, "CANCELLED");
      const raw = bytes(signedAuthEntry);
      requireAccount(raw.length === 64 && key.verify(hash(bytes(preimage)), raw), "SCOPE");
      return signedAuthEntry;
    },
    async transaction(xdr) {
      const { signedTxXdr } = await prompt((wallet) => wallet.signTransaction(xdr, options));
      requireAccount(signedTxXdr, "CANCELLED");
      const wanted = TransactionBuilder.fromXdr(xdr, TESTNET.networkPassphrase).hash();
      const signed = TransactionBuilder.fromXdr(signedTxXdr, TESTNET.networkPassphrase);
      requireAccount(
        base64(signed.hash()) === base64(wanted) &&
          signed.signatures.some((s) => key.verify(wanted, s.signature)),
        "SCOPE",
      );
      return signedTxXdr;
    },
  };
}

/** One of the sample's nine seats, acting with this signer. */
export function seatOf(n: Seat["n"], signer: Signer): Seat {
  const { name, short, what } = SEATS[n - 1] as (typeof SEATS)[number];
  return { n, name, short, what, signer };
}
/** The companies this browser made, in seat order. sign turns a stored secret into a signer. */
export const browserSeats = (sign: (secret: string) => Signer): Seat[] =>
  stored()
    .companies.map((c) => seatOf(c.seat, sign(c.secret)))
    .sort((a, b) => a.n - b.n);
/** Asks a signer only until somebody signs in or out over the page. A press that began before it signs nothing after it. */
export function untilSignOut(signer: Signer): Signer {
  const same = sameTurn();
  const still =
    <A extends unknown[], R>(ask: (...given: A) => Promise<R>) =>
    async (...given: A) => {
      if (!same()) throw new ShipFault(401, "NO_SESSION", "");
      return ask(...given);
    };
  const { message, authorize, transaction, entry, feePayer } = signer;
  // Only a passkey signs a whole entry. Then a small account pays the fees, and signing as it asks nobody.
  const who = entry ? "device" : "wallet";
  return {
    ...signer,
    message(text) {
      asking.about(null);
      return telling(who, "signed", still(message))(text);
    },
    authorize: telling(who, "signed", still(authorize)),
    transaction: telling(entry ? "signed" : who, "sent", still(transaction)),
    ...(entry && { entry: telling(who, "signed", still(entry)) }),
    ...(feePayer && { feePayer: telling("fee", "fee", feePayer) }),
  };
}
/** The seat of a company that signed in. The name is what the company calls itself, or its short address. */
export function walletSeat(address: string, name: string | null, passkey?: Passkey): Seat {
  const short = shortAddress(address);
  return {
    n: 9,
    name: name ?? short,
    short: name ?? short,
    what: passkey ? "Company with a passkey" : "Connected wallet",
    signer: untilSignOut(passkey ? passkeySigner(address, passkey) : walletSigner(address)),
  };
}
/**
 * Every company this browser can sign as now: the ones it made, and the one that signed in. Seat 9 is one session, so
 * the company that signed in to it holds it. sign turns a stored secret into a signer.
 */
export function signingSeats(sign: (secret: string) => Signer): Seat[] {
  const { wallet } = stored();
  const made = browserSeats(sign);
  // A smart account whose passkey this browser does not know can sign nothing here.
  if (!wallet || (!wallet.passkey && !wallet.address.startsWith("G"))) return made;
  const own = walletSeat(wallet.address, wallet.name, wallet.passkey);
  return [...made.filter((seat) => seat.n !== own.n), own];
}
export const shortAddress = (address: string) => `${address.slice(0, 4)}…${address.slice(-4)}`;
/** The addresses of the companies this browser made, by seat. */
export const browserAddresses = (): Map<Seat["n"], string> =>
  new Map(
    stored().companies.map((c) => [c.seat, Keypair.fromRawEd25519Seed(rawDigest(c.secret)).publicKey()]),
  );
/** Whether this browser still holds the key of the seat's company, so it can sign by itself. */
export const madeHere = (seat: Seat): boolean => browserAddresses().get(seat.n) === seat.signer.address;

const walletSaid: Record<string, readonly [string, string]> = {
  CANCELLED: ["The signing prompt was closed.", "Nothing was signed."],
  WALLET_UNAVAILABLE: [
    "No Stellar wallet was found in this browser.",
    "Install one, or start without a wallet.",
  ],
  ACCOUNT_CHANGED: [
    "Your wallet is on another account.",
    "Choose the account you connected, or connect again. Nothing was sent.",
  ],
  WRONG_NETWORK: [
    "Your wallet is on another network.",
    "Switch it to Stellar Testnet. Nothing was sent.",
  ],
};
/** Varial also holds smart accounts of its own, which start with C. It cannot sign a pickup or a lock with one. */
const SMART = [
  "This Varial account cannot sign in here.",
  "Choose one that starts with G, or continue with a passkey.",
] as const;
/**
 * The headline and the line under it when a wallet did not sign, or null when the wallet is not the cause.
 * connecting: the wallet had not given its address yet.
 */
export function walletWords(error: unknown, connecting = false): readonly [string, string] | null {
  if (!(error instanceof AccountError)) return null;
  if (connecting && error.code === "ACCOUNT_CHANGED") return SMART;
  return walletSaid[error.code] ?? null;
}
