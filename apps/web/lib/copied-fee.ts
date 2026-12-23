import { allocation, type Deployment, type Receipt, XLM } from "@steed/schema";
import { parseReceipt, ReceiptError } from "@steed/sdk/check";
import { review } from "./receipts";

export function withFee(original: Receipt, amount: number) {
  if (
    original.action !== "claim" ||
    original.revision !== 1 ||
    !Number.isSafeInteger(amount) ||
    amount <= 0
  )
    throw Error("Choose a whole XLM amount on an initial claim.");
  const paid = BigInt(amount) * XLM;
  // Preserve the fee reserve, all evidence, and the proof. Only the distribution changes.
  return { ...original, fees: allocation(BigInt(original.fees.funded), paid), delta: String(paid) };
}

export async function checkFeeCopy(
  original: Receipt,
  pin: Deployment,
  amount: number,
  signal: AbortSignal,
  verify = review,
) {
  signal.throwIfAborted();
  const copy = withFee(original, amount);
  const { result } = await verify(original, pin, [], signal, false);
  signal.throwIfAborted();
  if (result.source !== "pinned" || result.proof !== "valid" || result.economics !== "valid")
    return "unavailable";
  try {
    parseReceipt(copy);
    return copy.delta === original.delta ? "matched" : "inconsistent";
  } catch (error) {
    if (
      error instanceof ReceiptError &&
      error.code === "INVALID_RECEIPT" &&
      copy.delta !== original.delta
    )
      return "rejected";
    throw error;
  }
}
