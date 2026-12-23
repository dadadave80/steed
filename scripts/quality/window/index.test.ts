// SPDX-License-Identifier: GPL-3.0-only
import { expect, test } from "bun:test";
import { options } from "./index";
import { expected, windows } from "./run";

test("The short-window CLI accepts only two fixed, explicitly authorized scenarios", () => {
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
    ["unfiled", "--amount", "5", confirm],
    ["unfiled", confirm, "--network", "mainnet"],
  ])
    expect(() => options(args)).toThrow();
  expect(options(["partial", confirm, stop])).toEqual({ scenario: "partial", stopAfterSubmit: true });
  expect(options(["unfiled", confirm])).toEqual({ scenario: "unfiled", stopAfterSubmit: false });
});
test("Refunding the unearned fee preserves every transfer, including a timely unclaimed fourth", () => {
  expect(windows).toEqual({ work: 120, filing: 60 });
  for (const scenario of ["partial", "unfiled"] as const) {
    const e = expected(scenario);
    expect(BigInt(e.paid) + BigInt(e.returned)).toBe(40_000_000n);
    expect(BigInt(e.principal) + BigInt(e.unspent)).toBe(400_000_000n);
    expect(BigInt(e.unspent) + BigInt(e.returned)).toBe(
      scenario === "partial" ? 110_000_000n : 10_000_000n,
    );
  }
});
