import { type Deployment, deployment, digest, hashParts } from "@steed/schema";
import { parseArchive, type ReceiptArchive, trusted } from "@steed/sdk/check";

export type FreshImportResult = { pin: Deployment; archive: ReceiptArchive };
export type FreshField = "deployment" | "receipt" | "digest";

export class FreshImportError extends Error {
  constructor(
    readonly field: FreshField,
    message: string,
  ) {
    super(message);
  }
}

async function json(file: Blob, field: Exclude<FreshField, "digest">, kb: number): Promise<unknown> {
  if (!file.size || file.size > kb * 1024)
    throw new FreshImportError(field, `Choose a nonempty ${field}.json file up to ${kb} KB.`);
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer()));
  } catch {
    throw new FreshImportError(field, `Cannot read ${field}.json. Choose the original JSON file.`);
  }
}

/** Only trust a digest obtained separately from the submitted files. The site fixes the
 * contract code and proof release. A fresh deployment may have different instance IDs. */
export async function openFreshImport(
  release: Pick<Deployment, "coreHash" | "verifierHash">,
  manifest: Blob,
  receiptFile: Blob,
  expected: string,
): Promise<FreshImportResult> {
  const fingerprint = expected.trim();
  if (!digest.safeParse(fingerprint).success)
    throw new FreshImportError(
      "digest",
      "Paste the 64 lowercase hexadecimal characters from deploymentSha256.",
    );
  const parsed = deployment.safeParse(await json(manifest, "deployment", 16));
  if (!parsed.success)
    throw new FreshImportError("deployment", "Choose the public deployment.json from your run.");
  // Identical to deploymentPin in @steed/provision, without importing server code.
  if (hashParts(JSON.stringify(parsed.data)) !== fingerprint)
    throw new FreshImportError(
      "digest",
      "Digest mismatch. Check deploymentSha256 and the deployment file against your terminal.",
    );
  const { testnetPin } = await import("@steed/sdk/rpc");
  let pin: Deployment;
  try {
    // testnetPin checks Testnet, native XLM, contract addresses and both proof releases.
    pin = testnetPin(parsed.data);
    if (pin.coreHash !== release.coreHash || pin.verifierHash !== release.verifierHash) throw Error();
  } catch {
    throw new FreshImportError(
      "deployment",
      "This deployment does not match Steed’s supported Testnet contracts and proof keys.",
    );
  }

  const file = await json(receiptFile, "receipt", 256);
  try {
    if (!file || typeof file !== "object" || !("format" in file)) throw Error();
    const { receipt, history } = parseArchive(file);
    if (![receipt, ...history].every((row) => trusted(row, pin))) throw Error();
    return { pin, archive: { format: "steed-receipt-v1", receipt, history } };
  } catch {
    throw new FreshImportError(
      "receipt",
      "Choose a complete receipt.json from this deployment. Check that both files belong to the same run.",
    );
  }
}
