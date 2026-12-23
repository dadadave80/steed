import { groth16 } from "snarkjs";
import { proofInputs } from "./inputs";
import {
  type ProofBundle,
  ProofError,
  type ProofRequest,
  SIGNAL_ORDER,
  validBundle,
  validSignals,
} from "./signals";

export interface ProvingAssets {
  wasm: Uint8Array;
  zkey: Uint8Array;
  vk: unknown;
}

/** Accept only the caller's pinned verification key, never one supplied inside a receipt. */
export function checkKey(vk: unknown): void {
  const key = vk as Record<string, unknown> | null;
  if (
    key?.curve !== "bn128" ||
    key.protocol !== "groth16" ||
    key.nPublic !== SIGNAL_ORDER.length ||
    !Array.isArray(key.IC) ||
    key.IC.length !== SIGNAL_ORDER.length + 1 ||
    JSON.stringify(key.vk_gamma_2) === JSON.stringify(key.vk_delta_2)
  ) {
    throw new ProofError("ARTIFACT_MISMATCH");
  }
}

export async function verifyProof(bundle: ProofBundle, vk: unknown): Promise<boolean> {
  checkKey(vk);
  if (!validBundle(bundle)) return false;
  return groth16.verify(vk, bundle.publicSignals, bundle.proof);
}

/** Run this function inside a dedicated worker, with authenticated local artifacts. */
export async function prove(
  request: ProofRequest,
  assets: ProvingAssets,
  onVerify?: () => void,
): Promise<ProofBundle> {
  checkKey(assets.vk);
  const { input, policy, publicSignals: expected } = proofInputs(request);
  const { proof, publicSignals } = await groth16.fullProve(
    input,
    assets.wasm,
    assets.zkey,
    undefined,
    {},
    { singleThread: true },
  );
  if (!validSignals(policy, publicSignals) || publicSignals.some((s, i) => s !== expected[i])) {
    throw new ProofError("INVALID_PROOF");
  }
  onVerify?.();
  const bundle = { policy, proof, publicSignals };
  if (!(await verifyProof(bundle, assets.vk))) throw new ProofError("INVALID_PROOF");
  return bundle;
}
