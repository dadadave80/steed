import { expect, test } from "bun:test";
import { xlm } from "@steed/schema";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { example } from "../lib/samples";
import { ArchivedMission, type FlightExample } from "./mission";

function saved(name: FlightExample["name"]): FlightExample {
  const { archive, head } = example(name, "1")!;
  const { receipt } = archive;
  return {
    name,
    outcome: receipt.outcome,
    paid: xlm(receipt.fees.paid),
    held: xlm(receipt.fees.held),
    returned: xlm(head.fees.refunded),
    workEnd: receipt.agreement.workEnd,
    claimEnd: receipt.agreement.claimEnd,
    settledAt: head.confirmed!.closedAt,
    ledger: receipt.confirmed!.ledger,
  };
}
const examples = {
  delivery: saved("delivery"),
  clean: saved("clean"),
  "missing-handoff": saved("missing-handoff"),
};
const show = (initial: FlightExample["name"]) =>
  renderToStaticMarkup(createElement(ArchivedMission, { initial, examples }));

test("the archived missing handoff is a closed plan with no flight, claim or proof to replay", () => {
  const row = example("missing-handoff")!.archive.receipt;
  expect(row.action).toBe("close");
  expect(row.evidence).toBeNull();
  expect(row.proof).toBeNull();
  expect(row.confirmed!.closedAt).toBeGreaterThanOrEqual(row.agreement.claimEnd);
  expect(row.fees.refunded).toBe(row.fees.funded);
  const html = show("missing-handoff");
  expect(html).toContain("Route plan only. No signed handoff was recorded.");
  expect(html).toContain("No observations to replay");
  expect(html).toContain("Returned to sponsor");
  expect(html).toContain("100 XLM");
  expect(html).toContain("0 XLM paid");
  expect(html).toContain('href="/examples/missing-handoff"');
  expect(html).toContain('href="/recover?example=missing-handoff"');
  expect(html).not.toMatch(
    /Play flight|Delivery confirmed|Flight timeline|Inspect point|type="range"|href="\/lab"/i,
  );
});

test("an off-route claim preserves delivery and links the earlier decision to the final refund", () => {
  const html = show("delivery");
  expect(html).toContain("75 XLM paid");
  expect(html).toContain("See why 25 XLM was held");
  expect(html).toContain("Point 11 of 16, outside corridor");
  expect(html).toContain('href="/examples/delivery?revision=1"');
  expect(html).toContain('href="/recover?example=delivery"');
  expect(html).toContain('href="/lab"');
});

test("a clean flight has a full payout and no unused funds to recover", () => {
  const html = show("clean");
  expect(html).toContain("All 16 samples inside the corridor");
  expect(html).toContain("See the 100 XLM payout");
  expect(html).toContain('href="/examples/clean"');
  expect(html).toContain('href="/lab"');
  expect(html).not.toContain("/recover");
});

test("saved decisions never offer dispatch or a wallet action", () => {
  for (const row of Object.values(examples)) {
    const html = show(row.name);
    expect(html).toContain("Choose saved mission");
    expect(html).toContain("Missing handoff");
    expect(html).not.toMatch(
      /Fund and dispatch|Review and dispatch|Revoke authority|Return unearned funds|Sign with/,
    );
  }
});
