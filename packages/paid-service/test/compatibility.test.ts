import { expect, test } from "bun:test";
import { NATIVE } from "@steed/chain";
import { XLM_SAC_TESTNET } from "@stellar/mpp";
import { stellar as client, charge as clientCharge } from "@stellar/mpp/charge/client";
import { stellar as server, charge as serverCharge } from "@stellar/mpp/charge/server";
import { STELLAR_TESTNET_CAIP2 } from "@x402/stellar";
import { ExactStellarScheme } from "@x402/stellar/exact/server";
import { rehearsalReceipt } from "../src/index.ts";

test("T32 · both MPP Charge exports and x402 support the same explicit native Testnet asset", async () => {
  expect(client.charge).toBe(clientCharge);
  expect(server.charge).toBe(serverCharge);
  expect(XLM_SAC_TESTNET).toBe(NATIVE);
  const scheme = new ExactStellarScheme();
  const price = { amount: "100000", asset: NATIVE };
  expect(await scheme.parsePrice(price, STELLAR_TESTNET_CAIP2)).toMatchObject(price);
  for (const rail of ["x402", "mpp"] as const) {
    expect(rehearsalReceipt(rail)).toMatchObject({
      rail,
      status: "rehearsal",
      priceStroops: "100000",
      chargedStroops: "0",
      hash: null,
      ledger: null,
    });
  }
});
