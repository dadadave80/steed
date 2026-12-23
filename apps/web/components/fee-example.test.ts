import { expect, test } from "bun:test";
import { XLM, xlm } from "@steed/schema";
import { parseReceipt, ReceiptError } from "@steed/sdk/check";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { withFee } from "../lib/copied-fee";
import { example, samplePin } from "../lib/samples";
import { FeeExample } from "./fee-example";

const examples = {
  pin: samplePin,
  flight: example("delivery", "1")!.archive.receipt,
  payments: example("payments", "1")!.archive.receipt,
};

test("only the earned fee passes even when every split balances", () => {
  for (const original of [examples.flight, examples.payments]) {
    const snapshot = JSON.stringify(original);
    for (let i = 1; i <= Number(xlm(original.fees.funded)); i++) {
      const copy = withFee(original, i);
      expect(BigInt(copy.fees.held) + BigInt(copy.fees.paid)).toBe(BigInt(original.fees.funded));
      expect(copy.proof).toBe(original.proof);
      if (BigInt(i) * XLM === BigInt(original.delta)) {
        expect(parseReceipt(copy)).toEqual(original);
      } else expect(() => parseReceipt(copy)).toThrow(ReceiptError);
    }
    for (const bad of [-1, 0, 0.1, 101, NaN, Infinity]) expect(() => withFee(original, bad)).toThrow();
    expect(JSON.stringify(original)).toBe(snapshot);
  }
  expect(() => withFee(example("payments")!.archive.receipt, 4)).toThrow();
});

test("a keyboard-operable example separates the original, copy and ledger", () => {
  const html = renderToStaticMarkup(createElement(FeeExample, { examples }));
  for (const label of [
    "Bay delivery",
    "Stipend payments",
    "Your copy",
    "Use original fee",
    "Fee on your copy",
    "100 XLM",
    "Check the copy",
    "no payment or ledger request",
    'type="range"',
    'role="status"',
  ])
    expect(html).toContain(label);
  expect(html).not.toContain("Copy rejected");
});
