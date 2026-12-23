import { expect, test } from "bun:test";
import type { rpc } from "@stellar/stellar-sdk";
import { feeQuote, inclusionBid } from "../src/fees.ts";

function sample(p95 = "65000", latestLedger = 18) {
  return {
    sorobanInclusionFee: { p95 },
    inclusionFee: { p95: "900000" },
    latestLedger,
  } as rpc.Api.GetFeeStatsResponse;
}

test("T16 · inclusion fees use only a recent Soroban sample within the sponsorship limit", () => {
  const bid = (value: rpc.Api.GetFeeStatsResponse | null) => inclusionBid(value, 20, 61000n, 1_000_000n);
  expect(bid(sample())).toBe(65000n);
  expect(bid(sample("1000000"))).toBe(200000n);
  expect(bid(sample("200"))).toBe(10000n);
  for (const invalid of [
    null,
    sample("65000", 1),
    sample("65000", 30),
    sample("65000", 1.5),
    sample("0xFaA0"),
    sample("200000.1"),
    sample("1".repeat(40)),
  ])
    expect(bid(invalid)).toBe(10000n);
  expect(inclusionBid(sample(), 20, 999_480n, 1_000_000n)).toBe(520n);
  expect(inclusionBid(null, 20, 900n, 1000n)).toBe(100n);
  expect(() => inclusionBid(sample(), 20, 901n, 1000n)).toThrow();
  expect(() => inclusionBid(sample(), 20, -1n, 1000n)).toThrow();
});
test("T16 · concurrent simulations share a short-lived quote and fee lookup errors stay private", async () => {
  let calls = 0;
  const server = {
    getFeeStats: async () => {
      calls++;
      if (calls === 2) throw Error("Test endpoint unavailable");
      return sample();
    },
  };
  const [a, b] = await Promise.all([feeQuote(server, 10), feeQuote(server, 11)]);
  expect(a).toEqual(sample());
  expect(b).toEqual(a);
  expect(calls).toBe(1);
  expect(await feeQuote(server, 30)).toBeNull();
  expect(await feeQuote(server, 33)).toBeNull();
  expect(calls).toBe(2);
  expect(await feeQuote(server, 50)).toEqual(a);
  expect(await feeQuote({}, 20)).toBeNull();
});
