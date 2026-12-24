import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup as render } from "react-dom/server";
import { savedTransfers } from "../lib/sample-transfers";
import {
  comparisonRequest,
  example,
  expiryComparison,
  sampleLink,
  samplePin,
  sampleReceipts,
} from "../lib/samples";
import { Statement } from "./receipt";
import { CompareReceipts, ReceiptIndex } from "./receipt-index";

const base = "https://stellar.expert/explorer/testnet/";

function statement(name: string, revision?: string) {
  const data = example(name, revision)!;
  return render(
    createElement(Statement, {
      ...data,
      samplePath: "/examples/" + name,
      imported: true,
      pin: samplePin,
    }),
  );
}

test("each saved receipt shows exact contract and ledger links only through that revision", () => {
  const seen = new Set<string>();
  const gallery = render(
    createElement(ReceiptIndex, {
      saved: sampleReceipts(),
      pin: samplePin,
      compareExpiry: expiryComparison(),
    }),
  );
  expect(gallery).toContain('href="' + expiryComparison() + '"');
  expect(gallery).toContain('href="/docs#fresh-delivery"');
  expect(gallery.match(/· Superseded/g)).toHaveLength(4);
  for (const r of sampleReceipts()) {
    const name = sampleLink(r.publicId)!.slice("/examples/".length).split("?")[0]!;
    const current = example(name)!;
    const html = statement(name, String(r.revision));
    expect(gallery).toContain(base + "tx/" + r.confirmed!.hash);
    expect(html).toContain(">" + samplePin.core + "</span>");
    expect(html).toContain(">" + samplePin.coreHash + "</span>");
    expect(html).toContain(base + "contract/" + samplePin.core);
    expect(html.includes("Superseded by revision")).toBe(r.revision < current.head.revision);
    const refs = savedTransfers(r.agreement.id)!;
    const transfers = [refs.funding, ...refs.principal, ...(refs.seal ? [refs.seal] : [])];
    const claims = [current.head, ...current.archive.history].map((item) => item.confirmed!);
    const expected = [...transfers, ...claims]
      .filter((tx) => tx.ledger <= r.confirmed!.ledger)
      .sort((a, b) => a.ledger - b.ledger);
    const section = html.split('id="transactions"')[1]!.split("</section>")[0]!;
    expect(Array.from(section.match(/\/tx\/[a-f0-9]{64}/g) ?? [])).toEqual(
      expected.map(({ hash }) => "/tx/" + hash),
    );
    for (const { hash } of expected) {
      expect(section).toContain(">" + hash + "</span>");
      seen.add(hash);
    }
  }
  expect(seen.size).toBe(29);
});

test("the archive explains both historical claims and the three distinct refunds", () => {
  expect(statement("delivery", "1")).toContain("Superseded by revision 2 · 25 XLM returned");
  expect(statement("payments", "1")).toContain("Superseded by revision 2 · 4 XLM in fees paid to date");
  expect(statement("missing-handoff")).toContain("1,000,000,000 stroops");
  expect(statement("missing-handoff")).not.toContain("Handoff recorded");
  expect(statement("partial-refund")).toContain("110,000,000 stroops");
  const unfiled = statement("unfiled-correction");
  expect(unfiled).toContain("10,000,000 stroops");
  expect(unfiled.match(/Stipend sent<small>/g)).toHaveLength(4);
  expect(statement("unfiled-correction", "1").match(/Stipend sent<small>/g)).toHaveLength(3);
  for (const ids of [
    expiryComparison().split("=")[1]!.split(","),
    ["unfiled-correction", "partial-refund"].map((key) => example(key)!.head.publicId),
  ]) {
    const table = render(createElement(CompareReceipts, comparisonRequest(ids.join(","), true)));
    expect(table).toContain("Why 11 XLM or 1 XLM?");
    expect(table).toContain("3 sent");
    expect(table).toContain("4 sent");
    expect(table).toContain("Principal returned");
    expect(table).not.toContain("Before");
  }
});

test("an imported copy never reads the ledger automatically or borrows archive transfers", () => {
  const { archive } = example("payments")!;
  for (const pin of [samplePin, null]) {
    const html = render(createElement(Statement, { archive, pin, imported: true }));
    expect(html).not.toContain("Checking the current revision on Stellar");
    expect(html).not.toContain("Escrow funded");
    expect(html).toContain("Current state unknown");
    expect(html.includes(base + "contract/")).toBe(!!pin);
  }
});
