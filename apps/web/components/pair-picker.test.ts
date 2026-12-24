import { expect, test } from "bun:test";
import { receiptId, receiptLink } from "../lib/receipts";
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
test("verification and comparison resolve every saved revision and the settlement and transfer anchors", () => {
  for (const { id, path } of saved) {
    expect(receiptLink(id, origin, saved)).toEqual({ id, href: path, saved: true });
    for (const route of [path, "/r/" + id])
      for (const prefix of ["", origin])
        for (const anchor of ["", "#check", "#transactions"]) {
          const value = prefix + route + anchor;
          expect(receiptLink(value, origin, saved)).toEqual({ id, href: path + anchor, saved: true });
          const other = id === payment ? delivery : payment;
          expect(pairTarget([value, other], origin, saved, true)).toEqual({
            href: "/receipts/compare?ids=" + id + "," + other,
          });
        }
  }
  expect(receiptLink(origin + "/r/" + a + "#check", origin, saved)).toEqual({
    id: a,
    href: "/r/" + a + "#check",
    saved: false,
  });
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
    "/examples/payments?revision=1&revision=1",
    "/examples/payments?revision=1&other=value",
    "/examples/payments?revision=1#unrelated",
    "/examples/payments#check#check",
    "/examples/payments#transactions#check",
    "/examples/delivery#check#transactions",
    "/examples/delivery#transactions?revision=1",
    "https://foreign.invalid/examples/delivery#transactions",
    "/examples/payments?revision=1#check?param=2",
    "https://user:pass@demo.invalid/examples/delivery",
    "https://demo.invalid@foreign.invalid/examples/payments",
    "http://demo.invalid/examples/payments",
    "//demo.invalid/examples/clean",
    "https://demo.invalid:9443/examples/clean",
    "https://foreign.invalid/examples/clean#check",
    "/untouched/../r/" + a,
    "/r/" + a + "?revision=1",
    "/r/" + a + "?ignored=1#check",
    "/r/" + a + ",second",
    "javascript:alert(1)",
  ]) {
    expect(receiptId(v, origin)).toBeNull();
    expect(receiptLink(v, origin, saved)).toBeNull();
    expect(pairTarget([b, v], origin, saved, false)).toMatchObject({ field: 1 });
  }
});
