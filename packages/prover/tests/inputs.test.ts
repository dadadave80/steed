import { describe, expect, test } from "bun:test";
import missionBundle from "../../../circuits/release/mission.vector.json";
import paymentsBundle from "../../../circuits/release/payments.vector.json";
import {
  digestLimbs,
  matchesStatement,
  missionEvidenceRoot,
  missionPolicyRoot,
  type ProofBundle,
  paymentEvidenceRoot,
  paymentPolicyRoot,
  proofInputs,
  validBundle,
  validSignals,
} from "../src";
import { EXAMPLE_CONTEXT as context, exampleMission, examplePayments } from "../src/fixtures";

describe("canonical claim and transfer encoding", () => {
  test("unreduced big-endian limbs, including the full high half", () => {
    expect(digestLimbs(`${"ff".repeat(16) + "00".repeat(15)}01`)).toEqual([
      String(2n ** 128n - 1n),
      "1",
    ]);
    for (const hex of ["", `${context}0`, context.toUpperCase(), `0x${context}`, context.slice(1)]) {
      expect(() => digestLimbs(hex)).toThrow("EVIDENCE_INCOMPLETE");
    }
  });

  test("only canonical scalar and proof representations", () => {
    expect(validBundle(missionBundle)).toBeTrue();
    expect(validBundle(paymentsBundle)).toBeTrue();
    expect(validBundle({ ...missionBundle, witness: "private" })).toBeFalse();
    expect(validBundle({ ...paymentsBundle, policy: "mission" })).toBeFalse();
    const wrong = structuredClone(missionBundle);
    wrong.proof.pi_b[2]![0] = "0";
    expect(validBundle(wrong)).toBeFalse();
    for (const malformed of ["02", "-1", "1.0", " 1", "0x10", "1".repeat(78), String(1n << 128n)]) {
      const values = missionBundle.publicSignals.slice();
      values[4] = malformed;
      expect(validSignals("mission", values)).toBeFalse();
    }
    expect(validSignals("payments", ["3", "0", "1", "1", "0", "0", "0"])).toBeFalse();
  });

  test("signal order and application binding agree with both release vectors", () => {
    for (const witness of [exampleMission(), examplePayments()]) {
      const bundle = (witness.policy === "mission" ? missionBundle : paymentsBundle) as ProofBundle;
      const { publicSignals } = proofInputs({ context, witness });
      expect(publicSignals).toEqual(bundle.publicSignals);
      const expected = {
        context,
        policy: witness.policy,
        outcome: Number(publicSignals[0]),
        policyRoot: publicSignals[1],
        evidenceRoot: publicSignals[2],
      };
      expect(matchesStatement(bundle, expected)).toBeTrue();
      expect(matchesStatement(bundle, { ...expected, outcome: expected.outcome + 1 })).toBeFalse();
      expect(matchesStatement(bundle, { ...expected, policyRoot: "0" })).toBeFalse();
      expect(matchesStatement(bundle, { ...expected, context: "fe".repeat(32) })).toBeFalse();
    }
  });
});

describe("mission", () => {
  test("sample 11 changes evidence, never the committed route", () => {
    const cases = [0, 50, 51, 75].map((offset) =>
      proofInputs({ context, witness: exampleMission(offset) }),
    );
    expect(cases.map((c) => c.publicSignals[0])).toEqual(["1", "1", "0", "0"]);
    expect(new Set(cases.map((c) => c.publicSignals[1])).size).toBe(1);
    expect(new Set(cases.map((c) => c.publicSignals[2])).size).toBe(4);
    const witness = exampleMission();
    expect(missionPolicyRoot(witness.reference, witness.policySalt)).toBe(cases[3]!.publicSignals[1]);
    expect(missionEvidenceRoot(witness.samples, witness.evidenceSalt)).toBe(cases[3]!.publicSignals[2]);
  });
  test("missing, repeated, reordered, late and out-of-range observations fail", () => {
    const { samples, evidenceSalt } = exampleMission();
    const changed = (partial: object) => [{ ...samples[0]!, ...partial }, ...samples.slice(1)];
    for (const invalid of [
      samples.slice(1),
      [samples[0]!, ...samples.slice(0, -1)],
      [...samples].reverse(),
      changed({ t: 1 }),
      changed({ x: 25001 }),
      changed({ y: -25001 }),
      changed({ x: 0.1 }),
    ])
      expect(() => missionEvidenceRoot(invalid, evidenceSalt)).toThrow("EVIDENCE_INCOMPLETE");
  });
});

describe("payments", () => {
  test("a confirmed fourth transfer adds one. An unrelated payment adds none", () => {
    const partial = examplePayments();
    const full = examplePayments(true);
    const mixed = { ...partial, records: [...partial.records, "aa".repeat(32)] };
    const candidates = [partial, full, mixed, { ...partial, records: [] }];
    expect(candidates.map((witness) => proofInputs({ context, witness }).publicSignals[0])).toEqual([
      "3",
      "4",
      "3",
      "0",
    ]);
    expect(paymentPolicyRoot(partial.tickets, partial.policySalt)).toBe(
      paymentsBundle.publicSignals[1]!,
    );
    expect(paymentEvidenceRoot(partial.records)).toBe(paymentsBundle.publicSignals[2]!);
    expect(paymentEvidenceRoot([...partial.records].reverse())).not.toBe(
      paymentsBundle.publicSignals[2]!,
    );
    expect(paymentEvidenceRoot([])).toBe("0");
  });
  test("right padding, source uniqueness and a four-ticket roster", () => {
    const { records, policySalt } = examplePayments();
    const duplicate = [...records, records[2]!];
    for (const invalid of [
      duplicate,
      ["00".repeat(32)],
      Array.from({ length: 9 }, (_, i) => "0".repeat(63) + (i + 1)),
    ]) {
      expect(() => paymentEvidenceRoot(invalid)).toThrow("EVIDENCE_INCOMPLETE");
    }
    for (const invalid of [records, duplicate]) {
      expect(() => paymentPolicyRoot(invalid, policySalt)).toThrow("EVIDENCE_INCOMPLETE");
    }
  });
});
