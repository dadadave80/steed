import { expect, test } from "bun:test";
import { receiptId } from "../lib/receipts";
import { example, sampleLink, sampleReceipts } from "../lib/samples";
import { pairTarget } from "./pair-picker";

const origin = "https://demo.invalid";
const saved = sampleReceipts().map(({ publicId }) => ({ id: publicId, path: sampleLink(publicId)! }));
const a = "0".repeat(38);
const b = "a".repeat(38);
const payment = example("payments", "1")!.archive.receipt.publicId;
const delivery = example("delivery")!.head.publicId;

test("same origin links and public IDs navigate to the pair without sending pasted strings", () => {
  expect(pairTarget([" " + origin + "/r/" + b, " /r/" + a + " "], origin, saved, false)).toEqual({
    href: "/receipts/compare?ids=" + b + "," + a,
  });
  for (const archive of [true, false]) {
    expect(
      pairTarget(
        [origin + "/examples/payments?revision=1", "/examples/delivery"],
        origin,
        saved,
        archive,
      ),
    ).toEqual({ href: "/receipts/compare?ids=" + payment + "," + delivery });
    expect(pairTarget([payment, payment], origin, saved, archive)).toMatchObject({ field: 1 });
  }
  expect(pairTarget([a, delivery], origin, saved, false)).toMatchObject({ field: 1 });
  expect(pairTarget([b, a], origin, saved, true)).toMatchObject({ field: 0 });
});
test("comparison rejects unrelated routes, secrets, credential-bearing URLs, off-site links and extra URL state", () => {
  const secretShape = "S" + "A".repeat(55);
  for (const v of [
    secretShape,
    "/r/" + secretShape,
    "https://foreign.invalid/r/" + a,
    "https://user:pass@demo.invalid/r/" + a,
    origin + "/r/" + a + "?data=bad",
    origin + "/r/" + a + "#section",
    "/payments/" + a,
    "/examples/clean?revision=900",
    "/r/" + a + ",second",
    "javascript:alert(1)",
  ]) {
    expect(receiptId(v, origin)).toBeNull();
    expect(pairTarget([b, v], origin, saved, false)).toMatchObject({ field: 1 });
  }
});
