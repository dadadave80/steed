// SPDX-License-Identifier: Apache-2.0
// How a stop signs its report. An ordinary key signs the ten lines as a Stellar message. A passkey can only sign a
// challenge, so it signs a hash of the ten lines, and the report carries what the device answered.

import { Keypair } from "@stellar/stellar-sdk";
import { parseReport } from "./shipment";

/** Which passkey signed, and by which rule of the company's account. Whether it owns the account only the ledger says. */
export type PasskeyProof = { credentialId: string; publicKey: string; ruleId: number };
type Parts = PasskeyProof & { authenticatorData: string; clientDataJSON: string; signature: string };
const NAMES = [
  "credentialId",
  "publicKey",
  "ruleId",
  "authenticatorData",
  "clientDataJSON",
  "signature",
] as const;

const utf8 = (text: string) => new TextEncoder().encode(text);
const sha256 = async (bytes: Uint8Array<ArrayBuffer>) =>
  new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
function encode(bytes: Uint8Array): string {
  const text = btoa(String.fromCharCode(...bytes));
  return text.replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}
/** Throws unless the text is what the bytes are written as. */
function decode(text: string): Uint8Array<ArrayBuffer> {
  const raw = atob(text.replaceAll("-", "+").replaceAll("_", "/"));
  const bytes = Uint8Array.from(raw, (c) => c.charCodeAt(0));
  if (encode(bytes) !== text) throw Error("Not base64url");
  return bytes;
}

/** What a passkey is asked to sign for a report. The words in front keep it apart from a sign-in and from money. */
export const REPORT_TAG = "steed/stop-report/passkey/1";
export const statementChallenge = (text: string, tag: string = REPORT_TAG) =>
  sha256(utf8(`${tag}\n${text}`));
const pack = (parts: Parts) =>
  `p1.${encode(utf8(JSON.stringify(Object.fromEntries(NAMES.map((name) => [name, parts[name]])))))}`;
/** The device's answer as a report's signature. authenticatorData and clientDataJSON are base64url, as it gave them. */
export const packStatement = (
  parts: Omit<Parts, "signature"> & {
    /** r and s, 64 bytes. */
    signature: Uint8Array;
  },
) => pack({ ...parts, signature: encode(parts.signature) });

/**
 * The passkey that signed exactly these words, or null. It asks nobody. A key that signed for another site answers for
 * that site's name, so the name in the answer has to be the one the device hashed.
 */
export async function readStatement(
  text: string,
  signature: string,
  tag: string = REPORT_TAG,
): Promise<PasskeyProof | null> {
  try {
    if (!/^p1\.[A-Za-z0-9_-]{400,3000}$/.test(signature)) return null;
    const read = new TextDecoder("utf-8", { fatal: true });
    const parts = JSON.parse(read.decode(decode(signature.slice(3)))) as Parts;
    if (pack(parts) !== signature) return null;
    const { credentialId, publicKey, ruleId } = parts;
    if (!Number.isInteger(ruleId) || ruleId < 0 || ruleId >= 2 ** 32 || !decode(credentialId).length)
      return null;
    const [key, data, client, signed] = [
      publicKey,
      parts.authenticatorData,
      parts.clientDataJSON,
      parts.signature,
    ].map(decode) as [
      Uint8Array<ArrayBuffer>,
      Uint8Array<ArrayBuffer>,
      Uint8Array<ArrayBuffer>,
      Uint8Array<ArrayBuffer>,
    ];
    const said = JSON.parse(read.decode(client)) as {
      type?: unknown;
      challenge?: unknown;
      origin?: unknown;
      crossOrigin?: unknown;
    };
    const site = await sha256(utf8(new URL(String(said.origin)).hostname));
    if (
      said.type !== "webauthn.get" ||
      said.challenge !== encode(await statementChallenge(text, tag)) ||
      said.crossOrigin === true ||
      data.length < 37 ||
      encode(data.subarray(0, 32)) !== encode(site) ||
      // The person was there, and the device checked who it was.
      ((data[32] as number) & 5) !== 5 ||
      key.length !== 65 ||
      signed.length !== 64
    )
      return null;
    const curve = { name: "ECDSA", namedCurve: "P-256" };
    const good = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      await crypto.subtle.importKey("raw", key, curve, false, ["verify"]),
      signed,
      Uint8Array.from([...data, ...(await sha256(client))]),
    );
    return good ? { credentialId, publicKey, ruleId } : null;
  } catch {
    return null;
  }
}

/**
 * How the stop that a report names signed it: "key" for an ordinary company, and the passkey for one with a smart
 * account. Whether that passkey owns the account is for the ledger to say. Null: not signed by either, or no report.
 */
export async function reportSigner(
  text: string,
  signature: string,
): Promise<"key" | PasskeyProof | null> {
  const stop = parseReport(text)?.stop;
  if (!stop) return null;
  if (stop.startsWith("C")) return readStatement(text, signature);
  try {
    const raw = Uint8Array.from(atob(signature), (c) => c.charCodeAt(0));
    return raw.length === 64 && Keypair.fromPublicKey(stop).verifyMessage(text, raw) ? "key" : null;
  } catch {
    return null;
  }
}
