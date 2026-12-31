import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, concatBytes, hexToBytes, utf8ToBytes } from "@noble/hashes/utils.js";

export function unsigned(value: number | bigint | string, bytes = 32) {
  if (typeof value === "number" && !Number.isSafeInteger(value)) throw Error("Unsafe number");
  if (typeof value === "string" && !/^(0|[1-9]\d{0,77})$/.test(value))
    throw Error("Non-canonical decimal");
  const v = BigInt(value);
  if (v < 0n || v >= 1n << BigInt(bytes * 8)) throw Error("Integer out of range");
  return hexToBytes(v.toString(16).padStart(2 * bytes, "0"));
}

export function rawDigest(hex: string) {
  if (!/^[a-f0-9]{64}$/.test(hex)) throw Error("Invalid digest");
  return hexToBytes(hex);
}
export function hashParts(tag: string, ...parts: Uint8Array[]): string {
  return bytesToHex(sha256(concatBytes(utf8ToBytes(tag), ...parts)));
}
/** A new 32-byte secret from another one, for one use (HKDF-SHA256, RFC 5869). It does not lead back to the first. */
export function derive(secret: string, label: string): string {
  return bytesToHex(
    hkdf(sha256, rawDigest(secret), undefined, utf8ToBytes(`steed/private/1/${label}`), 32),
  );
}
export type Binding = {
  id: string;
  termsHash: string;
  policyRoot: string;
  source: "simulator" | "contract" | "observer";
  workEnd: number;
  claimEnd: number;
};
export type Evidence = { root: string; attestation: string; count: number; observedAt: number };
export const sourceTag = { simulator: 1, contract: 2, observer: 3 } as const;
export function claimContext(a: Binding, prior: number, e: Evidence) {
  return hashParts(
    "steed/claim/1",
    rawDigest(a.id),
    rawDigest(a.termsHash),
    unsigned(a.policyRoot),
    unsigned(e.root),
    rawDigest(e.attestation),
    unsigned(sourceTag[a.source], 4),
    unsigned(prior, 4),
    unsigned(e.count, 4),
    unsigned(a.workEnd, 8),
    unsigned(a.claimEnd, 8),
  );
}
export function statement(
  domain: "flight" | "dock" | "book" | "observer",
  a: Pick<Binding, "id" | "termsHash">,
  e: Omit<Evidence, "attestation">,
) {
  return hashParts(
    `steed/${domain}/1`,
    rawDigest(a.id),
    rawDigest(a.termsHash),
    unsigned(e.root),
    unsigned(e.count, 4),
    unsigned(e.observedAt, 8),
  );
}
export const noEvidence = { root: "0", attestation: "0".repeat(64), count: 0, observedAt: 0 } as const;
