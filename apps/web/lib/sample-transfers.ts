import { digest, feeCap, TERMS } from "@steed/schema";
import data from "./samples/transfers.json";

export type SavedTransfer = Readonly<{ hash: string; ledger: number; stroops: string }>;
export type SavedTransfers = Readonly<{
  funding: SavedTransfer;
  seal?: SavedTransfer;
  principal: readonly SavedTransfer[];
}>;

// These are transaction references, not attestations. The judge command's --network mode
// checks each envelope and the corresponding transfer effects against the funded job.
const index = new Map<string, SavedTransfers>();
const hashes = new Set<string>();
for (const [id, entry] of Object.entries(data)) {
  const { funding, principal } = entry;
  const seal = "seal" in entry ? entry.seal : undefined;
  const budget = principal.length
    ? feeCap("payments") + TERMS.beneficiary * BigInt(TERMS.count)
    : feeCap("mission");
  if (
    !digest.safeParse(id).success ||
    Object.keys(entry).sort().join() !== (seal ? "funding,principal,seal" : "funding,principal") ||
    (seal && principal.length !== 0) ||
    !Array.isArray(principal) ||
    principal.length > TERMS.count
  )
    throw new Error("Invalid saved transfer group");

  let last = 0;
  for (const tx of [funding, ...(seal ? [seal] : principal)]) {
    if (
      Object.keys(tx).sort().join() !== "hash,ledger,stroops" ||
      !digest.safeParse(tx.hash).success ||
      hashes.has(tx.hash) ||
      !Number.isSafeInteger(tx.ledger) ||
      tx.ledger <= last ||
      tx.stroops !== String(tx === funding ? budget : tx === seal ? 0n : TERMS.beneficiary)
    )
      throw new Error("Invalid saved transfer reference");
    hashes.add(tx.hash);
    last = tx.ledger;
    Object.freeze(tx);
  }
  Object.freeze(principal);
  index.set(id, Object.freeze(entry));
}

export function savedTransfers(id: string): SavedTransfers | undefined {
  return index.get(id);
}
