import { describe, expect, test } from "bun:test";
import { checkArchive, parseArchive } from "@steed/sdk/check";
import { example, sampleLink, samplePin } from "./samples";

describe("Public Testnet examples", () => {
  test("only known runs and exact revisions can be read", () => {
    for (const name of ["deployment", "prototype", "__proto__", "toString", ""]) {
      expect(example(name)).toBeNull();
    }
    for (const rev of ["0", "3", "2.0", "01", "", ["1"]]) expect(example("delivery", rev)).toBeNull();
    expect(example("clean", "2")).toBeNull();
    expect(sampleLink("private")).toBeNull();
  });
  test("history is complete and each revision has a stable public route", async () => {
    for (const name of [
      "clean",
      "delivery",
      "payments",
      "missing-handoff",
      "partial-refund",
      "unfiled-correction",
    ]) {
      const { archive, head } = example(name)!;
      const result = await checkArchive(archive, { pin: samplePin });
      expect(result.economics).toBe("valid");
      expect(result.ledger).toBe("unavailable");
      expect(sampleLink(head.publicId)).toBe("/examples/" + name);
      for (const record of archive.history) {
        const previous = example(name, String(record.revision))!;
        expect(previous.head.publicId).toBe(head.publicId);
        expect(previous.archive.receipt.publicId).toBe(record.publicId);
        expect(sampleLink(record.publicId)).toBe("/examples/" + name + "?revision=" + record.revision);
        expect(parseArchive(previous.archive).history.length).toBe(record.revision - 1);
      }
    }
  });
  test("a delivery and a repair have different rules for held fees", () => {
    expect(example("clean")!.head.fees.paid).toBe("1000000000");
    expect(example("delivery", "1")!.archive.receipt.fees.held).toBe("250000000");
    expect(example("delivery")!.head.fees.refunded).toBe("250000000");
    expect(example("payments", "1")!.archive.receipt.fees.paid).toBe("30000000");
    expect(example("payments")!.head.delta).toBe("10000000");
  });
});

test("saved comparison accepts only two distinct public revisions", async () => {
  const { examplePair, sampleReceipts } = await import("./samples");
  const id = example("delivery")!.head.publicId;
  const second = example("payments", "1")!.archive.receipt.publicId;
  expect(sampleReceipts()).toHaveLength(10);
  expect(examplePair([id, second])).toHaveLength(2);
  expect(examplePair([id, id])).toBeUndefined();
  expect(examplePair([id, "unknown"])).toBeUndefined();
});
