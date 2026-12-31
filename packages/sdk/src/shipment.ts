// SPDX-License-Identifier: Apache-2.0
// A shipment is several waybills tied together by their nonces. Nothing here talks to a ledger or a server.
// All digests and keys are 64 lower-case hex digits.
import { hashParts, rawDigest, unsigned } from "@steed/schema";
import { StrKey } from "@stellar/stellar-sdk";
import type { Trip } from "./shipment-wire";
import { WAYBILL_PIN } from "./waybill-types";

const hex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
/** A passkey company's address starts with C and an ordinary one's with G. Both are 32 bytes inside. */
const isSmart = (address: string) => address.startsWith("C");
const account = (address: string) =>
  new Uint8Array(
    isSmart(address) ? StrKey.decodeContract(address) : StrKey.decodeEd25519PublicKey(address),
  );
/** Which of the three are passkey companies: 1 for the shipper, 2 for the first stop and 4 for the last one. */
const kindsOf = (p: { sponsor: string; origin: string; destination: string }) =>
  [p.sponsor, p.origin, p.destination].reduce((sum, a, n) => sum + (isSmart(a) ? 1 << n : 0), 0);

/** SHA-256 of the order file's bytes, exactly as stored. */
export function orderHash(file: Uint8Array): string {
  return hashParts("", file);
}
export function shipmentId(p: {
  key: string;
  sponsor: string;
  origin: string;
  destination: string;
  orderHash: string;
}): string {
  // With ordinary addresses alone the id is what it was before there were passkey companies.
  const kinds = kindsOf(p);
  return hashParts(
    kinds ? "steed/shipment/id/2" : "steed/shipment/id/1",
    ...(kinds ? [Uint8Array.of(kinds)] : []),
    rawDigest(p.key),
    account(p.sponsor),
    account(p.origin),
    account(p.destination),
    rawDigest(p.orderHash),
  );
}
/** The nonce of one try of one trip. index counts trips from 1, attempt counts tries from 0. */
export function tripNonce(key: string, shipmentId: string, index: number, attempt: number): string {
  return hashParts(
    "steed/shipment/trip/1",
    rawDigest(key),
    rawDigest(shipmentId),
    unsigned(index, 4),
    unsigned(attempt, 4),
  );
}
/**
 * The ed25519 seed of the simulated logger for one try of one trip by one carrier. Another carrier for the same try has
 * another logger, so a seed that was handed over before is worth nothing in the new carrier's waybill.
 */
export function carrierSeed(box: string, index: number, attempt: number, carrier: string): string {
  return hashParts(
    "steed/shipment/logger/2",
    rawDigest(box),
    unsigned(index, 4),
    unsigned(attempt, 4),
    Uint8Array.of(isSmart(carrier) ? 1 : 0),
    account(carrier),
  );
}
/** The seed as it was before it named the carrier. Only for waybills that were locked with it. */
export function loggerSeed(box: string, index: number, attempt: number): string {
  return hashParts("steed/shipment/logger/1", rawDigest(box), unsigned(index, 4), unsigned(attempt, 4));
}
/** What a link reader sends to the Steed server in place of the key. */
export function readToken(key: string): string {
  return hashParts("steed/shipment/read/1", rawDigest(key));
}

export type ShipmentLink = {
  contract: string;
  key: string;
  sponsor: string;
  origin: string;
  destination: string;
  orderHash: string;
  waybillIds: string[];
  /** The order's words are locked, and the key in this link opens them. */
  private?: true;
};
type LinkFault = { fault: "missing" | "version" | "damaged" | "contract" };
const symbols = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

export function base64url(bytes: Uint8Array) {
  let text = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const [a, b, c] = [bytes[i]!, bytes[i + 1], bytes[i + 2]];
    text += symbols[a >> 2]! + symbols[((a & 3) << 4) | ((b ?? 0) >> 4)]!;
    if (b !== undefined) text += symbols[((b & 15) << 2) | ((c ?? 0) >> 6)]!;
    if (c !== undefined) text += symbols[c & 63]!;
  }
  return text;
}
/** The bytes of a base64url text without padding, or null. */
export function bytesOf(text: string) {
  if (!/^[A-Za-z0-9_-]+$/.test(text) || text.length % 4 === 1) return null;
  const bytes = new Uint8Array(Math.floor((text.length * 3) / 4));
  let [bits, held, at] = [0, 0, 0];
  for (const symbol of text) {
    bits = (bits << 6) | symbols.indexOf(symbol);
    held += 6;
    if (held >= 8) {
      held -= 8;
      bytes[at++] = (bits >> held) & 255;
    }
  }
  // One text for one payload: spare bits must be zero.
  return base64url(bytes) === text ? bytes : null;
}

/**
 * The part of a shared link after the "#", without the "#": "s1." and base64url. With a passkey company in it, it is
 * "s2." and one more byte that says which of the three they are. A private order's link is "s3." and always has that byte.
 */
export function encodeLink(link: ShipmentLink): string {
  const count = link.waybillIds.length;
  if (count < 1 || count > 64) throw Error("A link lists 1 to 64 waybills");
  const kinds = kindsOf(link);
  const head = link.private
    ? Uint8Array.of(3, kinds)
    : kinds
      ? Uint8Array.of(2, kinds)
      : Uint8Array.of(1);
  const parts = [
    head,
    new Uint8Array(StrKey.decodeContract(link.contract)),
    rawDigest(link.key),
    account(link.sponsor),
    account(link.origin),
    account(link.destination),
    rawDigest(link.orderHash),
    Uint8Array.of(count),
    ...link.waybillIds.map(rawDigest),
  ];
  const payload = new Uint8Array(head.length + 193 + 32 * count);
  let at = 0;
  for (const part of parts) {
    payload.set(part, at);
    at += part.length;
  }
  return `s${head[0]}.${base64url(payload)}`;
}
/** contract is the reader's own pin. The link's contract is compared with it and never adopted. */
export function decodeLink(
  fragment: string,
  contract: string = WAYBILL_PIN.contract,
): ShipmentLink | LinkFault {
  const text = fragment.startsWith("#") ? fragment.slice(1) : fragment;
  if (!text) return { fault: "missing" };
  const version = /^s(\d+)\./.exec(text);
  const kind = Number(version?.[1]);
  if (version && ![1, 2, 3].includes(kind)) return { fault: "version" };
  const payload = version && bytesOf(text.slice(3));
  // From the second kind on there is one more byte in front, so everything after it stands one further on.
  const more = kind > 1 ? 1 : 0;
  if (!payload || payload.length < 226 + more) return { fault: "damaged" };
  if (payload[0] !== kind) return { fault: "version" };
  const kinds = more ? payload[1]! : 0;
  if (kinds > 7 || (kind === 2 && !kinds)) return { fault: "damaged" };
  const count = payload[193 + more]!;
  if (count < 1 || count > 64 || payload.length !== 194 + more + 32 * count) return { fault: "damaged" };
  const cut = (from: number) => payload.subarray(from + more, from + more + 32);
  const company = (from: number, kind: number) =>
    kinds & kind ? StrKey.encodeContract(cut(from)) : StrKey.encodeEd25519PublicKey(cut(from));
  const link: ShipmentLink = {
    contract: StrKey.encodeContract(cut(1)),
    key: hex(cut(33)),
    sponsor: company(65, 1),
    origin: company(97, 2),
    destination: company(129, 4),
    orderHash: hex(cut(161)),
    waybillIds: Array.from({ length: count }, (_, n) => hex(cut(194 + 32 * n))),
    ...(kind === 3 && { private: true as const }),
  };
  return link.contract === contract ? link : { fault: "contract" };
}

export type ReportFields = {
  waybill: string;
  stop: string;
  role: "giver" | "receiver";
  expected: number;
  counted: number;
  condition: "intact" | "opened" | "damaged" | "missing" | "refused";
  note: string;
  time: number;
};
const iso = (time: number) => new Date(time * 1000).toISOString().replace(".000Z", "Z");
/** The ten lines a stop signs: an ordinary key as a Stellar signed message, a passkey as statement.ts says. It moves no money. */
export function reportText(f: ReportFields): string {
  return [
    "Steed stop report 1",
    "This message moves no money.",
    `Waybill ${f.waybill}`,
    `Stop ${f.stop}`,
    `Role ${f.role}`,
    `Expected ${f.expected}`,
    `Counted ${f.counted}`,
    `Condition ${f.condition}`,
    `Note ${f.note}`,
    `Time ${iso(f.time)}`,
  ].join("\n");
}
const reportLines = new RegExp(
  [
    "^Steed stop report 1",
    "This message moves no money\\.",
    "Waybill ([a-f0-9]{64})",
    "Stop ([CG][A-Z2-7]{55})",
    "Role (giver|receiver)",
    "Expected (0|[1-9]\\d{0,9})",
    "Counted (0|[1-9]\\d{0,9})",
    "Condition (intact|opened|damaged|missing|refused)",
    "Note ([a-f0-9]{64})",
    "Time (\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\dZ)$",
  ].join("\n"),
);
/** Null unless the text rebuilds to the same bytes. It does not check the signature. */
export function parseReport(text: string): ReportFields | null {
  const m = reportLines.exec(text);
  if (!m) return null;
  const [expected, counted, time] = [Number(m[4]), Number(m[5]), Date.parse(m[8]!) / 1000];
  if (expected > 4294967295 || counted > 4294967295 || !Number.isInteger(time)) return null;
  if (!StrKey.isValidEd25519PublicKey(m[2]!) && !StrKey.isValidContract(m[2]!)) return null;
  const fields: ReportFields = {
    waybill: m[1]!,
    stop: m[2]!,
    role: m[3] as ReportFields["role"],
    expected,
    counted,
    condition: m[6] as ReportFields["condition"],
    note: m[7]!,
    time,
  };
  return reportText(fields) === text ? fields : null;
}

function stroops(text: string) {
  unsigned(text, 8); // throws unless it is a whole number that fits the contract's 64 bits
  return BigInt(text);
}
/** Movements in and out of a shipment's waybills, in stroops. Not account balances. */
export type Money = { toLock: bigint; locked: bigint; carriers: bigint; back: bigint };
/** Give every try of every trip, also the replaced ones. The four amounts add up to all that was ever planned. */
export function moneyOf(
  trips: readonly Pick<Trip, "terms" | "status" | "pickedAt" | "deliveredAt">[],
): Money {
  const money = { toLock: 0n, locked: 0n, carriers: 0n, back: 0n };
  for (const trip of trips) {
    const pickup = stroops(trip.terms.pickupFee);
    const delivery = stroops(trip.terms.deliveryFee);
    const bonus = stroops(trip.terms.bonus);
    const all = pickup + delivery + bonus;
    // What the carrier has, by how far the trip got. The contract pays one step at a time.
    const earned =
      trip.status === "cold"
        ? all
        : trip.status === "delivered" || trip.status === "warm" || trip.deliveredAt !== null
          ? pickup + delivery
          : trip.status === "moving" || trip.pickedAt !== null
            ? pickup
            : 0n;
    if (trip.status === "planned" || trip.status === "waiting") money.toLock += all;
    else if (trip.status === "warm" || trip.status === "refunded") {
      money.carriers += earned;
      money.back += all - earned;
    } else if (trip.status === "open") money.locked += all;
    else {
      money.carriers += earned;
      money.locked += all - earned;
    }
  }
  return money;
}

/** Pickup by and deliver by for trips 1 to 3, in seconds after the lock. */
export const LADDER = [
  [600, 1200],
  [1500, 2100],
  [2400, 3000],
] as const;
export const PROVE_SECS = 300;
