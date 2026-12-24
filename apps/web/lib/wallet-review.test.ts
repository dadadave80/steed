import { expect, test } from "bun:test";
import { type Approval, signReview, walletNotice } from "./wallet-review";

const hash = "f".repeat(64);
function example(): Approval {
  return {
    target: "contract",
    label: "test",
    request: { signer: "owner", summary: "test", hash, xdr: "body", expiresAt: 2, feeStroops: "100" },
    check: (s) => (s === "signed" ? hash : "bad"),
    submit: async () => {
      throw Error("No implicit broadcast");
    },
  };
}
test("the unsigned review is checked before a prompt, and a changed or stale signature is discarded", async () => {
  const approval = example();
  let count = 0,
    valid = true,
    now = 1;
  const sign = async (xdr: string) => {
    expect(xdr).toBe("body");
    count++;
    return "signed";
  };
  const run = (address: string, signer = sign) =>
    signReview(
      { address, sign: signer },
      approval,
      () => valid,
      () => now,
    );
  await expect(run("other")).rejects.toThrow("account");
  await expect(run("owner")).resolves.toBe("signed");
  expect(count).toBe(1);
  await expect(run("owner", async () => "different")).rejects.toThrow("Nothing was submitted");
  await expect(
    run("owner", async () => {
      valid = false;
      return "signed";
    }),
  ).rejects.toThrow("Nothing was submitted");
  valid = true;
  await expect(
    run("owner", async () => {
      now = 2;
      return "signed";
    }),
  ).rejects.toThrow("expired");
  await expect(run("owner")).rejects.toThrow("expired");
  expect(count).toBe(1);
});
test("wallet and RPC diagnostics never become page content", () => {
  const message = "private provider detail";
  expect(walletNotice(new Error(message))).not.toContain(message);
  expect(walletNotice({ message, code: "ACCOUNT_CHANGED" })).not.toContain(message);
  expect(walletNotice({ message, code: "WRONG_NETWORK" })).toContain("Testnet");
});
