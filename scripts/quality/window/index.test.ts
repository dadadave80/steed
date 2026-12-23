// SPDX-License-Identifier: GPL-3.0-only
import { expect, test } from "bun:test";
import { flightWindows, windows } from "./case";
import { options } from "./index";
import { expected } from "./run";

test("The short-window CLI accepts only fixed, explicitly authorized scenarios", () => {
  const confirm = "--confirm-testnet-writes",
    stop = "--stop-after-submit";
  for (const args of [
    [],
    ["partial"],
    ["partial", stop],
    ["partial", confirm, confirm],
    ["partial", stop, confirm, stop],
    ["partial", confirm, "--rpc"],
    ["live", confirm],
    ["late-dock"],
    ["missing-dock", confirm, stop],
    ["late-dock", confirm, "--work", "1"],
    ["unfiled", confirm, stop],
    ["external-close"],
    ["external-after-claim"],
    ["external-after-claim", confirm, stop],
    ["external-after-claim", confirm, "--payer", "test"],
    ["external-close", confirm, stop],
    ["external-close", confirm, "--payer", "test"],
    ["unfiled", "--amount", "5", confirm],
    ["unfiled", confirm, "--network", "mainnet"],
  ])
    expect(() => options(args)).toThrow();
  for (const scenario of [
    "late-dock",
    "missing-dock",
    "external-close",
    "external-after-claim",
  ] as const)
    expect(options([scenario, confirm])).toEqual({ scenario, stopAfterSubmit: false });
  expect(flightWindows).toEqual({ work: 50, filing: 90 });
  expect(options(["partial", confirm, stop])).toEqual({ scenario: "partial", stopAfterSubmit: true });
  expect(options(["unfiled", confirm])).toEqual({ scenario: "unfiled", stopAfterSubmit: false });
});
test("Refunding the unearned fee preserves every transfer, including a timely unclaimed fourth", () => {
  expect(windows).toEqual({ work: 120, filing: 60 });
  expect(expected("external-close", true)).toEqual({
    paid: "0",
    returned: "40000000",
    principal: "300000000",
    unspent: "100000000",
  });
  expect(() => expected("external-after-claim", true)).toThrow();
  for (const scenario of ["partial", "external-close", "external-after-claim", "unfiled"] as const) {
    const e = expected(scenario);
    expect(BigInt(e.paid) + BigInt(e.returned)).toBe(40_000_000n);
    expect(BigInt(e.principal) + BigInt(e.unspent)).toBe(400_000_000n);
    expect(BigInt(e.unspent) + BigInt(e.returned)).toBe(
      scenario === "unfiled" ? 10_000_000n : 110_000_000n,
    );
  }
});
