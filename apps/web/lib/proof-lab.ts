import { missionTrace, missionWitness, REFERENCE, sampleDistance } from "@steed/mission";
import type { ProofBundle, ProofRequest } from "@steed/prover/signals";
import { entitlement, feeCap, TERMS } from "@steed/schema";

export type Experiment =
  { policy: "mission"; metres: number } | { policy: "payments"; confirmed: readonly boolean[] };

export function labTrace(metres: number) {
  if (!Number.isInteger(metres) || metres < 0 || metres > 100)
    throw new RangeError("Choose a whole distance between 0 and 100 metres.");
  return missionTrace(false).map((sample, i) => {
    const point = REFERENCE[i]!;
    return point.index === TERMS.deviationIndex ? { ...point, y: point.y + metres } : sample;
  });
}

export function distances(metres: number) {
  return labTrace(metres).map((p, i) => sampleDistance(p, REFERENCE[i]!));
}

export function projection(input: Experiment) {
  if (
    input.policy === "payments" &&
    (input.confirmed.length !== TERMS.count ||
      input.confirmed.some((value) => typeof value !== "boolean"))
  )
    throw new RangeError("Expected four tickets.");
  const result =
    input.policy === "mission"
      ? Number(distances(input.metres).every((n) => n <= TERMS.tolerance))
      : input.confirmed.filter(Boolean).length;
  const fee = entitlement(input.policy, result);
  return { result, fee, held: feeCap(input.policy) - fee };
}

function randomDigest() {
  return Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

// This context is fresh and unbound to any agreement. Lab proofs cannot be
// mistaken for a claim about a funded delivery, transfer, or handoff.
export function labRequest(input: Experiment): ProofRequest {
  projection(input);
  const context = randomDigest();
  const policySalt = randomDigest();
  if (input.policy === "mission") {
    const witness = missionWitness(false, policySalt, randomDigest());
    return { context, witness: { ...witness, samples: labTrace(input.metres) } };
  }
  const tickets = Array.from({ length: TERMS.count }, randomDigest);
  const records = tickets.filter((_, i) => input.confirmed[i]);
  return { context, witness: { policy: "payments", tickets, records, policySalt } };
}

// Keep the altered outcome within its valid range so the verifier evaluates it.
export function changedOutcome(bundle: ProofBundle): ProofBundle {
  const cap = bundle.policy === "mission" ? 1 : TERMS.count;
  const n = Number(bundle.publicSignals[0]);
  const publicSignals: ProofBundle["publicSignals"] = [...bundle.publicSignals];
  publicSignals[0] = String(n === cap ? n - 1 : n + 1);
  return { ...bundle, publicSignals };
}
