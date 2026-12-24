import { expect, test } from "bun:test";
import { type ComponentProps, createElement } from "react";
import { renderToStaticMarkup as render } from "react-dom/server";
import { returnedAmount } from "../lib/receipts";
import { PaymentGraph } from "./payment-graph";
import { PaymentArchive } from "./payments";

// Read the actual server projection in archive mode without replacing the live
// build flag for the rest of the suite or touching a workspace or network.
function snapshots() {
  const result = Bun.spawnSync(
    [
      process.execPath,
      "--no-env-file",
      "--no-install",
      "-e",
      'import Page from "./app/payments/page"; console.log(JSON.stringify(Page().props.snapshots))',
    ],
    { cwd: import.meta.dir + "/..", env: { NEXT_PUBLIC_STEED_ARCHIVE: "1" } },
  );
  expect(result.exitCode).toBe(0);
  return JSON.parse(result.stdout.toString()) as ComponentProps<typeof PaymentArchive>["snapshots"];
}

test("the archived first claim shows only the three stipends recorded at its ledger", () => {
  const rows = snapshots();
  const { first, corrected } = rows;
  const html = render(createElement(PaymentArchive, { snapshots: rows }));
  expect(html).toContain("Compare outcomes for payment 04");
  expect(html.match(/type="radio"/g)).toHaveLength(4);
  expect(html).toContain('href="/lab?case=payments"');
  expect(html).toContain('href="/examples/payments?revision=1"');
  expect(html).toContain("Show the correction");
  expect(html).toContain("3 XLM paid");
  expect(html).toContain("11 XLM in escrow");
  expect(html).not.toContain("Review mandate");
  expect(first).toMatchObject({
    revision: 1,
    recorded: 3,
    proven: 3,
    delta: "30000000",
    principal: { paid: "300000000", held: "100000000" },
    fees: { paid: "30000000", held: "10000000" },
  });
  expect(corrected).toMatchObject({
    revision: 2,
    recorded: 4,
    proven: 4,
    delta: "10000000",
    principal: { paid: "400000000", held: "0" },
    fees: { paid: "40000000", held: "0" },
    href: "/examples/payments",
  });
  expect(JSON.stringify(rows)).not.toMatch(/publicSignals|ticket|recipient|agreement|proof/i);
});

test("at close the fourth stipend can be present even though the fourth fee was never claimed", () => {
  const rows = snapshots();
  const missing = rows["partial-refund"];
  const sent = rows["unfiled-correction"];
  expect(returnedAmount(missing)).toBe("110000000");
  expect(returnedAmount(sent)).toBe("10000000");
  for (const row of [missing, sent]) {
    expect(row).toMatchObject({
      revision: 2,
      delta: "0",
      proven: 3,
      fees: { paid: "30000000", refunded: "10000000" },
    });
    const html = render(
      createElement(PaymentGraph, {
        preview: true,
        payment: null,
        workClosed: true,
        feesAtClose: row.fees.paid,
        recorded: row.recorded,
      }),
    );
    expect(html).toContain("The provider received 3 XLM in total fees.");
    expect(html).toContain("Rows 03 and 04 point to payment 03");
    expect(html).not.toContain("1 XLM fee");
    if (row === sent) {
      expect(row.href).toBe("/examples/unfiled-correction");
      expect(row.principal.refunded).toBe("0");
      expect(html).toContain("Confirmed transfer 04, 10 XLM, fee unclaimed");
      expect(html).toContain("Payment 04 was recorded separately.");
      expect(html).not.toContain("Unpaid");
    } else {
      expect(row.href).toBe("/examples/partial-refund");
      expect(row.principal.refunded).toBe("100000000");
      expect(html).toContain("No transfer to recipient 04 was recorded.");
      expect(html).toContain("Unpaid");
      expect(html).not.toContain("fee unclaimed");
    }
  }
});
