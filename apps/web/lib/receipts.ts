import { type Deployment, publicId, type Receipt, xlm } from "@steed/schema";
import { type CheckedReceipt, checkReceipt, parseReceipt, type SettlementCheck } from "@steed/sdk/check";

export function sameReceipt(value: unknown, id: string) {
  const r = parseReceipt(value);
  if (r.publicId !== id) throw new Error("Receipt identifier does not match its address");
  return r;
}
export function receiptId(value: string, origin: string): string | null {
  const input = value.trim();
  if (publicId.safeParse(input).success) return input;
  try {
    const url = new URL(input, origin);
    if (url.origin !== origin || url.username || url.password || url.search || url.hash) return null;
    const match = url.pathname.match(/^\/r\/([^/]+)\/?$/);
    return match && publicId.safeParse(match[1]).success ? match[1]! : null;
  } catch {
    return null;
  }
}
export function describe(r: Receipt) {
  const mission = r.agreement.kind === "mission";
  const local = r.agreement.network === "local";
  const closed = r.action === "close";
  const held = r.fees.held !== "0";
  const amount = closed ? r.fees.refunded : held ? r.fees.held : r.fees.paid;
  const status = closed ? "returned" : held ? "held" : "paid";
  const source = r.agreement.source;
  const sourceName =
    source === "simulator"
      ? "Signed simulation"
      : source === "observer"
        ? "Independent observer"
        : "Contract record";
  const detail =
    source === "simulator"
      ? "The simulator and receiving dock sign the same flight record. The proof checks that input against the agreed corridor. It cannot establish that a real aircraft flew."
      : source === "contract"
        ? "The payment contract commits to a transfer in the same transaction that moves the funds. The proof checks distinct matches against a private roster."
        : "A designated observer signs its reading of standard Stellar payments. The proof relies on that observer to report the ledger accurately.";
  const explanation = closed
    ? "The claim window closed. The sponsor recovered the unused reserve."
    : mission
      ? held
        ? "Delivery confirmed. The flight left the agreed corridor."
        : "Delivery confirmed. All 16 samples passed the corridor check."
      : held
        ? r.outcome + " of 4 obligations matched distinct transfers."
        : "All four obligations matched distinct transfers.";
  return {
    mission,
    local,
    closed,
    held,
    source,
    sourceName,
    detail,
    amount,
    status,
    explanation,
    title: mission ? "Delivery" : "Disbursement",
    network: local ? "Local rehearsal" : "Stellar Testnet",
    heading: xlm(amount) + " XLM " + status,
  };
}

export type Review = { result: CheckedReceipt; checkedAt: number };
export async function review(
  r: Receipt,
  pin: Deployment,
  history: Receipt[],
  signal: AbortSignal,
  online = true,
): Promise<Review> {
  const { verifyInWorker } = await import("@steed/prover-worker");
  const { validBundle } = await import("@steed/prover/signals");
  const settlement: SettlementCheck = async (item, expected) => {
    if (signal.aborted || !online) return { result: "unavailable" };
    const { testnetRpc } = await import("@steed/sdk/rpc");
    const service = testnetRpc("https://soroban-testnet.stellar.org", expected);
    return service.settlement(item, expected);
  };
  const result = await checkReceipt(r, {
    pin,
    proof: async (kind, bundle, keyHash) =>
      pin[kind].keyHash === keyHash &&
      validBundle(bundle) &&
      verifyInWorker(bundle, { manifestSha256: process.env.NEXT_PUBLIC_PROOFS_HASH!, signal }),
    earlier: async (id) => history.find((previous) => previous.publicId === id),
    settlement,
  });
  return { result, checkedAt: Math.floor(Date.now() / 1000) };
}
export function saveFile(value: unknown, stem: string) {
  const file = new Blob([JSON.stringify(value, null, 2) + "\n"], { type: "application/json" });
  const target = URL.createObjectURL(file);
  const link = document.createElement("a");
  link.href = target;
  link.download = "steed-" + stem + ".json";
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(target), 30000);
}
