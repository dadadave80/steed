import { expect, test } from "bun:test";
import type { NetworkStatus } from "@steed/engine/desk";
import { fundingIssue, reviewIssue } from "./funding";

const active: NetworkStatus = {
  network: "testnet",
  epoch: "release-1",
  paused: false,
  core: "one",
  rails: ["x402", "mpp"],
  passkeys: true,
  wallet: true,
  now: 100,
};
const payment = { kind: "payments", rail: "x402" } as const;
const flight = { kind: "mission", deviation: true } as const;

test("a workspace may still have room for a payment even when it cannot fund a flight", () => {
  const limited = { ...active, admission: { mission: false, payments: true } };
  expect(fundingIssue(limited, "mission")).toContain("100 XLM");
  expect(fundingIssue(limited, "payments")).toBeNull();
  expect(reviewIssue(active, limited, flight)).toContain("100 XLM");
  expect(reviewIssue(active, limited, payment)).toBeNull();
  const full = { ...active, admission: { mission: false, payments: false } };
  expect(reviewIssue(active, full, payment)).toContain("44 XLM");
  expect(fundingIssue({ ...limited, paused: true }, "payments")).toContain("paused");
  expect(fundingIssue(active, "mission")).toBeNull();
});

test("a new owner approval requires the reviewed release and payment rail to be available", () => {
  for (const changed of [{ epoch: "next" }, { core: "two" }, { network: "local" } as const]) {
    expect(reviewIssue(active, { ...active, ...changed }, payment)).toContain("Reload");
  }
  expect(reviewIssue(active, { ...active, rails: ["mpp"] }, payment)).toContain("method");
  expect(reviewIssue(active, active, { kind: "payments" })).toContain("method");
  expect(reviewIssue(active, { ...active, rails: [] }, flight)).toBeNull();
  expect(reviewIssue(active, { ...active, paused: true, admissionPausedOnly: true }, flight)).toContain(
    "unavailable",
  );
});
