import type { Company, Trip } from "@steed/sdk/shipment-wire";
import { SEATS } from "../../lib/ship/sample";

/** The contract takes no delivery sooner than this after the pickup. */
export const LEAST_SECS = 15;

export const nameOf = (company: Company | null, none = "No carrier yet") =>
  company ? (company.name ?? `${company.address.slice(0, 4)}…${company.address.slice(-4)}`) : none;
/** "Brine Line" for Brine Line Marine. A company the sample does not know keeps its whole name. */
export const shortOf = (company: Company | null, none = "the carrier") =>
  SEATS.find((s) => s.name === company?.name)?.short ?? nameOf(company, none);

export type Stub = {
  amount: bigint;
  /** plan: nothing is locked yet. due: locked. paid: with the carrier. back: with the shipper again. */
  is: "plan" | "due" | "paid" | "back";
  /** Seconds of the ledger's clock, while the box is out. */
  clock?: number;
};

/** The three parts of one trip's money, for the pickup, the delivery and the proof, and where each of them is. */
export function stubsOf(trip: Trip): Stub[] {
  const { terms, status, pickedAt, deliveredAt, seenAt } = trip;
  const left =
    status === "planned" || status === "waiting" ? "plan" : status === "refunded" ? "back" : "due";
  const clock =
    status === "moving"
      ? Math.max(0, Math.min(LEAST_SECS, (seenAt ?? pickedAt ?? 0) - (pickedAt ?? 0)))
      : undefined;
  return [
    { amount: BigInt(terms.pickupFee), is: pickedAt === null ? left : "paid" },
    { amount: BigInt(terms.deliveryFee), is: deliveredAt === null ? left : "paid", clock },
    {
      amount: BigInt(terms.bonus),
      is: status === "cold" ? "paid" : status === "warm" ? "back" : left,
    },
  ];
}
