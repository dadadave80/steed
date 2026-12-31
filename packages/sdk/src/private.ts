// SPDX-License-Identifier: Apache-2.0
// Private orders: the keys that come from an order's one secret, and the locked boxes that Steed's server keeps. Pure
// functions: nothing here asks a person or a network. Secrets and digests are 64 lower-case hex digits.
import { derive, hashParts, rawDigest } from "@steed/schema";
import { base64url, bytesOf } from "./shipment";

const utf8 = (text: string) => new TextEncoder().encode(text);
const hex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
const digest = (text: string) => hashParts("", utf8(text));

/** A private order's name on every page and on the server. An older order's is a UUID. */
export const isRef = (id: string) => /^p[0-9a-f]{32}$/.test(id);
/** The key of the full link. It is the shipment's key: the id, the nonces, the full page and the reports need no other. */
export const orderKey = (root: string) => derive(root, "full");
export const refOf = (key: string) => `p${derive(key, "ref").slice(0, 32)}`;
/** The secret of one invitation. round counts the invitations of a place from 1, and none is ever used again. */
export const seatSecret = (root: string, slot: string, round: number) =>
  derive(root, `seat/${slot}/${round}`);
export const resultSecret = (root: string) => derive(root, "result");
export const reportKey = (key: string, position: number, attempt: number) =>
  derive(key, `report/${position}/${attempt}`);
/** Each of these is for one secret: the full link's key, an invitation's secret or the result link's. */
export const pageKey = (secret: string) => derive(secret, "page");
export const replyKey = (secret: string) => derive(secret, "reply");
/** What a reader shows the server, and the digest that the server keeps to know it by. */
export const tokenOf = (secret: string) => derive(secret, "token");
export const tokenDigest = (secret: string) => digest(tokenOf(secret));

/** The part of a link after the "#": "i2." for an invitation, "r1." for a result, then the secret's 32 bytes. */
export const linkPart = (kind: "i2" | "r1", secret: string) => `${kind}.${base64url(rawDigest(secret))}`;
export function readPart(kind: "i2" | "r1", text: string): string | null {
  const bytes = text.startsWith(`${kind}.`) ? bytesOf(text.slice(3)) : null;
  return bytes?.length === 32 ? hex(bytes) : null;
}

/** What a passkey is asked for (WebAuthn's PRF extension). label is "stop|" and the order's ref. */
export const prfInput = (label: string) => rawDigest(digest(`steed/prf/1\n${label}`));
/** The same answer for a company whose own secret is in this browser. It needs no prompt. */
export const browserAnswer = (companySecret: string, label: string) =>
  derive(companySecret, `prf/${label}`);
/** mark says which answer locked a box. It is no secret, and it does not lead to the keys. */
export const deviceKeys = (answer: string) => ({
  mark: derive(answer, "mark").slice(0, 16),
  kept: derive(answer, "kept"),
});

const STEP = 1024;
/** Most steps of 1,024 bytes in each kind of box. */
export const STEPS = { full: 44, seat: 20, reply: 5, report: 5, kept: 1, result: 8 } as const;
/** These always have all their steps, so their length says nothing. */
const FIXED: readonly string[] = ["report", "kept"];
export const boxLength = (steps: number) => Math.ceil(((STEP * steps + 29) * 4) / 3);
export class TooLong extends Error {}

const gcm = (about: string, iv: Uint8Array<ArrayBuffer>) => ({
  name: "AES-GCM",
  iv,
  additionalData: utf8(`steed/box/1\n${about}`),
  tagLength: 128,
});
const keyFor = (key: string, use: "encrypt" | "decrypt") =>
  crypto.subtle.importKey("raw", Uint8Array.from(rawDigest(key)), "AES-GCM", false, [use]);
/**
 * Locks a value. about names the kind and the place, and only a reader who names the same ones can open it. Every
 * box has a key that is used for nothing else and 12 fresh random bytes.
 */
export async function sealBox(
  key: string,
  about: string,
  value: unknown,
  iv: Uint8Array<ArrayBuffer> = crypto.getRandomValues(new Uint8Array(12)),
): Promise<string> {
  const kind = about.split("|")[0] as keyof typeof STEPS;
  const text = utf8(JSON.stringify(value));
  const steps = FIXED.includes(kind) ? STEPS[kind] : Math.max(1, Math.ceil(text.length / STEP));
  if (text.length > STEP * steps || steps > STEPS[kind]) throw new TooLong(kind);
  // Spaces after JSON are harmless, and the length then tells the size only in whole steps.
  const padded = new Uint8Array(STEP * steps).fill(0x20);
  padded.set(text);
  const locked = new Uint8Array(
    await crypto.subtle.encrypt(gcm(about, iv), await keyFor(key, "encrypt"), padded),
  );
  const box = new Uint8Array(13 + locked.length);
  box[0] = 1;
  box.set(iv, 1);
  box.set(locked, 13);
  return base64url(box);
}
/** The value, or null for any box that this key and this place do not open. Check its shape before you use it. */
export async function openBox(key: string, about: string, box: string): Promise<unknown> {
  try {
    const bytes = bytesOf(box);
    if (bytes?.[0] !== 1 || bytes.length < 29 + STEP || (bytes.length - 29) % STEP) return null;
    const plain = await crypto.subtle.decrypt(
      gcm(about, bytes.slice(1, 13)),
      await keyFor(key, "decrypt"),
      bytes.slice(13),
    );
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(plain));
  } catch {
    return null;
  }
}
