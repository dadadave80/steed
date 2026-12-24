import { expect, test } from "bun:test";
import type { PaymentView } from "@steed/engine/desk";
import { allocation, type Receipt } from "@steed/schema";
import { parseArchive, type ReceiptArchive } from "@steed/sdk/check";
import { createElement } from "react";
import { renderToStaticMarkup as render } from "react-dom/server";
import { archiveOnly } from "../lib/mode";
import { example, samplePin } from "../lib/samples";
import { PaymentGraph } from "./payment-graph";
import { localReceiptLink, receiptSharing, Statement } from "./receipt";
import { CompareReceipts, ReceiptIndex } from "./receipt-index";

test("local Testnet links need a portable receipt file", () => {
  for (const host of ["localhost", "localhost.", "127.0.0.1", "127.1.2.3", "demo.localhost", "[::1]"])
    expect(localReceiptLink(host)).toBeTrue();
  for (const host of ["usesteed.vercel.app", "localhost.example.org", "127.com"])
    expect(localReceiptLink(host)).toBeFalse();
});

test("only the protected preview requires Vercel access, and the dialog labels match the link", () => {
  const hosted = { preview: true, local: false, complete: true, hasManifest: true };
  const preview = receiptSharing(hosted);
  expect(preview.title).toBe("Share preview receipt");
  expect(preview.label).toBe("Preview link");
  expect(preview.access).toContain("Vercel access to this protected preview");
  expect(preview.access).not.toContain("Anyone");
  expect(preview.receipt).toContain("Download JSON below Settlement checks");
  expect(preview.manifest).toContain("Download release manifest at the bottom");
  expect(preview.manifest).toContain("verify its digest independently");

  const site = receiptSharing({ ...hosted, preview: false });
  expect(site.label).toBe("Public link");
  expect(site.access).toContain("Anyone with this link");
  const local = receiptSharing({ ...hosted, preview: false, local: true });
  expect(local.label).toBe("Local link");
  expect(local.access).toContain("on this device");
});

test("sharing guidance follows the two independent file availability checks", () => {
  for (const complete of [false, true]) {
    for (const hasManifest of [false, true]) {
      const sharing = receiptSharing({ preview: true, local: false, complete, hasManifest });
      expect(sharing.receipt.includes("choose Download JSON")).toBe(complete);
      expect(sharing.receipt.includes("Download JSON is disabled")).toBe(!complete);
      expect(sharing.manifest.includes("Download release manifest")).toBe(hasManifest);
      expect(sharing.manifest.includes("Obtain one from a trusted source")).toBe(!hasManifest);
    }
  }
});

const clean = example("clean")!.archive;
const flight = example("delivery")!.archive;
const payment = example("payments", "1")!.archive;

test("the protected hosting marker changes the live share action only", () => {
  const before = Object.getOwnPropertyDescriptor(globalThis, "document");
  try {
    Object.defineProperty(globalThis, "document", {
      configurable: true,
      value: { documentElement: { dataset: { steedPreview: "1" } } },
    });
    const html = render(createElement(Statement, { archive: clean, pin: samplePin }));
    expect(html.includes("Share preview receipt")).toBe(!archiveOnly);
    expect(html.includes("Share public receipt")).toBe(archiveOnly);
    const sample = render(
      createElement(Statement, {
        archive: clean,
        pin: samplePin,
        imported: true,
        samplePath: "/examples/clean",
      }),
    );
    expect(sample).not.toContain('aria-haspopup="dialog"');
  } finally {
    if (before) Object.defineProperty(globalThis, "document", before);
    else Reflect.deleteProperty(globalThis, "document");
  }
});

test("imported and saved statements never offer a live sharing dialog", () => {
  const page = (imported: boolean, samplePath?: string) =>
    render(createElement(Statement, { archive: clean, pin: samplePin, imported, samplePath }));
  expect(page(false)).toContain("Share public receipt");
  for (const imported of [page(true), page(true, "/examples/clean")]) {
    expect(imported).not.toContain('aria-haspopup="dialog"');
    expect(imported).toContain("Download JSON");
    expect(imported).toContain("Download release manifest");
  }
});

// Schema-valid fixtures for rendering only. They do not represent ledger confirmations.
function close(base: Receipt, withClaim = false): ReceiptArchive {
  const revision = withClaim ? 2 : 1;
  const settledAt = base.agreement.claimEnd;
  const archive: ReceiptArchive = {
    format: "steed-receipt-v1",
    history: withClaim ? [base] : [],
    receipt: {
      ...flight.receipt,
      publicId: "closed_" + base.agreement.source + "_" + revision,
      revision,
      previous: withClaim ? base.publicId : null,
      agreement: base.agreement,
      keyHash: base.keyHash,
      context: "0".repeat(64),
      principal:
        base.principal && allocation(BigInt(base.principal.funded), BigInt(base.principal.paid), true),
      fees: allocation(BigInt(base.fees.funded), withClaim ? BigInt(base.fees.paid) : 0n, true),
      confirmed: {
        ...base.confirmed!,
        ledger: base.confirmed!.ledger + 1,
        hash: "8".repeat(64),
        closedAt: settledAt,
      },
      settledAt,
    },
  };
  parseArchive(archive);
  return archive;
}
const show = (archive: ReceiptArchive) =>
  render(createElement(Statement, { archive, pin: samplePin, imported: true }));
const heading = (html: string) => html.match(/<h1\b[^>]*>.*?<\/h1>/)![0].replace(/<[^>]+>/g, "");
function compare(...archives: [ReceiptArchive, ReceiptArchive]) {
  const saved = archives.map(({ receipt, history }) => ({ receipt, history, historical: false }));
  return render(
    createElement(CompareReceipts, { ids: saved.map(({ receipt }) => receipt.publicId), saved }),
  );
}

test("a first-revision delivery refund leaves the handoff unresolved and reports no claim", () => {
  const first = close(flight.history[0]!);
  const html = show(first);
  expect(heading(html)).toBe("100 XLM returned");
  expect(html).toContain("The sponsor recovered the full 100 XLM fee reserve. No fee was paid.");
  expect(html).toContain("Deadline close");
  expect(html).toContain("Agreed source");
  expect(html).toContain("Simulator and receiving dock");
  expect(html).toContain("No delivery proof is recorded.");
  expect(html).toContain("does not establish whether a handoff took place");
  expect(html).toContain("An offline check cannot confirm the refund");
  expect(html).not.toMatch(
    /Signed simulation|sign the same flight|Proof system|Delivery confirmed|No handoff|Prior proof/,
  );
  const table = compare(clean, first);
  expect(table).toContain("Handoff</th><td>Delivered · 75 XLM</td><td>No delivery claim</td>");
  expect(table).toContain("Claim proof</th><td>This revision</td><td>No claim</td>");
  expect(table).toContain("Fee returned</th><td>0 XLM</td><td>100 XLM</td>");
});

test("a filed delivery keeps the fee and the evidence on its original revision", () => {
  const initial = show(example("delivery", "1")!.archive);
  expect(heading(initial)).toBe("25 XLM held");
  expect(initial).toContain("Signed simulation");
  expect(heading(show(clean))).toBe("100 XLM paid");
  const html = show(flight);
  expect(heading(html)).toBe("25 XLM returned");
  expect(html).toContain(
    "The operator kept the 75 XLM delivery fee. The sponsor recovered 25 XLM at close.",
  );
  expect(html).toContain("Closing the agreement required no new proof.");
  expect(html).toContain("Revision 1 contains the most recent claim and its proof.");
  expect(html).toContain("Prior proof");
  expect(html).toContain("Prior evidence root");
  expect(html).not.toContain("Signed simulation");
  const bare = show({ ...flight, history: [] });
  expect(bare).toContain("Earlier receipts are missing");
  expect(bare).toMatch(/Prior proof<\/dt><dd data-tone="orange">.*?<\/svg>History missing<\/dd>/);
  expect(bare).not.toMatch(/Revision 1 contains|No delivery proof|Prior evidence root/);
});

for (const withClaim of [false, true]) {
  const total = withClaim ? "11" : "14";
  const earned = withClaim ? "3" : "0";
  const fee = withClaim ? "1" : "4";
  test("three stipends and " + earned + " XLM of provider fees return " + total + " XLM", () => {
    const current = close(payment.receipt, withClaim);
    const html = show(current);
    const split = "10 XLM in principal and " + fee + " XLM in provider fees";
    expect(heading(html)).toBe(total + " XLM returned");
    expect(html).toContain("The sponsor recovered " + split + " at close.");
    expect(html).toContain("What changed");
    expect(html).toContain("30 XLM paid to beneficiaries and " + earned + " XLM paid to the provider");
    expect(html).toContain("The sponsor recovered " + total + " XLM (" + split + ")");
    expect(html).toContain(
      withClaim ? "Revision 1 contains the most recent claim" : "No provider proof is recorded",
    );
    expect(html).not.toContain("The proof counts distinct matches");
    const list = render(createElement(ReceiptIndex, { saved: [current.receipt] }));
    expect(list).toContain("<small>Returned</small>" + total + " XLM");
    expect(list).toContain(split);
    const table = compare(withClaim ? payment : clean, current);
    expect(table).toContain("Fee returned</th><td>0 XLM</td><td>" + fee + " XLM</td>");
    expect(table).toContain(
      "Principal returned</th><td>" + (withClaim ? "0 XLM" : "No principal") + "</td><td>10 XLM</td>",
    );
    expect(table).toContain("Total returned</th><td>0 XLM</td><td>" + total + " XLM</td>");
    if (withClaim) {
      expect(table).toContain("The sponsor recovered 11 XLM (" + split + ")");
      expect(table).toContain("Claim proof</th><td>This revision</td><td>Prior revision 1</td>");
    }
    const view = {
      transfers: [0, 1, 2].map((index) => ({
        index,
        ticket: "t" + index,
        recipient: "r" + index,
        confirmed: null,
      })),
      assessment: { billed: [0, 1, 2, 2] },
    } as PaymentView;
    const graph = render(
      createElement(PaymentGraph, {
        payment: view,
        preview: false,
        workClosed: true,
        feesAtClose: current.receipt.fees.paid,
      }),
    );
    expect(graph).toContain(
      withClaim ? "The provider received 3 XLM in total fees." : "No provider fee was paid.",
    );
    expect(graph).toContain("Invoice row 04, payment 03, Duplicate");
    expect(graph).not.toContain("1 XLM fee");
  });
}

test("observer refunds account for the fee only and leave beneficiary transfers open", () => {
  const base = payment.receipt;
  const archive = close({
    ...base,
    agreement: { ...base.agreement, source: "observer" },
    principal: null,
  });
  const html = show(archive);
  expect(heading(html)).toBe("4 XLM returned");
  expect(html).toContain("Beneficiary funds move outside escrow");
  expect(html).not.toMatch(/XLM in principal|XLM paid to beneficiaries|observer signs its reading/);
});
