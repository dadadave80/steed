// SPDX-License-Identifier: Apache-2.0
// How a company says that an address made for one order is its own. Whoever checks it writes the text again from what it
// knows itself, so a statement for another order, place, address or name does not check. There is nothing to parse.
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { isRef } from "./private";
import { type PasskeyProof, readStatement } from "./statement";
import { WAYBILL_PIN } from "./waybill-types";

export const STOP_ADDRESS_TAG = "steed/stop-address/passkey/1";
/** name is what the company calls itself. byCompany is packStatement's text for a passkey, else a key's signature. */
export type Statement = {
  round: number;
  company: string;
  name: string | null;
  address: string;
  byCompany: string;
  byAddress: string;
};

/** A company's name as one plain line, or null. A sign that makes a new line or turns the text round is refused. */
export function plainName(name: string | null | undefined): string | null {
  const text = name?.trim() ?? "";
  const plain = text && text !== "-" && [...text].length <= 60 && !/[\p{C}\p{Zl}\p{Zp}]/u.test(text);
  return plain ? text : null;
}
/**
 * Signs that nobody sees: they turn the words after them round, or start a line. The two joiners stay, because letters
 * and emoji need them.
 */
const UNSEEN = /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\p{Bidi_Control}\u200B\u2060-\u2064\uFEFF]/gu;
/**
 * What somebody typed, without those signs: a line or a tab becomes a space. Text that is not this already is refused
 * wherever another company may read it. lines: the text may have more than one, as a note has.
 */
export const plainText = (text: string, lines = false) =>
  text.replace(UNSEEN, (sign) =>
    lines && sign === "\n" ? sign : /[\p{Cc}\p{Zl}\p{Zp}]/u.test(sign) ? " " : "",
  );
/** The eleven lines that the company and the new address both sign. */
export const stopAddressText = (
  { ref, slot }: { ref: string; slot: string },
  { round, company, name, address }: Omit<Statement, "byCompany" | "byAddress">,
  contract: string = WAYBILL_PIN.contract,
): string =>
  [
    "Steed stop address 1",
    "This message moves no money.",
    `Network ${WAYBILL_PIN.passphrase}`,
    `Contract ${contract}`,
    `Order ${ref}`,
    `Place ${slot}`,
    `Invitation ${round}`,
    `Company ${company}`,
    `Name ${plainName(name) ?? "-"}`,
    `Address ${address}`,
    "This address signs for this company at this place: handovers, deliveries and reports, on every try.",
  ].join("\n");

function signedBy(address: string, text: string, signature: string) {
  try {
    const raw = Uint8Array.from(atob(signature), (c) => c.charCodeAt(0));
    return raw.length === 64 && Keypair.fromPublicKey(address).verifyMessage(text, raw);
  } catch {
    return false;
  }
}
/**
 * What the new address alone signs for the server, which cannot read a statement: that this company has its key. Else a
 * stop could name anybody's address as its own.
 */
export const heldText = (
  { ref, slot }: { ref: string; slot: string },
  { round, company, address }: Pick<Statement, "round" | "company" | "address">,
): string =>
  [
    "Steed stop address held 1",
    "This message moves no money.",
    `Order ${ref}`,
    `Place ${slot}`,
    `Invitation ${round}`,
    `Company ${company}`,
    `Address ${address}`,
  ].join("\n");
export const isHeld = (
  at: { ref: string; slot: string },
  words: Pick<Statement, "round" | "company" | "address">,
  signature: string | undefined,
): boolean => signature !== undefined && signedBy(words.address, heldText(at, words), signature);
/**
 * Who signed for the address at this place: "key" for an ordinary company, the passkey for one with a passkey.
 * Whether that passkey still opens the company only the ledger says (ownsNow). Null: it does not check.
 */
export async function checkStatement(
  at: { ref: string; slot: string },
  statement: Statement,
  contract: string = WAYBILL_PIN.contract,
): Promise<"key" | PasskeyProof | null> {
  const { round, company, name, address, byCompany, byAddress } = statement;
  const whole =
    isRef(at.ref) &&
    /^stop:[0-6]$/.test(at.slot) &&
    Number.isInteger(round) &&
    round >= 1 &&
    (StrKey.isValidContract(company) || StrKey.isValidEd25519PublicKey(company)) &&
    StrKey.isValidEd25519PublicKey(address) &&
    company !== address &&
    (name === null || plainName(name) === name);
  if (!whole) return null;
  const text = stopAddressText(at, statement, contract);
  if (!signedBy(address, text, byAddress)) return null;
  if (company.startsWith("C")) return readStatement(text, byCompany, STOP_ADDRESS_TAG);
  return signedBy(company, text, byCompany) ? "key" : null;
}
