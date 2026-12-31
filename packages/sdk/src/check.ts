import {
  claimContext,
  type Deployment,
  deployment,
  type Kind,
  type ProofBundle,
  type Receipt,
  receipt,
  TERMS,
} from "@steed/schema";

export type ProofCheck = (kind: Kind, proof: ProofBundle, expectedKeyHash: string) => Promise<boolean>;
/** "recorded" means the transaction has left the RPC's history, but the contract still stores the same
 * result. It covers the amounts, outcome, evidence, terms, ledger and close time. It cannot cover the
 * transaction hash, the event index or the submitted proof, so supply a `proof` check as well. */
export type SettlementCheck = (
  r: Receipt,
  pin: Deployment,
) => Promise<{
  result: "confirmed" | "recorded" | "unavailable" | "mismatch";
  latest?: number;
}>;
export type CheckedReceipt = {
  source: "pinned" | "untrusted";
  proof: "valid" | "invalid" | "unavailable" | "not-required";
  economics: "valid" | "invalid" | "incomplete";
  ledger: "confirmed" | "recorded" | "mismatch" | "unavailable" | "local";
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
const MAX_REVISIONS = 5;
function invalid(): never {
  throw new ReceiptError("INVALID_RECEIPT");
}

export function parseReceipt(value: unknown): Receipt {
  try {
    const r = receipt.parse(value);
    if (r.revision > MAX_REVISIONS || (r.agreement.kind === "mission" && r.revision > 2)) invalid();
    if (r.principal && BigInt(r.principal.paid) % TERMS.beneficiary !== 0n) invalid();
    return r;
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
    prior.keyHash === r.keyHash &&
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
    (r.agreement.kind !== "mission" ||
      (prior.evidence !== null &&
        r.context === claimContext(r.agreement, prior.revision, prior.evidence))) &&
    (!r.evidence ||
      !prior.evidence ||
      (r.evidence.count > prior.evidence.count && r.evidence.observedAt >= prior.evidence.observedAt))
  );
}
export type ReceiptArchive = {
  format: "steed-receipt-v1";
  receipt: Receipt;
  /** Direct predecessor first, then successively older receipts. */
  history: Receipt[];
};

function validLink(chain: Receipt[], prior: Receipt) {
  return (
    follows(chain.at(-1)!, prior) &&
    !chain.some(
      (r) =>
        r.publicId === prior.publicId || (prior.confirmed && r.confirmed?.hash === prior.confirmed.hash),
    )
  );
}

/** A bare receipt can stand alone. An export that advertises history must include its entire chain. */
export function parseArchive(input: unknown): Pick<ReceiptArchive, "receipt" | "history"> {
  if (!input || typeof input !== "object" || !("format" in input))
    return { receipt: parseReceipt(input), history: [] };
  if (
    Object.keys(input).sort().join(",") !== "format,history,receipt" ||
    input.format !== "steed-receipt-v1" ||
    !("receipt" in input) ||
    !("history" in input) ||
    !Array.isArray(input.history) ||
    input.history.length >= MAX_REVISIONS
  )
    invalid();
  const current = parseReceipt(input.receipt);
  if (input.history.length !== current.revision - 1) invalid();
  const chain = [current];
  for (const raw of input.history) {
    const prior = parseReceipt(raw);
    if (!validLink(chain, prior)) invalid();
    chain.push(prior);
  }
  return { receipt: current, history: chain.slice(1) };
}

/** Stop on the first invalid link before following another public ID. */
export async function archiveReceipt(
  r: Receipt,
  earlier: (id: string) => Promise<unknown>,
): Promise<ReceiptArchive> {
  const current = parseReceipt(r);
  const chain = [current];
  while (chain.at(-1)?.previous) {
    const prior = parseReceipt(await earlier(chain.at(-1)!.previous!));
    if (!validLink(chain, prior)) invalid();
    chain.push(prior);
  }
  return { format: "steed-receipt-v1", receipt: current, history: chain.slice(1) };
}

export async function checkArchive(
  input: unknown,
  options: Omit<CheckOptions, "earlier">,
): Promise<CheckedReceipt> {
  const { receipt: current, history } = parseArchive(input);
  return checkReceipt(current, {
    ...options,
    earlier: async (id) => history.find((r) => r.publicId === id),
  });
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
    if (!validLink(chain, prior)) {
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
    // A valid close or repair must not mask a substituted earlier transaction in a bundle.
    let latest = 0;
    result.ledger = "confirmed";
    for (const r of chain) {
      try {
        const status = await options.settlement(r, pin);
        const matched = status.result === "confirmed" || status.result === "recorded";
        if (
          status.result === "mismatch" ||
          (matched &&
            status.latest !== undefined &&
            (!Number.isSafeInteger(status.latest) || status.latest < current.revision))
        ) {
          result.ledger = "mismatch";
          break;
        }
        if (!matched) result.ledger = "unavailable";
        else {
          if (status.result === "recorded" && result.ledger === "confirmed") result.ledger = "recorded";
          latest = Math.max(latest, status.latest ?? 0);
        }
      } catch {
        result.ledger = "unavailable";
      }
    }
    if (result.ledger !== "mismatch" && result.ledger !== "unavailable" && latest)
      result.freshness = latest > current.revision ? "historical" : "latest";
  }
  return result;
}
