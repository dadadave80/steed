import { type Receipt, xlm } from "@steed/schema";
import { example } from "./samples";

const stories = [
  [
    "delivery",
    "Off course",
    "The dock confirmed handoff. Sample 11 missed its checkpoint by 75 metres, outside the 50 metre limit. The operator kept the delivery fee. The route bonus went back to the sponsor.",
  ],
  [
    "clean",
    "On course",
    "The dock confirmed handoff and all sixteen samples met the limit. The operator earned the delivery fee and the full route bonus.",
  ],
  [
    "missing-handoff",
    "No handoff",
    "No signed handoff was filed. When the deadline passed, the sponsor recovered the full deposit.",
  ],
  [
    "payments",
    "Payment corrected",
    "Two invoice lines pointed to one payment. A fourth transfer and a new proof earned exactly one more fee.",
  ],
  [
    "partial-refund",
    "Payment missing",
    "Three stipends went out. The fourth stipend and its fee returned to the sponsor after the deadline.",
  ],
  [
    "unfiled-correction",
    "Proof missing",
    "All four stipends reached their recipients. The agent proved only three before the deadline, so the sponsor recovered the final fee.",
  ],
] as const;

export function storyBalance({ fees, principal, confirmed, revision, action, publicId }: Receipt) {
  const held = BigInt(fees.held) + BigInt(principal?.held ?? 0);
  const returned = BigInt(fees.refunded) + BigInt(principal?.refunded ?? 0);
  const amount = BigInt(fees.funded) + BigInt(principal?.funded ?? 0);
  const parts = [
    ["Stipends sent", BigInt(principal?.paid ?? 0), "principal"],
    [principal ? "Agent fee" : "Operator fee", BigInt(fees.paid), "earned"],
    ["Still held", held, "held"],
    ["Returned to sponsor", returned, "returned"],
  ] as const;
  if (!confirmed || parts.reduce((total, [, value]) => total + value, 0n) !== amount)
    throw Error("Unbalanced or unconfirmed example");
  return {
    publicId,
    revision,
    ledger: confirmed.ledger,
    hash: confirmed.hash,
    label: action === "close" ? "At close" : revision === 2 ? "After correction" : "First claim",
    amount: xlm(amount),
    parts: parts
      .filter(([, n]) => n > 0n)
      .map(([label, n, tone]) => ({ label, value: xlm(n), tone, share: Number(n) / Number(amount) })),
  };
}

export function settlementStories() {
  return stories.map(([name, title, description]) => {
    const { archive } = example(name)!;
    const latest = storyBalance(archive.receipt);
    const first = archive.history[0] ? storyBalance(archive.history[0]) : null;
    const initial =
      name === "delivery"
        ? "A signed handoff earned 75 XLM. Sample 11 missed the route limit by 25 metres, so the bonus stayed in escrow."
        : "The agent billed for four transfers. Two lines point to one transfer. Three recorded payments earned three fees, leaving one stipend and one fee in escrow.";
    return { name, title, description, initial, first, latest };
  });
}
export type SettlementStory = ReturnType<typeof settlementStories>[number];
