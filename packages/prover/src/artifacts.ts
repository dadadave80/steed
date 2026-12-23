import { type Policy, ProofError, SIGNAL_ORDER } from "./signals";

export interface Asset {
  file: string;
  bytes: number;
  sha256: string;
}

export interface CircuitRelease {
  sourceSha256: string;
  r1csSha256: string;
  contributionBlake2b: string;
  wasm: Asset;
  zkey: Asset;
  vk: Asset;
  vector: Asset;
}

export interface ProofRelease {
  schema: "steed.proofs.v1";
  curve: "bn128";
  protocol: "groth16";
  setup: "test-only";
  signalOrder: readonly string[];
  phaseOne: { url: string; blake2b: string };
  tools: { circom: string; circomlib: string; snarkjs: string };
  sharedSourceSha256: string;
  policies: Record<Policy, CircuitRelease>;
}

export interface SiteManifest extends ProofRelease {
  worker: Asset;
}

export async function sha256(bytes: Uint8Array): Promise<string> {
  const view = new Uint8Array(bytes);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", view));
  return Array.from(digest, (x) => x.toString(16).padStart(2, "0")).join("");
}

export async function checkAsset(asset: Asset, data: Uint8Array): Promise<void> {
  if (asset.bytes !== data.length || asset.sha256 !== (await sha256(data))) {
    throw new ProofError("ARTIFACT_MISMATCH");
  }
}

export function checkRelease(manifest: ProofRelease): void {
  if (
    manifest?.schema !== "steed.proofs.v1" ||
    manifest.curve !== "bn128" ||
    manifest.protocol !== "groth16" ||
    manifest.setup !== "test-only" ||
    JSON.stringify(manifest.signalOrder) !== JSON.stringify(SIGNAL_ORDER)
  ) {
    throw new ProofError("ARTIFACT_MISMATCH");
  }
  for (const policy of ["mission", "payments"] as const) {
    const circuit = manifest.policies?.[policy];
    if (
      !circuit ||
      circuit.wasm?.file !== `${policy}.wasm` ||
      circuit.zkey?.file !== `${policy}.zkey` ||
      circuit.vk?.file !== `${policy}.vk.json` ||
      circuit.vector?.file !== `${policy}.vector.json`
    ) {
      throw new ProofError("ARTIFACT_MISMATCH");
    }
  }
}
