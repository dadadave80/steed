import { expect, test } from "bun:test";
import { allocation, feeCap, TERMS } from "@steed/schema";
import { type ComponentProps, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { CaseLink, Deadline } from "./cases";
import { flightStatus, MissionFees } from "./mission";
import { PaymentFees } from "./payments";

type Flight = ComponentProps<typeof MissionFees>;
type Payment = ComponentProps<typeof PaymentFees>;
const flight = {
  stage: "provable",
  revoked: false,
  mission: { deviation: true, dockSignature: "signed" },
  fees: allocation(feeCap("mission")),
} as const;
const stipends = {
  stage: "provable",
  revoked: false,
  fees: allocation(feeCap("payments")),
} as const;
const firstThree = 3n * TERMS.commission;

function mission(props: Flight) {
  return renderToStaticMarkup(createElement(MissionFees, props));
}
function payments(props: Payment) {
  return renderToStaticMarkup(createElement(PaymentFees, props));
}

test("only a signed handoff can turn a completed flight into confirmed delivery", () => {
  const active = { stage: "executing", revoked: false, mission: { endsAt: 18 } } as const;
  expect(flightStatus(active, 17, undefined).enRoute).toBeTrue();
  for (const status of [flightStatus(active, 17, "handoff"), flightStatus(active, 18, undefined)]) {
    expect(status).toMatchObject({ enRoute: false, reached: false, status: "Handoff unconfirmed" });
  }
  const signed = { ...flight, mission: { ...flight.mission, endsAt: 18 } };
  expect(flightStatus(signed, 20, "claim").status).toBe("Delivery confirmed");
  expect(flightStatus({ ...active, revoked: true }, 20, "handoff").status).toBe(
    "Checking earlier handoff",
  );
});

for (const expired of [false, true]) {
  const when = expired ? "after the deadline" : "before the deadline";
  test(`a pending delivery claim keeps the fee separate from the bonus ${when}`, () => {
    const pending = { expired, settling: "claim" } as const;
    const offRoute = mission({ ...pending, state: flight });
    expect(offRoute).toContain("Operator fee pending");
    expect(offRoute).toContain("75 XLM");
    expect(offRoute).toContain("25 XLM bonus in reserve");
    expect(offRoute).not.toMatch(/No delivery fee claimed|Refund|paid for delivery|eligible/);
    const clean = mission({
      ...pending,
      state: { ...flight, mission: { ...flight.mission, deviation: false } },
    });
    expect(clean).toContain("100 XLM");
    expect(clean).toContain("Operator fee pending");
    expect(clean).not.toMatch(/Refund|bonus|paid/);
  });

  test(`a pending stipend claim counts only the unpaid fees for confirmed tickets ${when}`, () => {
    const pending = { expired, settling: "claim" } as const;
    const first = payments({ ...pending, state: stipends, total: 3 });
    expect(first).toContain("3 XLM <span>pending</span>");
    expect(first).toContain("1 XLM held");
    expect(first).not.toMatch(/4 XLM|refund|eligible|paid/);
    const repaired = payments({
      ...pending,
      state: { ...stipends, fees: allocation(feeCap("payments"), firstThree) },
      total: 4,
    });
    expect(repaired).toContain("1 XLM <span>pending</span>");
    expect(repaired).toContain("3 XLM already paid");
    expect(repaired).not.toMatch(/refund|eligible|All stipends paid/);
  });

  test(`a queued refund takes precedence over the client clock ${when}`, () => {
    const pending = { expired, settling: "refund" } as const;
    const delivery = mission({ ...pending, state: flight });
    expect(delivery).toContain("Refund pending");
    expect(delivery).toContain("100 XLM");
    const fees = payments({ ...pending, state: stipends, total: 3 });
    expect(fees).toContain("4 XLM fee refund pending");
    for (const html of [delivery, fees]) expect(html).not.toMatch(/eligible|due|returned/i);
  });
}

test("the countdown names a refund once nothing is left to claim", () => {
  const agreement = { workEnd: 90, claimEnd: 240 };
  const countdown = (state: object, now: number) =>
    renderToStaticMarkup(
      createElement(Deadline, { now, state: { agreement, ...state } } as ComponentProps<
        typeof Deadline
      >),
    );
  expect(countdown({ ...flight, stage: "executing", mission: {} }, 10)).toContain("Work ends in 01:20");
  expect(countdown(flight, 40)).toContain("Claim deadline in 03:20");
  expect(countdown({ ...flight, stage: "held" }, 45)).toContain("Refund in 03:15");
  expect(countdown({ ...flight, stage: "revoked", revoked: true }, 45)).toContain("Refund in 03:15");
  expect(countdown({ ...stipends, stage: "held" }, 45)).toContain("Work ends in 00:45");
  expect(countdown({ ...stipends, stage: "held" }, 100)).toContain("Refund in 02:20");
  expect(countdown({ ...flight, stage: "held" }, 240)).toContain("Refund due");
});

test("links from an open case leave it open to collect the refund", () => {
  const link = (stage: Flight["state"]["stage"]) =>
    renderToStaticMarkup(createElement(CaseLink, { state: { stage }, href: "/r/1" }, "Receipt"));
  for (const stage of ["provable", "held", "revoked"] as const) {
    expect(link(stage)).toContain('target="_blank"');
    expect(link(stage)).toContain("opens a new tab");
  }
  for (const stage of ["paid", "returned"] as const) {
    expect(link(stage)).not.toContain("target");
    expect(link(stage)).not.toContain("new tab");
  }
});

test("the last committed state governs payment and refund once confirmation ends", () => {
  const done = { expired: false, settling: undefined } as const;
  const paid = allocation(feeCap("mission"), TERMS.delivery);
  const held = mission({ ...done, state: { ...flight, fees: paid, stage: "held" } });
  expect(held).toContain("75 XLM paid for delivery");
  expect(held).toContain("Bonus held");
  expect(held).toContain("The sponsor gets this back when the countdown ends");
  expect(mission({ ...done, state: { ...flight, stage: "revoked", mission: null } })).toContain(
    "recover unused funds after the claim deadline",
  );
  const due = mission({ ...done, expired: true, state: flight });
  expect(due).toContain("Refund due");
  expect(due).toContain("No delivery fee claimed");
  const returned = payments({
    ...done,
    total: 3,
    state: { ...stipends, stage: "returned", fees: allocation(feeCap("payments"), firstThree, true) },
  });
  expect(returned).toContain("3 XLM <span>paid</span>");
  expect(returned).toContain("Fee refund · 1 XLM");
  for (const html of [held, due, returned]) expect(html).not.toContain("pending");
});
