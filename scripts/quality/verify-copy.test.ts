import { expect, test } from "bun:test";
import { xlm } from "@steed/schema";
import { checkReceipt } from "@steed/sdk/check";
import { checkFeeCopy } from "../../apps/web/lib/copied-fee";
import type { review } from "../../apps/web/lib/receipts";
import { example, samplePin } from "../../apps/web/lib/samples";
import { proofAdapter } from "../../examples/verify-receipt/proof";

const examples = {
  pin: samplePin,
  flight: example("delivery", "1")!.archive.receipt,
  payments: example("payments", "1")!.archive.receipt,
};

test("saved proof is checked offline first and an unavailable check cannot be called a rejection", async () => {
  const adapter = await proofAdapter(samplePin);
  const check: typeof review = async (r, pin, prior, signal, online) => {
    expect(online).toBeFalse();
    expect(prior).toHaveLength(0);
    signal.throwIfAborted();
    return { result: await checkReceipt(r, { pin, proof: adapter.check }), checkedAt: 1 };
  };
  const signal = new AbortController().signal;
  for (const original of [examples.flight, examples.payments]) {
    const run = (fee: number, verify = check) => checkFeeCopy(original, samplePin, fee, signal, verify);
    expect(await run(Number(xlm(original.fees.paid)))).toBe("matched");
    expect(await run(Number(xlm(original.fees.funded)))).toBe("rejected");
    expect(
      await run(1, async (r) => ({ result: await checkReceipt(r, { pin: samplePin }), checkedAt: 1 })),
    ).toBe("unavailable");
    await expect(checkFeeCopy(original, samplePin, 1, AbortSignal.abort(), check)).rejects.toThrow();
  }
});
