import { describe, expect, test } from "bun:test";
import { type ProofBundle, proofInputs, validSignals } from "@steed/prover";
import { TERMS, XLM } from "@steed/schema";
import {
  changedOutcome,
  distances,
  type Experiment,
  labRequest,
  labTrace,
  projection,
} from "./proof-lab";

function check(input: Experiment, expected: number) {
  const request = labRequest(input);
  const actual = proofInputs(request);
  expect(actual.policy).toEqual(input.policy);
  expect(actual.publicSignals[0]).toEqual(String(expected));
  expect(projection(input).result).toEqual(expected);
  const original = { policy: input.policy, publicSignals: actual.publicSignals } as ProofBundle;
  const changed = changedOutcome(original);
  expect(original.publicSignals[0]).toBe(String(expected));
  expect(changed.publicSignals[0]).not.toBe(original.publicSignals[0]);
  expect(changed.publicSignals.slice(1)).toEqual(original.publicSignals.slice(1));
  expect(validSignals(input.policy, changed.publicSignals)).toBe(true);
}
describe("Proof lab", () => {
  test("the 11th sample moves exactly one metre across the threshold", () => {
    for (const metres of [0, 49, 50, 51, 75, 100]) {
      const input = { policy: "mission", metres } as const;
      const d = distances(metres);
      expect(d).toHaveLength(16);
      expect(d[10]).toBe(metres);
      expect(d.every((v, i) => i === 10 || v < 10)).toBe(true);
      const inside = metres <= TERMS.tolerance;
      check(input, Number(inside));
      expect(projection(input).fee).toBe((inside ? 100n : 75n) * XLM);
      expect(projection(input).held).toBe((inside ? 0n : 25n) * XLM);
    }
    expect(
      labTrace(50)
        .filter((p, i) => p.y !== labTrace(51)[i]!.y)
        .map((p) => p.index),
    ).toEqual([11]);
    for (const metres of [-1, 101, NaN, 51.1]) expect(() => labTrace(metres)).toThrow();
  });
  test("all sixteen payment subsets use distinct evidence, including zero matches", () => {
    for (let mask = 0; mask < 16; mask++) {
      const confirmed = Array.from({ length: 4 }, (_, i) => Boolean(mask & (1 << i)));
      const count = confirmed.filter(Boolean).length;
      const input = { policy: "payments", confirmed } as const;
      check(input, count);
      expect(projection(input).fee).toBe(BigInt(count) * XLM);
      expect(projection(input).held).toBe(BigInt(4 - count) * XLM);
    }
    expect(() => labRequest({ policy: "payments", confirmed: [true] })).toThrow();
  });
  test("successive runs have independent contexts and commitments", () => {
    for (const input of [
      { policy: "mission", metres: 51 },
      { policy: "payments", confirmed: [true, true, false, true] },
    ] as const) {
      const a = labRequest(input),
        b = labRequest(input);
      expect(a.context).not.toBe(b.context);
      expect(a.witness.policySalt).not.toBe(b.witness.policySalt);
      expect(proofInputs(a).publicSignals[1]).not.toBe(proofInputs(b).publicSignals[1]);
    }
  });
});
