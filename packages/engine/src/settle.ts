import { asField, asHex } from "@steed/chain";
import { type ClaimInput, type ExecutionResult, ServiceError } from "@steed/db";
import { proofInputs, validBundle } from "@steed/prover";
import { verifyProof } from "@steed/prover/engine";
import {
  allocation,
  claimContext,
  feeCap,
  type ProofBundle,
  proofBundle,
  type Receipt,
  receipt,
  TERMS,
} from "@steed/schema";
import type { SavedState } from "./jobs";
import { assertJob } from "./jobs";
import type { Ledger, LedgerResult } from "./ledger";
import { derive } from "./releases";

export async function checkClaim(ledger: Ledger, s: SavedState, input: ClaimInput) {
  if (input.revision !== s.revision) throw new ServiceError("STALE_REVISION");
  if (s.stage !== "provable" || !s.evidence || !s.request) throw new ServiceError("EVIDENCE_INCOMPLETE");
  const { agreement: a, request } = s;
  const raw = { policy: a.kind, proof: input.proof, publicSignals: input.publicSignals };
  const context = claimContext(a, s.revision, s.evidence);
  const fail = new ServiceError("INVALID_PROOF");
  if (request.context !== context || !validBundle(raw)) throw fail;
  const expected = proofInputs(request).publicSignals;
  if (raw.publicSignals.some((v, i) => v !== expected[i])) throw fail;
  // The browser proves. Verify before allowing an untrusted payload to spend sponsorship.
  // In local rehearsal the release contract verifies independently in an isolated process.
  if (a.network === "testnet" && !(await verifyProof(raw, ledger.keys[a.kind]).catch(() => false)))
    throw fail;
  return proofBundle.parse(raw);
}

export function settle(
  ledger: Ledger,
  s: SavedState,
  result: LedgerResult,
  bundle: ProofBundle | null,
): ExecutionResult<SavedState, Receipt> {
  const { agreement: a } = s;
  const { job: j, row } = result;
  assertJob(a.id, s.internal.plan, j);
  const method = bundle ? "claim" : "close";
  const effect = result.effects.at(-1);
  if (
    !row ||
    row.revision !== s.revision + 1 ||
    row.revision !== j.revision ||
    row.paid !== j.paid ||
    row.delta !== j.paid - BigInt(s.fees.paid) ||
    row.refunded !== j.returned ||
    row.closed !== j.closed ||
    row.count !== j.count ||
    asField(row.root) !== asField(j.root) ||
    effect?.method !== method ||
    (method === "close" && !j.closed)
  )
    throw new ServiceError("STALE_REVISION");
  const fees = allocation(feeCap(a.kind), j.paid, j.closed);
  const principal =
    a.source === "contract" ? allocation(4n * TERMS.beneficiary, row.principal, j.closed) : null;
  if (
    BigInt(fees.refunded) !== row.refunded ||
    BigInt(principal?.refunded ?? 0) !== row.principal_back ||
    (principal && row.principal !== BigInt(j.count) * TERMS.beneficiary)
  )
    throw new ServiceError("SOURCE_MISMATCH");
  const publicId = derive(
    ledger.authorities.secret,
    "receipt",
    a.epoch,
    a.id,
    String(row.revision),
  ).slice(0, 38);
  const parsed = receipt.parse({
    version: 1,
    publicId,
    previous: s.receipts.at(-1)?.publicId ?? null,
    agreement: a,
    revision: row.revision,
    action: method,
    context: asHex(row.context),
    evidence: bundle ? s.evidence : null,
    proof: bundle,
    keyHash: ledger.deployment[a.kind].keyHash,
    fees,
    delta: row.delta.toString(),
    principal,
    outcome: bundle ? row.outcome : null,
    confirmed: effect.confirmed,
    settledAt: Number(row.at),
  });
  const { revision, action, delta, outcome, confirmed, settledAt } = parsed;
  s.stage = j.closed ? (bundle ? "paid" : "returned") : "held";
  s.revision = revision;
  s.fees = fees;
  s.principal = principal;
  s.receipts.push({ publicId, revision, action, delta, fees, principal, outcome, confirmed, settledAt });
  s.history.push(...result.effects);
  s.internal.calls = result.history;
  return {
    state: s,
    terminal: j.closed,
    finishAt: null,
    receipt: { publicId, bundle: parsed },
    events: [
      { type: bundle ? "claim.settled" : "reserve.returned", payload: { publicId, revision, delta } },
    ],
  };
}
