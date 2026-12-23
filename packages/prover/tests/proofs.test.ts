import { describe, expect, spyOn, test } from "bun:test";
import { resolve } from "node:path";
import { type CircuitSignals, wtns } from "snarkjs";
import { release } from "../scripts/paths";
import { type Policy, type ProofBundle, type ProofRequest, proofInputs } from "../src";
import { prove, verifyProof } from "../src/engine";
import { EXAMPLE_CONTEXT as context, exampleMission, examplePayments } from "../src/fixtures";

const file = (name: string) => Bun.file(resolve(release, name));
const witnessFor = (policy: Policy) => (policy === "mission" ? exampleMission() : examplePayments());

for (const policy of ["mission", "payments"] as const) {
  describe(`${policy} Groth16`, () => {
    test("the release vector binds all six signals and the policy key", async () => {
      const bundle = (await file(`${policy}.vector.json`).json()) as ProofBundle;
      const vk = await file(`${policy}.vk.json`).json();
      expect(await verifyProof(bundle, vk)).toBeTrue();
      const other = policy === "mission" ? "payments" : "mission";
      expect(await verifyProof(bundle, await file(`${other}.vk.json`).json())).toBeFalse();
      for (let i = 0; i < bundle.publicSignals.length; i++) {
        const altered = structuredClone(bundle);
        altered.publicSignals[i] = String(BigInt(altered.publicSignals[i]!) ^ 1n);
        expect(await verifyProof(altered, vk)).toBeFalse();
      }
      const replacement = proofInputs({ context: "01".repeat(32), witness: witnessFor(policy) });
      // Recomputing the correct binding for another context cannot re-use the old proof.
      expect(replacement.publicSignals[3]).not.toBe(bundle.publicSignals[3]);
      expect(await verifyProof({ ...bundle, publicSignals: replacement.publicSignals }, vk)).toBeFalse();
      const changed = proofInputs({
        context,
        witness: { ...witnessFor(policy), policySalt: "0a".repeat(32) },
      });
      expect(await verifyProof({ ...bundle, publicSignals: changed.publicSignals }, vk)).toBeFalse();
    }, 20_000);

    test("the Wasm rejects malformed private input without the TypeScript guards", async () => {
      const { input } = proofInputs({ context, witness: witnessFor(policy) });
      const wasm = await file(`${policy}.wasm`).bytes();
      const calculate = (signals: CircuitSignals) => wtns.calculate(signals, wasm, { type: "mem" });
      await calculate(input);
      const overflow = (1n << 128n).toString();
      const bad: CircuitSignals[] = [
        { contextHi: overflow },
        { contextLo: overflow },
        { policySalt: ["0", "0"] },
        { policySalt: ["5", overflow] },
      ];
      const replace = (name: string, row: number, col: number, value: string | number) => {
        const signals = structuredClone(input[name] as (string | number)[][]);
        signals[row]![col] = value;
        return { [name]: signals };
      };
      if (policy === "mission") {
        bad.push(
          replace("reference", 3, 0, 3),
          replace("samples", 10, 0, 12),
          replace("samples", 15, 3, 451),
          replace("samples", 2, 1, 50001),
          replace("reference", 9, 2, -1),
          { evidenceSalt: ["0", "0"] },
          { evidenceSalt: input.policySalt! },
        );
      } else {
        const [a, b, c] = input.records as string[][];
        const zero = ["0", "0"];
        bad.push(
          { tickets: [a!, b!, c!, a!] },
          { tickets: [a!, b!, c!, zero] },
          { records: [a!, b!, b!, zero, zero, zero, zero, zero] },
          { records: [a!, zero, c!, zero, zero, zero, zero, zero] },
          replace("records", 1, 1, overflow),
          replace("tickets", 2, 0, overflow),
        );
      }
      // circom_runtime logs code 4 to stderr in addition to throwing on expected rejections.
      const emit = console.error.bind(console);
      const spy = spyOn(console, "error").mockImplementation((...args) => {
        if (args[0] !== "ERROR: " || args[1] !== 4) emit(...args);
      });
      try {
        for (const patch of bad) {
          await expect(calculate({ ...input, ...patch })).rejects.toThrow("Assert Failed");
        }
      } finally {
        spy.mockRestore();
      }
    }, 20_000);
  });
}

async function fresh(witness: ProofRequest["witness"]) {
  const { policy } = witness;
  const assets = {
    wasm: await file(`${policy}.wasm`).bytes(),
    zkey: await file(`${policy}.zkey`).bytes(),
    vk: await file(`${policy}.vk.json`).json(),
  };
  const bundle = await prove({ context, witness }, assets);
  expect(await verifyProof(bundle, assets.vk)).toBeTrue();
  return bundle.publicSignals;
}

test("the 30 m × 40 m offset passes, 51 m and opposite corners fail", async () => {
  const boundary = exampleMission(40);
  boundary.samples[10]!.x += 30;
  expect((await fresh(boundary))[0]).toBe("1");
  expect((await fresh(exampleMission(51)))[0]).toBe("0");
  const corners = exampleMission(0);
  Object.assign(corners.reference[0]!, { x: -25000, y: -25000 });
  Object.assign(corners.samples[0]!, { x: 25000, y: 25000 });
  expect((await fresh(corners))[0]).toBe("0");
}, 30_000);

test("the same roster earns three then four, regardless of unrelated transfers", async () => {
  const partial = examplePayments();
  const extra = ["12", "34", "56", "78"].map((pair) => pair.repeat(32));
  const records = [...extra, ...partial.records];
  const [three, policyRoot, firstRoot] = await fresh({ ...partial, records });
  const [four, unchanged, nextRoot] = await fresh({
    ...partial,
    records: [...records, partial.tickets[3]!],
  });
  expect(three).toBe("3");
  expect(four).toBe("4");
  expect(policyRoot).toBe(unchanged);
  expect(firstRoot).not.toBe(nextRoot);
}, 30_000);
