import { expect, test } from "bun:test";
import { allocation, amount, balances, entitlement, feeCap, XLM, xlm } from "./index";

test("a verified deviation earns the base fee and closing returns only the bonus", () => {
  const flight = feeCap("mission");
  expect(xlm(entitlement("mission", 1))).toBe("100");
  const earned = entitlement("mission", 0);
  expect(allocation(flight, earned)).toEqual({
    funded: "1000000000",
    paid: "750000000",
    held: "250000000",
    refunded: "0",
  });
  expect(allocation(flight, earned, true).refunded).toBe("250000000");
  expect(() => entitlement("mission", 2)).toThrow();
});
test("every disbursement branch conserves the fee and principal reserves separately", () => {
  for (let i = 0; i <= 4; i++)
    for (const close of [true, false]) {
      const fees = allocation(feeCap("payments"), entitlement("payments", i), close);
      const payments = allocation(40n * XLM, BigInt(i) * 10n * XLM, close);
      for (const r of [fees, payments]) expect(balances.parse(r)).toEqual(r);
      expect(BigInt(payments.paid)).toBe(BigInt(fees.paid) * 10n);
    }
  expect(entitlement("payments", 4) - entitlement("payments", 3)).toBe(XLM);
  expect(() => entitlement("payments", 5)).toThrow();
  expect(() => allocation(1n, 2n)).toThrow();
});
test("wire amounts reject floats, negatives, hidden precision, overflow and leading zeros", () => {
  for (const bad of ["01", "-1", "0.1", "2e4", " 1", 1, (1n << 127n).toString()])
    expect(amount.safeParse(bad).success).toBeFalse();
  expect(xlm(100000n)).toBe("0.01");
  expect(xlm(1n)).toBe("0.0000001");
});
