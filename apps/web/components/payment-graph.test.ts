import { expect, test } from "bun:test";
import type { PaymentProgress } from "@steed/api/client";
import type { PaymentView } from "@steed/engine/desk";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { activityLabel, paymentWindow, toolStatus, visibleTransfers } from "../lib/progress";
import { PaymentGraph } from "./payment-graph";

test("payment and proof deadlines govern different actions, even before the refund settles", () => {
  const held = { agreement: { workEnd: 600, claimEnd: 900 }, revoked: false, stage: "held" } as const;
  expect(paymentWindow(held, 599).canRepair).toBe(true);
  expect(paymentWindow({ ...held, revoked: true }, 599).canRepair).toBe(false);
  expect(paymentWindow(held, 600)).toEqual({
    workExpired: true,
    expired: false,
    ready: false,
    canRepair: false,
  });
  const timely = { ...held, stage: "provable" } as const;
  expect(paymentWindow(timely, 899).ready).toBe(true);
  expect(paymentWindow({ ...timely, revoked: true }, 899).ready).toBe(true);
  expect(paymentWindow(timely, 900)).toEqual({
    workExpired: true,
    expired: true,
    ready: false,
    canRepair: false,
  });
  for (const stage of ["paid", "returned"] as const) {
    expect(paymentWindow({ ...held, stage }, 901).expired).toBe(false);
  }
});

const snapshot: PaymentProgress = {
  status: "running",
  report: "awaiting",
  action: "finish",
  transfers: [0, 2],
};
const render = (progress: PaymentProgress, payment: PaymentView | null = null) =>
  renderToStaticMarkup(createElement(PaymentGraph, { progress, payment, preview: false }));
test("Testnet progress reveals confirmed tickets only, regardless of gaps", () => {
  const html = render(snapshot);
  expect(html).toContain("Confirmed transfer 01");
  expect(html).not.toContain("Confirmed transfer 02");
  expect(html).toContain("Confirmed transfer 03");
  expect(html).not.toContain("Confirmed transfer 04");
  expect(html).toContain("2 of 4 transfers confirmed on Testnet");
  expect(html).not.toContain("matches payment");
  expect(html).not.toContain("Unpaid");
  expect(html).not.toContain("Duplicate");
});
for (const count of [1, 2]) {
  test(`a recovered prefix of ${count} payments earns no fee for a missing reference`, () => {
    const payment = {
      transfers: Array.from({ length: count }, (_, index) => ({
        index,
        ticket: `t${index}`,
        recipient: `r${index}`,
        confirmed: null,
      })),
      assessment: { billed: [0, 1, 2, 2] },
    } as PaymentView;
    const html = renderToStaticMarkup(
      createElement(PaymentGraph, { payment, preview: false, workClosed: true }),
    );
    expect(html.match(/, 1 XLM fee/g)).toHaveLength(count);
    expect(html.match(/, 0 XLM fee/g)).toHaveLength(4 - count);
    expect(html).toContain("Invoice row 03, no payment for 03, 0 XLM fee");
    expect(html).toContain("Invoice row 04, no payment for 03, 0 XLM fee");
    expect(html).toContain("Rows 03 and 04 refer to 03.");
    expect(html).toContain("No transfer to recipient 03 was recorded.");
    expect(html).not.toContain("Duplicate");
    expect(html).not.toContain("Inspect transfer 03");
    expect(html.match(/Unpaid/g)).toHaveLength(4 - count);
    expect(html.match(/class="[^"]*waiting"/g)).toHaveLength(4 - count);
  });
}

test("repair never presents the old duplicate as a current match after payment 04", () => {
  const transfers = [0, 1, 2].map((index) => ({
    index,
    ticket: `t${index}`,
    recipient: `r${index}`,
    confirmed: null,
  }));
  const payment = { transfers, assessment: { billed: [0, 1, 2, 2] } } as PaymentView;
  const repair: PaymentProgress = {
    ...snapshot,
    action: "repair",
    report: "confirmed",
    transfers: [2, 3, 3],
  };
  expect(visibleTransfers(payment, repair).size).toBe(4);
  const html = render(repair, payment);
  expect(html).not.toContain("Duplicate");
  expect(html).not.toContain("still owed");
  expect(html).toContain("4 of 4 transfers confirmed");
  expect(html).toContain("reuses the original report purchase");
  expect(html).toContain("Updating the invoice");
});
test("report status never translates confirmation uncertainty to payment", () => {
  expect(toolStatus({ report: null, reportStatus: "unresolved" }, snapshot)).toBe("Unresolved");
  expect(toolStatus({ report: null }, { ...snapshot, report: "confirming" })).toBe("Confirming");
  expect(toolStatus({ report: null }, { ...snapshot, report: "confirmed" })).toBe("Confirmed");
  expect(activityLabel({ ...snapshot, status: "pending" }, 1)).toBe("Checking the last transaction");
  expect(activityLabel({ ...snapshot, report: "confirming" }, 3)).toBe("Confirming the report charge");
});

test("read-only comparison replaces the duplicate with the matching transfer", () => {
  const graph = (corrected: boolean) =>
    renderToStaticMarkup(createElement(PaymentGraph, { payment: null, preview: true, corrected }));
  expect(graph(false)).toContain("Invoice row 04, payment 03, duplicate");
  expect(graph(true)).toContain("Invoice row 04, payment 04");
  expect(graph(true)).not.toContain("Duplicate");
  expect(graph(true)).not.toContain("Unpaid");
});

test("replay starts on demand, highlights the duplicate and never starts a transaction", () => {
  const graph = (corrected: boolean) =>
    renderToStaticMarkup(createElement(PaymentGraph, { payment: null, preview: true, corrected }));
  const original = graph(false);
  expect(original).toContain('aria-label="Replay invoice matches"');
  expect(original).toContain("No payments are sent.");
  expect(original).not.toContain('class="payment-trace"');
  expect(original).toContain('d="M0 350 C320 350 342 250 500 250"');
  expect(original).toContain("· 0 XLM fee");
  expect(original).not.toContain('class="match-fee"');
  const corrected = graph(true);
  expect(corrected).toContain('d="M0 350H500"');
  expect(corrected).toContain("Row 04 matches payment 04");
  expect(corrected).toContain('class="match-fee"');
  expect(corrected).not.toContain("· 0 XLM fee");
  expect(render(snapshot)).not.toContain("Replay invoice matches");
});

test("a late invoice never hides a fourth payment or attributes an unclaimed fee to it", () => {
  const payment = {
    transfers: [0, 1, 2, 3].map((index) => ({
      index,
      ticket: `t${index}`,
      recipient: `r${index}`,
      confirmed: null,
    })),
    assessment: { billed: [0, 1, 2, 2] },
  } as PaymentView;
  const html = renderToStaticMarkup(
    createElement(PaymentGraph, { payment, preview: false, workClosed: true, feesAtClose: "30000000" }),
  );
  expect(html).toContain("Payment 04 was recorded separately.");
  expect(html).toContain("The provider received 3 XLM in total fees.");
  expect(html).toContain("Confirmed transfer 04, 10 XLM");
  expect(html).not.toContain("Inspect transfer 04");
  expect(html).not.toContain("1 XLM fee");
  expect(html).not.toContain("still owed");
  expect(html).not.toContain("No transfer to recipient 04");
});
