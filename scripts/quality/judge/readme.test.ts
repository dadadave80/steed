// SPDX-License-Identifier: GPL-3.0-only
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { xlm } from "@steed/schema";
import { returnedAmount } from "../../../apps/web/lib/receipts";
import { savedTransfers } from "../../../apps/web/lib/sample-transfers";
import { sampleDigest, sampleLink, samplePin, sampleReceipts } from "../../../apps/web/lib/samples";
import budget from "../../../examples/dispatch-budget/report.json";

const readme = readFileSync(new URL("../../../EARLIER-DEMOS.md", import.meta.url), "utf8");
const explorer = "https://stellar.expert/explorer/testnet/";
const lines = readme.split("\n");
const plain = (s: string) =>
  s
    .trim()
    .split("|")
    .slice(1, -1)
    .map((v) => v.trim());

test("all ten linked receipt rows match the exact cumulative amounts and new transfers", () => {
  const receipts = sampleReceipts();
  expect(receipts).toHaveLength(10);
  for (const r of receipts) {
    const header =
      "[" +
      r.agreement.id.slice(0, 6).toUpperCase() +
      " · " +
      r.revision +
      "](https://usesteed.vercel.app" +
      sampleLink(r.publicId) +
      ")";
    const matched = lines.filter((line) => line.includes(header));
    expect(matched).toHaveLength(1);
    const row = plain(matched[0]!);
    const amount = r.action === "close" ? returnedAmount(r) : r.delta;
    const link =
      "[" + BigInt(amount).toLocaleString("en-US") + "](" + explorer + "tx/" + r.confirmed!.hash + ")";
    expect(row.slice(2)).toEqual([
      r.principal ? xlm(r.principal.paid) : "—",
      xlm(r.fees.paid),
      xlm(r.fees.held),
      r.principal ? xlm(r.principal.held) : "—",
      xlm(returnedAmount(r)),
      link,
    ]);
  }
});

test("the ledger appendix links the pinned release, 29 settlement references and ten budget transactions", () => {
  for (const id of [
    samplePin.core,
    samplePin.mission.verifier,
    samplePin.payments.verifier,
    budget.budget.address,
  ])
    expect(readme).toContain("(" + explorer + "contract/" + id + ")");
  for (const hash of [samplePin.coreHash, samplePin.verifierHash, sampleDigest, budget.budget.wasmHash])
    expect(readme).toContain(hash);
  const seen = new Set<string>();
  function reference({ hash, stroops, ledger }: { hash: string; stroops: string; ledger: number }) {
    const link = "[`" + hash + "`](" + explorer + "tx/" + hash + ")";
    const matched = lines.filter((line) => line.includes(link));
    expect(matched).toHaveLength(1);
    const [height, , amount, target] = plain(matched[0]!);
    expect([height, amount, target]).toEqual([String(ledger), xlm(stroops), link]);
    expect(seen.has(hash)).toBe(false);
    seen.add(hash);
  }
  for (const r of sampleReceipts()) {
    const refs = savedTransfers(r.agreement.id)!;
    if (r.revision === 1) {
      reference(refs.funding);
      if (refs.seal) reference(refs.seal);
      for (const transfer of refs.principal) reference(transfer);
    }
    reference({ ...r.confirmed!, stroops: r.action === "close" ? returnedAmount(r) : r.delta });
  }
  expect(seen.size).toBe(29);
  for (const row of budget.transactions) reference(row);
  expect(seen.size).toBe(39);
});
