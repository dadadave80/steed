import { expect, test } from "bun:test";
import { DISPATCH_WASM_SHA256, dispatchAddress, jobId } from "@steed/sdk/dispatch";
import { budgetStory } from "./budget-story";
import { samplePin } from "./samples";

test("dispatch walkthrough conserves all balances and only spends gross authority once", () => {
  const { frames, example } = budgetStory(samplePin);
  expect(frames).toHaveLength(10);
  expect(example.budget).toEqual(dispatchAddress(samplePin, example.budget.owner));
  expect(example.budget.wasmHash).toBe(DISPATCH_WASM_SHA256);
  expect(new Set(frames.map((x) => x.hash)).size).toBe(10);
  expect(example.planIds).toEqual(
    example.final.plans.map((p) => jobId(samplePin.core, example.budget.address, p.nonce)),
  );
  expect(frames[3]!.available).toBe("560000000");
  expect(frames[7]!.available).toBe(frames[3]!.available);
  expect(frames[7]!.funds).toEqual({
    balance: "1330000000",
    escrow: "0",
    paid: "100000000",
    fees: "10000000",
    withdrawn: "0",
  });
  expect(frames[8]!.available).toBe("0");
  expect(frames[9]!.funds.withdrawn).toBe("1330000000");
  expect(frames[9]!.funds.balance).toBe("0");
  expect(() => budgetStory({ ...samplePin, core: samplePin.asset })).toThrow();
});
