// SPDX-License-Identifier: GPL-3.0-only
import { asHex } from "@steed/chain";
import { ServiceError } from "@steed/db";
import { derive, type LedgerResult } from "@steed/engine";
import { type Observation, type PaymentReference, UNRELATED_STROOPS } from "@steed/observer";
import type { TestnetRelease } from "@steed/provision";
import {
  type Agreement,
  allocation,
  feeCap,
  type ProofBundle,
  type Receipt,
  receipt,
  TERMS,
  xlm,
} from "@steed/schema";
import { archiveReceipt, type CheckOptions, checkArchive } from "@steed/sdk";

export type State = {
  agreement: Agreement;
  /** Only stipend references live here. The separate transfer cannot advance this cursor. */
  references: PaymentReference[];
  unrelated?: PaymentReference;
  observation?: Observation;
  receipts: Receipt[];
};

export function records(state: State) {
  const all = [...state.references];
  if (state.unrelated) all.splice(2, 0, state.unrelated);
  return all;
}

export function issue(
  release: TestnetRelease,
  state: State,
  result: LedgerResult,
  proof: ProofBundle | null,
) {
  const { agreement, receipts, observation } = state;
  const { job, row, effects } = result;
  const action = proof ? "claim" : "close";
  const previous = receipts.at(-1);
  const tx = effects[0];
  if (
    !row ||
    !tx?.confirmed ||
    tx.method !== action ||
    effects.length !== 1 ||
    row.revision !== receipts.length + 1 ||
    row.revision !== job.revision ||
    row.paid !== job.paid ||
    row.refunded !== job.returned ||
    row.closed !== job.closed ||
    row.delta !== row.paid - BigInt(previous?.fees.paid ?? 0) ||
    row.principal !== 0n ||
    row.principal_back !== 0n ||
    (proof && (row.outcome !== state.references.length || row.count !== observation?.records.length))
  )
    throw new ServiceError("STALE_REVISION");
  const fees = allocation(feeCap("payments"), row.paid, row.closed);
  if (BigInt(fees.refunded) !== row.refunded) throw new ServiceError("SOURCE_MISMATCH");
  return receipt.parse({
    version: 1,
    publicId: derive(
      release.authorities.secret,
      "receipt",
      agreement.epoch,
      agreement.id,
      String(row.revision),
    ).slice(0, 38),
    previous: previous?.publicId ?? null,
    agreement,
    revision: row.revision,
    action,
    context: asHex(row.context),
    evidence: proof ? observation?.evidence : null,
    proof,
    keyHash: release.deployment.payments.keyHash,
    fees,
    delta: row.delta.toString(),
    // Ordinary provider payments never pass through the contract's principal reserve.
    principal: null,
    outcome: proof ? row.outcome : null,
    confirmed: tx.confirmed,
    settledAt: Number(row.at),
  });
}

export async function checkedArchive(receipts: Receipt[], options: Omit<CheckOptions, "earlier">) {
  const current = receipts.at(-1);
  if (!current) throw new ServiceError("NOT_FOUND");
  const archive = await archiveReceipt(current, async (id) => receipts.find((r) => r.publicId === id));
  const checks = await checkArchive(archive, options);
  const expected = receipts.some((r) => r.proof) ? "valid" : "not-required";
  if (checks.source !== "pinned" || checks.economics !== "valid" || checks.proof !== expected)
    throw new ServiceError("INVALID_PROOF");
  if (options.settlement && (checks.ledger !== "confirmed" || checks.freshness !== "latest"))
    throw new ServiceError(
      checks.ledger === "unavailable" || checks.ledger === "recorded"
        ? "HISTORY_UNAVAILABLE"
        : "UNTRUSTED_EVIDENCE",
    );
  return { archive, checks };
}

export function summarize(state: State, mixed = false) {
  const r = state.receipts.at(-1);
  const count = state.references.length;
  const stipend = BigInt(count) * TERMS.beneficiary;
  const unrelated = state.unrelated ? UNRELATED_STROOPS : 0n;
  const earned = state.receipts.findLast((item) => item.action === "claim");
  const fees = r?.fees ?? allocation(feeCap("payments"));
  return {
    agreementId: state.agreement.id,
    workEnd: state.agreement.workEnd,
    claimEnd: state.agreement.claimEnd,
    providerPayments: count + Number(!!state.unrelated),
    providerPaidXlm: xlm(stipend + unrelated),
    ...(mixed
      ? {
          mode: "mixed",
          stipendPayments: count,
          stipendPaidXlm: xlm(stipend),
          unrelatedPayments: Number(!!state.unrelated),
          unrelatedPaidXlm: xlm(unrelated),
          // The confirmed receipt binds both values. A proof may count more
          // records than it awards, but no fee may survive this subtraction.
          unrelatedFeeXlm: xlm(BigInt(fees.paid) - BigInt(earned?.outcome ?? 0) * TERMS.commission),
          networkFeesIncluded: false,
          claimedRecords: earned?.evidence?.count ?? 0,
          matchedRecords: earned?.outcome ?? 0,
        }
      : {}),
    feeReserveXlm: {
      released: xlm(BigInt(fees.paid)),
      held: xlm(BigInt(fees.held)),
      returned: xlm(BigInt(fees.refunded)),
    },
    revision: r?.revision ?? 0,
    latestAction: r?.action ?? "fund",
    latestDeltaXlm: xlm(BigInt(r?.delta ?? 0)),
    settlementHash: r?.confirmed?.hash ?? null,
  };
}
