import { poseidon3 } from "poseidon-lite/poseidon3";
import { poseidon6 } from "poseidon-lite/poseidon6";
import { poseidon7 } from "poseidon-lite/poseidon7";
import { poseidon11 } from "poseidon-lite/poseidon11";
import type { CircuitSignals } from "snarkjs";
import {
  digestLimbs,
  type MissionSample,
  type Policy,
  ProofError,
  type ProofRequest,
  type PublicSignals,
} from "./signals";

const MISSION_POLICY = 11058360643103311852864438596637853145946340860132680569n;
const MISSION_TRACE = 43196721262122311925251713268116613851352911214371685n;
const PAYMENT_ROSTER = 2830940324634448092955839273639154333880788187381111219570n;

function requireInput(ok: unknown): asserts ok {
  if (!ok) throw new ProofError("EVIDENCE_INCOMPLETE");
}

function salt(hex: string): [string, string] {
  const limbs = digestLimbs(hex);
  requireInput(limbs[0] !== "0" || limbs[1] !== "0");
  return limbs;
}

type Point = [number, number, number, number];

function points(data: readonly MissionSample[]): Point[] {
  requireInput(Array.isArray(data) && data.length === 16);
  return Array.from(data, (sample, i) => {
    requireInput(sample && sample.index === i + 1 && sample.t === 30 * i);
    const { x, y } = sample;
    requireInput(
      Number.isInteger(x) && Math.abs(x) <= 25000 && Number.isInteger(y) && Math.abs(y) <= 25000,
    );
    return [sample.index, x + 25000, y + 25000, sample.t];
  });
}

function routeRoot(data: Point[], secret: [string, string], domain: bigint) {
  const words = [0n, 0n, 0n, 0n];
  for (const [i, [, x, y]] of data.entries()) {
    const j = Math.floor(i / 4);
    words[j] = words[j]! + (BigInt(x + y * 65536) << BigInt(32 * (i % 4)));
  }
  return poseidon7([domain, ...secret, ...words]).toString();
}

export function missionPolicyRoot(reference: readonly MissionSample[], policySalt: string): string {
  return routeRoot(points(reference), salt(policySalt), MISSION_POLICY);
}

export function missionEvidenceRoot(samples: readonly MissionSample[], evidenceSalt: string): string {
  return routeRoot(points(samples), salt(evidenceSalt), MISSION_TRACE);
}

function notes(data: readonly string[], roster: boolean): [string, string][] {
  requireInput(Array.isArray(data) && (roster ? data.length === 4 : data.length <= 8));
  requireInput(new Set(data).size === data.length);
  return Array.from(data, salt);
}

function rosterRoot(tickets: [string, string][], secret: [string, string]) {
  return poseidon11([PAYMENT_ROSTER, ...secret, ...tickets.flat()]).toString();
}

function recordRoot(records: [string, string][]) {
  return records.reduce((prior, [hi, lo]) => poseidon3([prior, hi, lo]), 0n).toString();
}

export function paymentPolicyRoot(tickets: readonly string[], policySalt: string): string {
  return rosterRoot(notes(tickets, true), salt(policySalt));
}

export function paymentEvidenceRoot(records: readonly string[]): string {
  return recordRoot(notes(records, false));
}

export interface PreparedProof {
  policy: Policy;
  /** Never serialize this field to the network. */
  input: CircuitSignals;
  publicSignals: PublicSignals;
}

/** The TS outcome is a cross-check. Only a valid proof attests to the result. */
export function proofInputs({ context, witness }: ProofRequest): PreparedProof {
  const [contextHi, contextLo] = digestLimbs(context);
  const policySalt = salt(witness.policySalt);
  const input: CircuitSignals = { policySalt, contextHi, contextLo };
  let policyRoot: string;
  let evidenceRoot: string;
  let outcome: number;
  if (witness.policy === "mission") {
    const reference = points(witness.reference);
    const samples = points(witness.samples);
    const evidenceSalt = salt(witness.evidenceSalt);
    requireInput(witness.policySalt !== witness.evidenceSalt);
    Object.assign(input, { reference, samples, evidenceSalt });
    policyRoot = routeRoot(reference, policySalt, MISSION_POLICY);
    evidenceRoot = routeRoot(samples, evidenceSalt, MISSION_TRACE);
    outcome = Number(
      samples.every(([, x, y], i) => {
        const [, rx, ry] = reference[i]!;
        return (x - rx) ** 2 + (y - ry) ** 2 <= 2500;
      }),
    );
  } else if (witness.policy === "payments") {
    const tickets = notes(witness.tickets, true);
    const records = notes(witness.records, false);
    policyRoot = rosterRoot(tickets, policySalt);
    evidenceRoot = recordRoot(records);
    outcome = witness.tickets.filter((ticket) => witness.records.includes(ticket)).length;
    while (records.length < 8) records.push(["0", "0"]);
    Object.assign(input, { tickets, records });
  } else {
    throw new ProofError("EVIDENCE_INCOMPLETE");
  }
  const binding = poseidon6([...policySalt, policyRoot, evidenceRoot, contextHi, contextLo]).toString();
  return {
    policy: witness.policy,
    input,
    publicSignals: [String(outcome), policyRoot, evidenceRoot, binding, contextHi, contextLo],
  };
}
