import { TERMS } from "@steed/schema";
export const PRICE = TERMS.maxTool.toString();
export const PROVIDER = "Steed Reconciliation";
export type Rail = "x402" | "mpp";
export type ServiceReceipt = {
  rail: Rail;
  provider: string;
  asset: "XLM";
  priceStroops: string;
} & (
  | { status: "rehearsal"; chargedStroops: "0"; hash: null; ledger: null }
  | { status: "confirmed"; chargedStroops: string; hash: string; ledger: number }
);

/** Local, explicit unpaid preview. Never mint a transaction hash from synthetic data. */
export function rehearsalReceipt(rail: Rail): ServiceReceipt {
  return {
    rail,
    provider: PROVIDER,
    asset: "XLM",
    priceStroops: PRICE,
    status: "rehearsal",
    chargedStroops: "0",
    hash: null,
    ledger: null,
  };
}
