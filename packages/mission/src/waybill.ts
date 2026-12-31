// The simulated logger of one trip: its record of the box's seal and temperature, and what a proof of
// that record needs. It is here and not in the SDK, because the SDK may not import the prover.
import { encodeProof } from "@steed/chain";
import {
  type MissionSample,
  type MissionWitness,
  missionEvidenceRoot,
  missionPolicyRoot,
  type ProofBundle,
  type ProofRequest,
} from "@steed/prover";
import { hashParts, rawDigest, unsigned } from "@steed/schema";
import type { Filing } from "@steed/sdk/waybill-types";
import { Keypair } from "@stellar/stellar-sdk";

const hex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

/** The one published rule: in every reading the seal is closed and the box is at 2.00 to 8.00 °C. */
export const COLD_POLICY = Object.freeze({
  salt: hashParts("steed/waybill/policy/2-8C/1"),
  reference: Object.freeze(
    Array.from({ length: 16 }, (_, i) => Object.freeze({ index: i + 1, t: 30 * i, x: 0, y: 0 })),
  ),
});
/** The rule's root as the contract holds it, 64 hex digits. */
export const policyRoot = () =>
  hex(unsigned(missionPolicyRoot(COLD_POLICY.reference, COLD_POLICY.salt)));

/** Hundredths of a degree to the first value of a reading. 0 is 5.00 °C. 50 either way is the edge. */
export function encodeCenti(c: number): number {
  if (!Number.isInteger(c)) throw Error("Hundredths of a degree must be whole");
  const units = Math.ceil(Math.abs(c - 500) / 6);
  if (units > 25000) throw Error("Reading out of range");
  return c < 500 ? -units : units;
}

/** One of a record's 16 readings. opened: the seal was open then, or at any time before on this trip. */
export type Slot = { centi: number; opened: boolean };
// The second value of a reading is the seal. This logger writes 0 for closed and 100 for opened, only.
const sealValue = (opened: boolean) => (opened ? 100 : 0);
const samples = (readings: readonly Slot[]): MissionSample[] =>
  readings.map((r, i) => ({ index: i + 1, t: 30 * i, x: encodeCenti(r.centi), y: sealValue(r.opened) }));
/** Whether one reading is inside the rule. The proof says passed only when all 16 are. */
export function passes(reading: Slot): boolean {
  const x = encodeCenti(reading.centi);
  const y = sealValue(reading.opened);
  return x * x + y * y <= 2500;
}

/** What the logger measured. at: Unix milliseconds. centi: hundredths of a degree. opened: the seal. */
export type Raw = { at: number; centi: number; opened: boolean };
/**
 * The 16 readings an honest logger makes of its memory. first and deliveredAt are Unix seconds, step is
 * milliseconds. Temperature: slot 1 is the reading at pickup, and every later slot is the reading
 * farthest from 5.00 °C since the slot before. Seal: a slot says opened once any reading up to its end
 * said opened, and slot 16 looks at every reading up to the delivery. A stretch with no reading is
 * refused.
 */
export function sixteen(raw: readonly Raw[], first: number, step: number, deliveredAt: number): Slot[] {
  if (raw.some((r) => typeof r.opened !== "boolean"))
    throw Error("A reading does not say how the seal was");
  const inOrder = [...raw].sort((a, b) => a.at - b.at);
  return Array.from({ length: 16 }, (_, i) => {
    const end = first * 1000 + i * step;
    const seen = inOrder.filter((r) => r.at <= end && r.at > end - step);
    if (!seen.length) throw Error(`No reading for slot ${i + 1}`);
    const kept =
      i === 0
        ? seen.at(-1)!
        : seen.reduce((a, b) => (Math.abs(b.centi - 500) > Math.abs(a.centi - 500) ? b : a));
    const sealEnd = i === 15 ? Math.max(end, deliveredAt * 1000) : end;
    return { centi: kept.centi, opened: raw.some((r) => r.opened && r.at <= sealEnd) };
  });
}

/**
 * One trip's record, signed by its logger. readings and salt stay with the carrier and never leave the
 * browser. root is the record's fingerprint and covers both values of all 16 readings. id, salt, root
 * and context are 64 hex digits, signature is 128. first is Unix seconds, step is milliseconds.
 */
export type SealedRecord = {
  id: string;
  first: number;
  step: number;
  readings: Slot[];
  salt: string;
  root: string;
  context: string;
  signature: string;
};

/**
 * What the logger hands over once the ledger has set both times, in Unix seconds. raw is this trip's
 * readings only: each trip starts with a new, closed seal. The grid and the signed bytes are the
 * contract's own.
 */
export function sealRecord(p: {
  id: string;
  loggerSeed: string;
  raw: readonly Raw[];
  pickedAt: number;
  deliveredAt: number;
  salt: string;
}): SealedRecord {
  const first = p.pickedAt;
  const step = Math.floor(((p.deliveredAt - p.pickedAt) * 1000) / 15);
  const readings = sixteen(p.raw, first, step, p.deliveredAt);
  const root = unsigned(missionEvidenceRoot(samples(readings), p.salt));
  const message = new Uint8Array(102);
  message.set(new TextEncoder().encode("steed/waybill/record/1"));
  message.set(rawDigest(p.id), 22);
  message.set(root, 54);
  message.set(unsigned(first, 8), 86);
  message.set(unsigned(step, 8), 94);
  const logger = Keypair.fromRawEd25519Seed(rawDigest(p.loggerSeed));
  return {
    id: p.id,
    first,
    step,
    readings,
    salt: p.salt,
    root: hex(root),
    context: hashParts("", message),
    signature: hex(logger.sign(message as Buffer)),
  };
}

/** What the prover needs to answer about this record, under the one rule. */
export function proofRequest(record: SealedRecord): ProofRequest & { witness: MissionWitness } {
  return {
    context: record.context,
    witness: {
      policy: "mission",
      policySalt: COLD_POLICY.salt,
      reference: COLD_POLICY.reference,
      samples: samples(record.readings),
      evidenceSalt: record.salt,
    },
  };
}

/**
 * The record and a proof's answer as the contract takes them. It does not check that the proof is about
 * this record. The contract does.
 */
export function toFiling(record: SealedRecord, bundle: ProofBundle): Filing {
  if (bundle.policy !== "mission") throw Error("A waybill takes a mission proof");
  const { a, b, c } = encodeProof(bundle.proof);
  return {
    root: record.root,
    signature: record.signature,
    cold: bundle.publicSignals[0] === "1",
    binding: hex(unsigned(bundle.publicSignals[3])),
    proof: hex(a) + hex(b) + hex(c),
  };
}
