import { createHash } from "node:crypto";
import { type Deployment, digest } from "@steed/schema";
import type { DispatchReport } from "@steed/sdk/dispatch";
import report from "../../../examples/dispatch-budget/report.json";

// Bind captions to the inspected example, including the four simulation results.
const reportDigest = "c401277d310409effa36611eb9b943de0e9aef0e2f036b95a9f4376c40a6b16b";
const operations = [
  [
    "deploy",
    "Create budget",
    "The owner deployed a dedicated budget. Its owner and settlement contract are fixed.",
  ],
  ["topUp", "Deposit", "The owner deposited Testnet XLM. Nobody has permission to dispatch yet."],
  [
    "grant",
    "Authorize jobs",
    "The dispatcher can choose from two 44 XLM payment runs and a 100 XLM flight. All three share a 100 XLM cap.",
  ],
  [
    "launch",
    "Fund payments",
    "The dispatcher chose a payment run. Its 40 XLM principal and 4 XLM maximum fee moved into escrow.",
  ],
  [
    "pay_once",
    "Pay a ticket",
    "The worker sent one stipend. Stellar moved 10 XLM and recorded the ticket together.",
  ],
  [
    "claim",
    "Pay the operator",
    "A proof of one confirmed transfer earned the operator 1 XLM. The other three tickets are still open.",
  ],
  [
    "stop",
    "Stop work",
    "The owner revoked further spending on this job. The completed payment and earned fee stand.",
  ],
  [
    "close",
    "Return the remainder",
    "The deadline passed. Steed returned 30 XLM in unused stipends and 3 XLM in fees to the budget.",
  ],
  [
    "cancel",
    "Cancel future jobs",
    "A second 44 XLM job still fit. The owner cancelled the grant before anyone could launch it.",
  ],
  [
    "withdraw",
    "Withdraw balance",
    "The contract returned the remaining balance to its fixed owner. Network fees are separate.",
  ],
] as const;

export function budgetStory(pin: Deployment) {
  if (
    pin.network !== "testnet" ||
    report.core !== pin.core ||
    createHash("sha256").update(JSON.stringify(report)).digest("hex") !== reportDigest
  )
    throw Error("Unreviewed dispatch example");
  const example = report as DispatchReport;
  let balance = 0n,
    escrow = 0n,
    paid = 0n,
    fees = 0n,
    withdrawn = 0n,
    cap = 0n,
    committed = 0n,
    total = 0n;
  const frames = operations.map(([method, label, note], i) => {
    const row = example.transactions[i]!;
    if (row.method !== method || !digest.safeParse(row.hash).success)
      throw Error("Invalid dispatch history");
    const n = BigInt(row.stroops);
    switch (method) {
      case "topUp":
        total += n;
        balance += n;
        break;
      case "grant":
        cap = BigInt(example.final.cap);
        break;
      case "launch":
        balance -= n;
        escrow += n;
        committed += n;
        break;
      case "pay_once":
        escrow -= n;
        paid += n;
        break;
      case "claim":
        escrow -= n;
        fees += n;
        break;
      case "close":
        balance += n;
        escrow -= n;
        break;
      case "withdraw":
        balance -= n;
        withdrawn += n;
        break;
    }
    const funds = { balance, escrow, paid, fees, withdrawn };
    if (
      committed > cap ||
      Object.values(funds).some((v) => v < 0n) ||
      Object.values(funds).reduce((sum, v) => sum + v, 0n) !== total
    )
      throw Error("Unbalanced dispatch history");
    const active = cap > 0n && i < 8;
    return {
      ...row,
      method,
      label,
      note,
      available: String(active ? cap - committed : 0n),
      committed: String(committed),
      cap: String(cap),
      active,
      total: String(total),
      funds: {
        balance: String(balance),
        escrow: String(escrow),
        paid: String(paid),
        fees: String(fees),
        withdrawn: String(withdrawn),
      },
    };
  });
  if (
    example.final.balance !== String(balance) ||
    example.final.committed !== String(committed) ||
    !example.final.cancelled ||
    frames.length !== example.transactions.length
  )
    throw Error("Inconsistent dispatch history");
  return { frames, example };
}
export type BudgetStory = ReturnType<typeof budgetStory>;
