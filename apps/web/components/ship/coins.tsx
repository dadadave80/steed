import type { Trip } from "@steed/sdk/shipment-wire";
import { Check } from "lucide-react";
import type { ReactNode } from "react";
import { xlm } from "../../lib/ship/words";
import "./trip.css";

/** One part of a trip's money. No amount: the contract has not been read, so none is shown. */
export type Coin = {
  key: string;
  amount?: bigint;
  /** plan: not locked. due: locked. late: locked, and its time is over. paid: with the carrier. back: with the shipper. */
  is: "plan" | "due" | "late" | "paid" | "back";
  words: ReactNode;
};
/** The three parts of a trip's money, in the order they are earned. */
export const Coins = ({ coins, label }: { coins: readonly Coin[]; label?: string }) => (
  <ol className="parts" aria-label={label}>
    {coins.map(({ key, amount, is, words }) => (
      <li key={key} data-is={is}>
        <i aria-hidden="true">{is === "paid" && <Check />}</i>
        {amount !== undefined && <b data-long={xlm(amount).length > 5 || undefined}>{xlm(amount)}</b>}
        <span>{words}</span>
      </li>
    ))}
  </ol>
);

/** The piece of the map's line that a trip is drawn with. */
export const wayOf = ({ status, deliveredAt }: Pick<Trip, "status" | "deliveredAt">) =>
  status === "cold" || status === "warm"
    ? status
    : status === "refunded" && deliveredAt !== null
      ? "unproven"
      : status === "moving" || status === "delivered"
        ? ""
        : "plan";
