import { toInvocation } from "@steed/chain";
import { ServiceError } from "@steed/db";
import { agreement, receipt } from "@steed/schema";
import type { SavedState } from "./jobs";
import type { Ledger } from "./ledger";

// A repeat is a read of a successful, published claim. No caller-supplied proof,
// revision, network, invocation or signing request may enter this path.
export async function checkClaimReplay(
  ledger: Ledger,
  state: SavedState,
  publicId: string,
  lookup: () => Promise<unknown>,
  now: number,
) {
  const latest = state.receipts.at(-1);
  if (
    !ledger.simulateRepeat ||
    !state.payment ||
    state.agreement.kind !== "payments" ||
    (state.stage !== "held" && state.stage !== "paid") ||
    latest?.action !== "claim" ||
    latest.publicId !== publicId
  )
    throw new ServiceError("NOT_FOUND");

  const parsed = receipt.safeParse(await lookup());
  const terms = agreement.safeParse(state.agreement);
  if (!parsed.success || !terms.success) throw new ServiceError("UNTRUSTED_EVIDENCE");
  const r = parsed.data;
  const pin = ledger.deployment;
  if (
    r.action !== "claim" ||
    !r.proof ||
    r.publicId !== publicId ||
    r.revision !== state.revision ||
    r.revision !== latest.revision ||
    r.agreement.source !== "contract" ||
    JSON.stringify(r.agreement) !== JSON.stringify(terms.data) ||
    r.agreement.network !== pin.network ||
    r.agreement.epoch !== pin.epoch ||
    r.agreement.core !== pin.core ||
    r.agreement.verifier !== pin.payments.verifier ||
    r.keyHash !== pin.payments.keyHash ||
    r.fees.paid !== state.fees.paid ||
    r.fees.paid !== latest.fees.paid ||
    r.delta !== latest.delta ||
    r.settledAt !== latest.settledAt ||
    r.confirmed?.hash !== latest.confirmed?.hash ||
    r.confirmed?.ledger !== latest.confirmed?.ledger ||
    r.confirmed?.eventIndex !== latest.confirmed?.eventIndex ||
    r.confirmed?.closedAt !== latest.confirmed?.closedAt
  )
    throw new ServiceError("UNTRUSTED_EVIDENCE");

  const history = state.internal.calls;
  const original = history.findLast((call) => call.method === "claim");
  const call = toInvocation({
    method: "claim",
    id: r.agreement.id,
    prior: r.revision - 1,
    bundle: r.proof,
  });
  if (
    !original ||
    original.at !== r.settledAt ||
    call.args.length !== original.args.length ||
    call.args.some((arg, index) => arg !== original.args[index])
  )
    throw new ServiceError("UNTRUSTED_EVIDENCE");

  const result = await ledger.simulateRepeat(r, history, now);
  if (
    result.error !== 9 ||
    (pin.network === "testnet"
      ? !r.confirmed ||
        !Number.isSafeInteger(result.ledger) ||
        result.ledger === null ||
        result.ledger < r.confirmed.ledger
      : result.ledger !== null)
  )
    throw new ServiceError("SERVICE_UNAVAILABLE");
  return {
    publicId,
    revision: r.revision,
    network: pin.network,
    ledger: result.ledger,
    reason: "STALE_REVISION" as const,
    additionalStroops: "0" as const,
  };
}
