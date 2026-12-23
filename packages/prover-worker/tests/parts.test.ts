import { expect, test } from "bun:test";
import { assetParts, fetchParts } from "../src/parts";

test("the hosted delivery reassembles exact bytes in order and keeps individual requests below the cap", async () => {
  const original = Uint8Array.from({ length: 4_833_237 }, (_, i) => i % 251);
  const file = "payments.zkey";
  const parts = assetParts(file, original.length, true);
  expect(parts.length).toBe(2);
  const read = async (name: string, max: number) => {
    const part = parts.find((p) => p.file === name)!;
    expect(max).toBeLessThanOrEqual(4_194_304);
    return original.slice(part.start, part.start + max);
  };
  const rebuilt = await fetchParts(file, original.length, true, read);
  expect(Buffer.compare(original, rebuilt)).toBe(0);
  expect(assetParts(file, original.length, false)).toEqual([
    { file, start: 0, length: original.length },
  ]);
  await expect(fetchParts(file, original.length, true, async () => new Uint8Array(4))).rejects.toThrow(
    "ARTIFACT_MISMATCH",
  );
});
test("small proof assets keep stable paths", () => {
  expect(assetParts("worker.js", 189, true)).toEqual([{ file: "worker.js", start: 0, length: 189 }]);
  for (const n of [0, NaN, 16_777_217]) expect(() => assetParts("x", n, true)).toThrow();
});
