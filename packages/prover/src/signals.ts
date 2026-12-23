import type { Groth16Proof } from "snarkjs";

export const SIGNAL_ORDER = [
  "outcome",
  "policyRoot",
  "evidenceRoot",
  "binding",
  "contextHi",
  "contextLo",
] as const;

export type Policy = "mission" | "payments";
export type PublicSignals = [string, string, string, string, string, string];

export interface ProofBundle {
  policy: Policy;
  proof: Groth16Proof;
  publicSignals: PublicSignals;
}

export interface MissionSample {
  /** One-based slot. t is simulated seconds since launch, x/y are integer metres. */
  index: number;
  t: number;
  x: number;
  y: number;
}

export interface MissionWitness {
  policy: "mission";
  reference: readonly MissionSample[];
  samples: readonly MissionSample[];
  policySalt: string;
  evidenceSalt: string;
}

export interface PaymentsWitness {
  policy: "payments";
  tickets: readonly string[];
  /** Confirmed ticket digests in source order. Never pass invoice rows. */
  records: readonly string[];
  policySalt: string;
}

export interface ProofRequest {
  /** Claim digest derived independently by verifier and prover. */
  context: string;
  witness: MissionWitness | PaymentsWitness;
}

export type ProofErrorCode =
  "EVIDENCE_INCOMPLETE" | "INVALID_PROOF" | "ARTIFACT_MISMATCH" | "WORKER_FAILED";

export class ProofError extends Error {
  constructor(readonly code: ProofErrorCode) {
    super(code);
    this.name = "ProofError";
  }
}

/** Strict 32-byte lowercase hex, no prefix. Never reduce a digest modulo Fr. */
export function digestLimbs(hex: string): [string, string] {
  if (typeof hex !== "string" || !/^[0-9a-f]{64}$/.test(hex)) {
    throw new ProofError("EVIDENCE_INCOMPLETE");
  }
  return [BigInt(`0x${hex.slice(0, 32)}`).toString(), BigInt(`0x${hex.slice(32)}`).toString()];
}

const FR = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;
const FQ = 21888242871839275222246405745257275088696311157297823662689037894645226208583n;
const LIMB = 1n << 128n;

function scalar(value: unknown, max: bigint): value is string {
  return typeof value === "string" && /^(0|[1-9][0-9]{0,76})$/.test(value) && BigInt(value) < max;
}

export function validSignals(policy: Policy, signals: unknown): signals is PublicSignals {
  if (policy !== "mission" && policy !== "payments") return false;
  if (!Array.isArray(signals) || signals.length !== SIGNAL_ORDER.length) return false;
  return (
    scalar(signals[0], policy === "mission" ? 2n : 5n) &&
    scalar(signals[1], FR) &&
    scalar(signals[2], FR) &&
    scalar(signals[3], FR) &&
    scalar(signals[4], LIMB) &&
    scalar(signals[5], LIMB)
  );
}

function g1(point: unknown): boolean {
  return (
    Array.isArray(point) &&
    point.length === 3 &&
    scalar(point[0], FQ) &&
    scalar(point[1], FQ) &&
    point[2] === "1"
  );
}

function g2(point: unknown): boolean {
  if (!Array.isArray(point) || point.length !== 3) return false;
  for (const pair of point) {
    if (!Array.isArray(pair) || pair.length !== 2 || !scalar(pair[0], FQ) || !scalar(pair[1], FQ))
      return false;
  }
  return point[2][0] === "1" && point[2][1] === "0";
}

/** Wire validation precedes the library's proof verification and subgroup checks. */
export function validBundle(value: unknown): value is ProofBundle {
  if (!value || typeof value !== "object" || Object.keys(value).length !== 3) return false;
  const { policy, publicSignals, proof } = value as ProofBundle;
  return (
    validSignals(policy, publicSignals) &&
    !!proof &&
    typeof proof === "object" &&
    Object.keys(proof).length === 5 &&
    proof.protocol === "groth16" &&
    proof.curve === "bn128" &&
    g1(proof.pi_a) &&
    g2(proof.pi_b) &&
    g1(proof.pi_c)
  );
}

export interface ExpectedStatement {
  policy: Policy;
  policyRoot: string;
  evidenceRoot: string;
  context: string;
  outcome: number;
}

/** Cross-checks all externally determined public values. Does not verify the proof. */
export function matchesStatement(bundle: ProofBundle, expected: ExpectedStatement): boolean {
  if (!validBundle(bundle) || bundle.policy !== expected.policy) return false;
  const [outcome, policyRoot, evidenceRoot, , hi, lo] = bundle.publicSignals;
  const [expectedHi, expectedLo] = digestLimbs(expected.context);
  return (
    outcome === String(expected.outcome) &&
    policyRoot === expected.policyRoot &&
    evidenceRoot === expected.evidenceRoot &&
    hi === expectedHi &&
    lo === expectedLo
  );
}
