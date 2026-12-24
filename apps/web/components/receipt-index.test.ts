import { expect, test } from "bun:test";
import { allocation, type Receipt, TERMS } from "@steed/schema";
import { createElement } from "react";
import { renderToStaticMarkup as render } from "react-dom/server";
import { comparison, initialPair, publicPair, receiptSelection } from "../lib/receipts";
import { comparisonRequest, example, samplePaths, sampleReceipts } from "../lib/samples";
import { mediumDate } from "./parts";
import { CompareReceipts, matchesSearch, ReceiptIndex } from "./receipt-index";

const clean = example("clean")!.head;
const off = example("delivery", "1")!.archive.receipt;
const close = example("delivery")!.head;
const three = example("payments", "1")!.archive.receipt;
const four = example("payments")!.head;
const entry = (r: Receipt) => ({ r, kind: r.agreement.kind, agreementId: r.agreement.id });
const savedPair = (first: Receipt, second: Receipt) =>
  comparisonRequest(first.publicId + "," + second.publicId, true);
const page = (first: Receipt, second: Receipt) =>
  render(createElement(CompareReceipts, savedPair(first, second)));

test("ledger timestamps render identically in Bun and browsers regardless of CLDR punctuation", () => {
  expect(mediumDate(1798020078)).toBe("23 Dec 2026, 10:01:18 UTC");
  expect(mediumDate(Date.UTC(2027, 0, 1, 0, 0, 4) / 1000)).toBe("01 Jan 2027, 00:00:04 UTC");
});

test("saved examples work without a workspace and preselect mixed, separate flight or linked payment pairs", () => {
  const saved = sampleReceipts();
  const paths = samplePaths();
  const html = render(createElement(ReceiptIndex, { saved, paths }));
  for (const r of saved) expect(html).toContain('href="' + paths[r.publicId] + '"');
  expect(html).toContain("/receipts/compare?ids=" + close.publicId + "," + four.publicId);
  const controls = html.match(/<input type="checkbox"[^>]*>/g)!;
  expect(controls).toHaveLength(10);
  expect(controls.filter((c) => c.includes("checked="))).toHaveLength(2);
  // No native selection before hydration can silently diverge from the comparison link.
  expect(controls.filter((c) => c.includes("disabled="))).toHaveLength(10);
  const rows = saved.map(entry);
  const hydrated = receiptSelection(rows, null);
  expect(rows.filter((r) => hydrated.option(r).blocked)).toHaveLength(8);
  expect(controls.every((c) => c.includes("aria-label=") && c.includes("aria-describedby="))).toBeTrue();
  expect(initialPair([close, clean, off].map(entry))).toEqual([clean.publicId, off.publicId]);
  expect(initialPair([close, off].map(entry))).toEqual([off.publicId, close.publicId]);
  expect(initialPair([four, three].map(entry))).toEqual([three.publicId, four.publicId]);
  const mixed = page(four, close);
  expect(mixed).toContain("One settlement contract");
  expect(mixed).toContain("returns unused funds at close");
  expect(mixed).not.toContain("at expiry");
  expect(mixed.indexOf("Delivery</span>")).toBeLessThan(mixed.indexOf("Disbursement</span>"));
});

test("one compact heading row identifies the cases while receipt links scroll with the details", () => {
  for (const [html, left, right] of [
    [page(three, off), "Delivery", "Disbursement"],
    [page(off, clean), "Off route", "Inside"],
    [page(four, three), "Before", "After"],
    [page(off, close), "Before", "After"],
  ] as const) {
    const heading = html.match(/<thead>.*?<\/thead>/g)!;
    expect(heading).toHaveLength(1);
    expect(heading[0]!.match(/scope="col"/g)).toHaveLength(3);
    expect(heading[0]!.replace(/<[^>]+>/g, "")).toBe("Agreement" + left + right);
    const links = html.match(/<tbody><tr><th scope="row">Receipt<\/th>.*?<\/tr>/)![0];
    expect(links.match(/href="\/r\//g)).toHaveLength(2);
    expect(links.match(/<small aria-hidden="true">/g)).toHaveLength(2);
    expect(links.match(/<span class="sr-only">, (Flight|Payment) [A-F0-9]{6}<\/span>/g)).toHaveLength(2);
    expect(links).toContain("Historical");
  }
});

test("equal results on independent agreements have distinct headings without implying a revision", () => {
  for (const sample of [clean, three]) {
    const saved = ["8", "9"].map((prefix) => ({
      receipt: {
        ...close,
        publicId: "local_receipt_" + prefix,
        revision: 1,
        previous: null,
        agreement: { ...sample.agreement, network: "local", id: prefix.repeat(64) },
        keyHash: sample.keyHash,
        fees: allocation(BigInt(sample.fees.funded), 0n, true),
        principal: sample.principal && allocation(BigInt(sample.principal.funded), 0n, true),
        confirmed: null,
        settledAt: sample.agreement.claimEnd,
      } satisfies Receipt,
      history: [],
      historical: false,
    }));
    const ids = saved.map(({ receipt }) => receipt.publicId);
    const html = render(createElement(CompareReceipts, { ids, saved }));
    const name = sample.agreement.kind === "mission" ? "Flight" : "Payment";
    const heading = html.match(/<thead>.*?<\/thead>/)![0];
    expect(heading.replace(/<[^>]+>/g, "")).toBe("Agreement" + name + " A" + name + " B");
  }
});

test("search matches a ledger, contract agreement or outcome without matching amounts inside hashes", () => {
  const receipts = sampleReceipts();
  const find = (terms: string) =>
    receipts
      .filter((r) => matchesSearch({ ...entry(r), ref: r.agreement.kind }, terms.split(" ")))
      .map((r) => r.publicId);
  expect(find(String(off.confirmed!.ledger))).toEqual([off.publicId]);
  expect(find(off.confirmed!.hash)).toEqual([off.publicId]);
  expect(find(off.agreement.id.slice(0, 6))).toEqual([close.publicId, off.publicId]);
  expect(find("25 held")).toEqual([off.publicId]);
  expect(find("100 returned")).toEqual([example("missing-handoff")!.head.publicId]);
  expect(find("11 refund")).toEqual([example("partial-refund")!.head.publicId]);
  expect(find("1 refund")).toEqual([example("unfiled-correction")!.head.publicId]);
  expect(find("no such receipt")).toEqual([]);
});

test("unchecking either selection keeps its partner, allows a replacement and rejects a third receipt", () => {
  const rows = [close, four, clean, three, off].map(entry);
  const pair = receiptSelection(rows, null);
  expect(pair.option(entry(clean)).blocked).toBeTrue();
  const one = receiptSelection(rows, pair.option(entry(four)).next);
  expect(one.ready).toBeFalse();
  expect(one.ids).toEqual([close.publicId]);
  expect(one.option(entry(off)).blocked).toBeFalse();
  const flights = receiptSelection(rows, one.option(entry(clean)).next);
  expect(flights.ids).toEqual([close.publicId, clean.publicId]);
  const latest = receiptSelection(rows, pair.option(entry(close)).next);
  expect(latest.ids).toEqual([four.publicId]);
  expect(readyIds(latest.option(entry(three)).next)).toEqual([four.publicId, three.publicId]);
  expect(readyIds([])).toEqual([]);
  function readyIds(choice: string[]) {
    return receiptSelection(rows, choice).ids;
  }
});

test("flight comparison separates the two claims, their bonus amounts and a later refund", () => {
  const html = page(clean, off);
  expect(html).toContain("Two deliveries, one bonus");
  expect(html).toContain("Same settlement contract");
  expect(html.match(/Delivered · 75 XLM/g)).toHaveLength(2);
  expect(html).toContain("25 XLM paid");
  expect(html).toContain("25 XLM held");
  expect(html).toContain("Historical");
  for (const r of [clean, off]) expect(html).toContain("/tx/" + r.confirmed!.hash);
  expect(html).not.toContain("/tx/" + close.confirmed!.hash);
  const returned = page(close, clean);
  expect(returned).toContain("25 XLM returned");
  expect(returned).not.toContain("25 XLM held");
  expect(returned).toContain("/tx/" + off.confirmed!.hash);
  expect(returned).toContain("/tx/" + close.confirmed!.hash);
});
test("a refund is the second revision of one flight, separate from an independent second flight", () => {
  for (const html of [page(off, close), page(close, off)]) {
    expect(html).toContain("The route bonus returned");
    expect(html).toContain("operator kept the 75 XLM delivery fee");
    expect(html).toContain("sponsor recovered 25 XLM at close.");
    expect(html).not.toContain("when the filing window closed");
    expect(html).toContain("25 XLM returned");
    expect(html).toContain("25 XLM held");
    expect(html.indexOf("/r/" + off.publicId)).toBeLessThan(html.indexOf("/r/" + close.publicId));
    expect(html).not.toContain("Two flights");
  }
  const ids = [off.publicId, close.publicId];
  const broken = savedPair(off, close).saved!;
  broken[1]!.history = [];
  expect(comparison(ids, broken)).toBeNull();
});

test("a partial payment shows the earlier transfer cutoff separately from the claim deadline", () => {
  for (const other of [four, clean]) {
    const html = page(three, other);
    const timing = (label: string) => html.match(new RegExp(label + "</th>(.*?)</tr>"))![1];
    expect(html).toContain("Transfers must finish before the work deadline");
    expect(timing("Work deadline")).toContain(mediumDate(three.agreement.workEnd));
    expect(timing("Claim deadline")).toContain(mediumDate(three.agreement.claimEnd));
    expect(three.agreement.claimEnd - three.agreement.workEnd).toBe(300);
  }
});

test("the repair is chronological in either URL order and labels cumulative and new fees", () => {
  for (const html of [page(three, four), page(four, three)]) {
    expect(html).toContain("3 of 4 to 4 of 4");
    expect(html).toContain("Historical");
    expect(html).toContain("Fee paid</th><td>3 XLM</td><td>4 XLM</td>");
    expect(html).toContain("New fee this revision</th><td>3 XLM</td><td>1 XLM</td>");
    expect(html).toContain("Principal sent</th><td>30 XLM</td><td>40 XLM</td>");
    expect(html).toContain("Open each receipt to check");
    expect(html).not.toContain("verified");
    expect(html.indexOf("/r/" + three.publicId)).toBeLessThan(html.indexOf("/r/" + four.publicId));
  }
});

test("malformed, duplicate, mixed-source or unavailable archive IDs have no live lookup path", async () => {
  const other = "another_public_receipt";
  const live = other + ",public_receipt_two";
  const calls: string[] = [];
  const read = async (id: string) => calls.push(id);
  for (const input of [
    undefined,
    "",
    "one",
    ["first", "second"],
    live + ",third",
    live + ",",
    other + "," + other,
    "../private," + other,
    other + "," + clean.publicId,
  ]) {
    const { ids } = comparisonRequest(input, false);
    expect(ids).toEqual([]);
    await expect(publicPair(ids, { receipt: read, latestReceipt: read })).rejects.toThrow();
  }
  expect(comparisonRequest(live, true).ids).toEqual([]);
  expect(comparisonRequest(live, false).ids).toEqual(live.split(","));
  expect(calls).toEqual([]);
});

test("public reads require matching addresses, agreement history and transaction linkage", async () => {
  const first = { ...three, publicId: "public_payment_first" };
  const second = { ...four, publicId: "public_payment_second", previous: first.publicId };
  const { ids } = comparisonRequest(second.publicId + "," + first.publicId, false);
  const calls: string[] = [];
  const reader = {
    receipt: async (id: string) => {
      calls.push(id);
      return id === first.publicId ? first : second;
    },
    latestReceipt: async () => second,
  };
  const data = await publicPair(ids, reader);
  const result = comparison(ids, data)!;
  expect(result.sameCore).toBeTrue();
  expect(result.linked).toBeTrue();
  expect(result.a.historical).toBeTrue();
  expect(result.a.r.outcome).toBe(3);
  expect(result.b.r.outcome).toBe(4);
  expect(calls.sort()).toEqual(ids.toSorted());
  await expect(publicPair(ids, { ...reader, receipt: async () => first })).rejects.toThrow();
  await expect(publicPair(ids, { ...reader, latestReceipt: async () => clean })).rejects.toThrow();
  const forged = structuredClone(data);
  forged[0]!.receipt.delta = "30000000";
  expect(comparison(ids, forged)).toBeNull();
  const swapped = structuredClone(data);
  swapped[0]!.receipt.confirmed!.hash = first.confirmed!.hash;
  expect(comparison(ids, swapped)).toBeNull();
});

test("a different deployment and an unclaimed close cannot be presented as two delivered flights", () => {
  const other = {
    ...close,
    publicId: "public_other_close",
    revision: 1,
    previous: null,
    agreement: { ...close.agreement, id: "9".repeat(64), epoch: "other" },
    fees: allocation(TERMS.delivery + TERMS.bonus, 0n, true),
  };
  const saved = [other, clean].map((receipt) => ({ receipt, history: [], historical: false }));
  const ids = saved.map(({ receipt }) => receipt.publicId);
  const html = render(createElement(CompareReceipts, { ids, saved }));
  expect(html).toContain("Different deployments");
  expect(html).toContain("No delivery claim");
  expect(html).not.toContain("Two deliveries");
  expect(html).not.toContain("Same settlement contract");
  expect(html).not.toContain("proof verified");
});
