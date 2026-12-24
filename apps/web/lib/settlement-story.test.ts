import { expect, test } from "bun:test";
import { sampleLink, sampleReceipts } from "./samples";
import { settlementStories, storyBalance } from "./settlement-story";

test("every outcome and earlier split links to its exact public revision", () => {
  const all = sampleReceipts();
  const cases = settlementStories();
  const seen = new Set();
  for (const item of cases) {
    for (const row of [item.latest, item.first]) {
      if (!row) continue;
      const record = all.find((r) => r.publicId === row.publicId)!;
      expect(row).toEqual(storyBalance(record));
      expect(sampleLink(row.publicId)).toBe(
        "/examples/" + item.name + (row === item.first ? "?revision=1" : ""),
      );
      expect(row.parts.reduce((n, p) => n + Number(p.value), 0)).toBe(Number(row.amount));
      expect(row.parts.reduce((n, p) => n + p.share, 0)).toBeCloseTo(1, 8);
      seen.add(row.hash);
    }
  }
  expect(seen.size).toBe(10);
  const bad = { ...all[0]!, fees: { ...all[0]!.fees, paid: "1" } };
  expect(() => storyBalance(bad)).toThrow();
});
