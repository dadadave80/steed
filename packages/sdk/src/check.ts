import {
  type Deployment,
  deployment,
  type Kind,
  type ProofBundle,
  type Receipt,
  receipt,
  TERMS,
} from "@steed/schema";

export type ProofCheck = (kind: Kind, proof: ProofBundle, expectedKeyHash: string) => Promise<boolean>;
export type SettlementCheck = (
  r: Receipt,
  pin: Deployment,
) => Promise<{
  result: "confirmed" | "unavailable" | "mismatch";
  latest?: number;
}>;
export type CheckedReceipt = {
  source: "pinned" | "untrusted";
  proof: "valid" | "invalid" | "unavailable" | "not-required";
  economics: "valid" | "invalid" | "incomplete";
  ledger: "confirmed" | "mismatch" | "unavailable" | "local";
  freshness: "latest" | "historical" | "unknown";
};
export type CheckOptions = {
  /** Supply this through an independent channel. Receipt files cannot choose trusted keys. */
  pin: Deployment;
  proof?: ProofCheck;
  settlement?: SettlementCheck;
  earlier?: (publicId: string) => Promise<unknown>;
};
export class ReceiptError extends Error {
  constructor(public readonly code: "INVALID_RECEIPT" | "DEPLOYMENT_MISMATCH" | "NETWORK_UNAVAILABLE") {
    super(
      {
        INVALID_RECEIPT: "This file is not a valid Steed receipt.",
        DEPLOYMENT_MISMATCH: "The receipt conflicts with the trusted deployment.",
        NETWORK_UNAVAILABLE: "Unable to retrieve this receipt.",
      }[code],
    );
  }
}
export function parseReceipt(value: unknown): Receipt {
  try {
    return receipt.parse(value);
  } catch {
    throw new ReceiptError("INVALID_RECEIPT");
  }
}
export function trusted(r: Receipt, pin: Deployment) {
  const a = r.agreement;
  const p = pin[a.kind];
  return (
    a.epoch === pin.epoch &&
    a.network === pin.network &&
    a.core === pin.core &&
    a.verifier === p.verifier &&
    r.keyHash === p.keyHash &&
    a.payee === pin.payee &&
    a.asset === pin.asset &&
    a.sponsor === pin.sponsor &&
    a.workEnd - a.openedAt <= TERMS.workSeconds &&
    a.workEnd - a.openedAt >= 10 &&
    a.claimEnd - a.workEnd <= TERMS.filingSeconds &&
    a.claimEnd - a.workEnd >= 10
  );
}
function follows(r: Receipt, prior: Receipt) {
  return (
    prior.publicId === r.previous &&
    prior.publicId !== r.publicId &&
    prior.revision + 1 === r.revision &&
    JSON.stringify(prior.agreement) === JSON.stringify(r.agreement) &&
    prior.settledAt <= r.settledAt &&
    prior.action === "claim" &&
    prior.fees.held !== "0" &&
    (prior.confirmed === null ||
      (!!r.confirmed &&
        prior.confirmed.ledger <= r.confirmed.ledger &&
        prior.confirmed.hash !== r.confirmed.hash)) &&
    BigInt(r.fees.paid) - BigInt(prior.fees.paid) === BigInt(r.delta) &&
    (!prior.principal || (!!r.principal && BigInt(prior.principal.paid) <= BigInt(r.principal.paid))) &&
    (!r.evidence ||
      !prior.evidence ||
      (r.evidence.count > prior.evidence.count && r.evidence.observedAt >= prior.evidence.observedAt))
  );
}
/** Independently track proof validity, financial continuity and live ledger availability. */
export async function checkReceipt(input: unknown, options: CheckOptions): Promise<CheckedReceipt> {
  const current = parseReceipt(input);
  const pin = deployment.parse(options.pin);
  const result: CheckedReceipt = {
    source: "pinned",
    proof: "not-required",
    economics: "valid",
    ledger: current.agreement.network === "local" ? "local" : "unavailable",
    freshness: "unknown",
  };
  const chain: Receipt[] = [current];
  while (chain.at(-1)?.previous) {
    let raw: unknown;
    try {
      raw = await options.earlier?.(chain.at(-1)!.previous!);
    } catch {
      raw = null;
    }
    if (raw == null) {
      result.economics = "incomplete";
      break;
    }
    const prior = parseReceipt(raw);
    if (!follows(chain.at(-1)!, prior)) {
      result.economics = "invalid";
      break;
    }
    chain.push(prior);
  }
  const first = chain.at(-1)!;
  if (first.revision === 1 && first.delta !== first.fees.paid) result.economics = "invalid";
  if (!chain.every((r) => trusted(r, pin))) {
    result.source = "untrusted";
    result.proof = "unavailable";
    return result;
  }
  const proofs = chain.filter((r) => r.proof);
  if (proofs.length) {
    result.proof = "valid";
    if (!options.proof) result.proof = "unavailable";
    else
      for (const r of proofs) {
        try {
          if (!(await options.proof(r.agreement.kind, r.proof!, r.keyHash))) {
            result.proof = "invalid";
            break;
          }
        } catch {
          result.proof = "unavailable";
          break;
        }
      }
  } else if (current.previous) result.proof = "unavailable";
  if (current.agreement.network === "testnet" && options.settlement) {
    try {
      const { result: ledger, latest } = await options.settlement(current, pin);
      result.ledger = ledger;
      if (ledger === "confirmed" && latest !== undefined) {
        if (latest < current.revision) result.ledger = "mismatch";
        else result.freshness = latest > current.revision ? "historical" : "latest";
      }
    } catch {
      result.ledger = "unavailable";
    }
  }
  return result;
}
