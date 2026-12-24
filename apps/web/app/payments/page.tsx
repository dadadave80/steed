import { TERMS } from "@steed/schema";
import { PaymentArchive, Payments } from "../../components/payments";
import { archiveOnly } from "../../lib/mode";
import { savedTransfers } from "../../lib/sample-transfers";
import { example } from "../../lib/samples";

export const metadata = { title: "Payment agent" };

// Send only the amounts for this revision. The fourth transfer can be recorded
// after the first claim, with or without a corresponding second proof.
function snapshot(name: string, revision?: string) {
  const { receipt, history } = example(name, revision)!.archive;
  const claim = receipt.action === "claim" ? receipt : history[0];
  const transfers = savedTransfers(receipt.agreement.id)?.principal;
  const { confirmed, principal, fees, delta } = receipt;
  if (!principal || !confirmed || !transfers || !claim?.outcome)
    throw Error("Incomplete saved stipend agreement");
  const recorded = transfers.filter((tx) => tx.ledger <= confirmed.ledger).length;
  if (
    BigInt(recorded) * TERMS.beneficiary !== BigInt(principal.paid) ||
    BigInt(claim.outcome) * TERMS.commission !== BigInt(fees.paid)
  )
    throw Error("Saved payments and settlement disagree");
  return {
    recorded,
    proven: claim.outcome,
    fees,
    principal,
    delta,
    revision: receipt.revision,
    href: "/examples/" + name + (revision ? "?revision=" + revision : ""),
  };
}

export default function Page() {
  if (!archiveOnly) return <Payments />;
  return (
    <PaymentArchive
      snapshots={{
        first: snapshot("payments", "1"),
        corrected: snapshot("payments"),
        "partial-refund": snapshot("partial-refund"),
        "unfiled-correction": snapshot("unfiled-correction"),
      }}
    />
  );
}
