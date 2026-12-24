import { createHash } from "node:crypto";
import { deployment } from "@steed/schema";
import { parseArchive, type ReceiptArchive, trusted } from "@steed/sdk/check";
import { type Revision, validPairIds } from "./receipts";
import clean from "./samples/clean.json";
import delivery from "./samples/delivery.json";
import release from "./samples/deployment.json";
import missingHandoff from "./samples/missing-handoff.json";
import partialRefund from "./samples/partial-refund.json";
import payments from "./samples/payments.json";
import unfiledCorrection from "./samples/unfiled-correction.json";

// This digest comes from the independently provisioned Testnet release.
// Never derive a deployment or verification key from an imported receipt.
export const sampleDigest = "ba985cffdca020c11162a51371a76f15a2885d479ba7744dcca8e2b200baca7a";
export const samplePin = deployment.parse(release);
if (
  samplePin.network !== "testnet" ||
  createHash("sha256").update(JSON.stringify(samplePin)).digest("hex") !== sampleDigest
)
  throw new Error("Testnet example release changed");

const ids = new Set<string>();
function sample(raw: unknown): ReceiptArchive {
  const { receipt, history } = parseArchive(raw);
  for (const row of [receipt, ...history]) {
    if (!row.confirmed || !trusted(row, samplePin) || ids.has(row.publicId)) {
      throw new Error("Unexpected example receipt");
    }
    ids.add(row.publicId);
  }
  return { format: "steed-receipt-v1", receipt, history };
}
const samples = new Map([
  ["delivery", sample(delivery)],
  ["clean", sample(clean)],
  ["payments", sample(payments)],
  ["missing-handoff", sample(missingHandoff)],
  ["partial-refund", sample(partialRefund)],
  ["unfiled-correction", sample(unfiledCorrection)],
]);

export function expiryComparison() {
  const ids = ["partial-refund", "unfiled-correction"].map(
    (name) => samples.get(name)!.receipt.publicId,
  );
  return "/receipts/compare?ids=" + ids.join(",");
}
export function example(name: string, revision?: string | string[]) {
  const archive = samples.get(name);
  if (!archive) return null;
  const { receipt: head, history } = archive;
  const chain = [head, ...history];
  const index = revision === undefined ? 0 : chain.findIndex((r) => String(r.revision) === revision);
  if (index < 0) return null;
  return {
    head,
    archive: { format: archive.format, receipt: chain[index]!, history: chain.slice(index + 1) },
  };
}

export function sampleLink(publicId: string) {
  for (const [key, archive] of samples) {
    if (archive.receipt.publicId === publicId) return "/examples/" + key;
    const prior = archive.history.find((r) => r.publicId === publicId);
    if (prior) return "/examples/" + key + "?revision=" + prior.revision;
  }
  return null;
}

export function sampleReceipts() {
  return [...samples.values()].flatMap(({ receipt, history }) => [receipt, ...history]);
}
export function samplePaths() {
  return Object.fromEntries(sampleReceipts().map(({ publicId }) => [publicId, sampleLink(publicId)!]));
}
export function examplePair(ids: string[]) {
  if (!validPairIds(ids)) return;
  const records = sampleReceipts();
  const first = records.find((r) => r.publicId === ids[0]);
  const second = records.find((r) => r.publicId === ids[1]);
  if (first && second) return [first, second];
}

export function comparisonRequest(
  raw: string | string[] | undefined,
  archive: boolean,
): { ids: string[]; saved?: Revision[] } {
  const ids = typeof raw === "string" ? raw.split(",", 3) : [];
  if (!validPairIds(ids)) return { ids: [] };
  const pair = examplePair(ids);
  if (!pair) {
    // Never send a saved ID to a live service or issue any lookup from the archive.
    return { ids: archive || ids.some((id) => sampleLink(id)) ? [] : ids };
  }
  const saved = pair.map((receipt) => {
    const source = Array.from(samples.values()).find(
      (a) => a.receipt.agreement.id === receipt.agreement.id,
    )!;
    const history = source.history.filter((earlier) => earlier.revision < receipt.revision);
    return { receipt, history, historical: source.receipt.revision > receipt.revision };
  });
  return { ids, saved };
}
