import { groth16, wtns } from "snarkjs";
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

export interface CoreTiming {
  witnessMs: number;
  proveMs: number;
  verifyMs: number;
}

/** Use the two snarkjs stages behind fullProve to measure actual work independently.
 * No witness material is written to disk, posted to a caller or included in timing data. */
export async function proveWithTiming(
  request: ProofRequest,
  assets: ProvingAssets,
  onVerify?: () => void,
): Promise<{ bundle: ProofBundle; timing: CoreTiming }> {
  checkKey(assets.vk);
  const started = performance.now();
  const { input, policy, publicSignals: expected } = proofInputs(request);
  const witness: { type: "mem"; data?: Uint8Array } = { type: "mem" };
  let result: Awaited<ReturnType<typeof groth16.prove>>;
  let witnessEnd: number;
  let proofEnd: number;
  try {
    await wtns.calculate(input, assets.wasm, witness);
    if (!witness.data?.length) throw new ProofError("INVALID_PROOF");
    witnessEnd = performance.now();
    result = await groth16.prove(assets.zkey, witness.data, undefined, { singleThread: true });
    proofEnd = performance.now();
  } finally {
    witness.data?.fill(0);
  }
  const { proof, publicSignals } = result;
  if (!validSignals(policy, publicSignals) || publicSignals.some((s, i) => s !== expected[i])) {
    throw new ProofError("INVALID_PROOF");
  }
  onVerify?.();
  const bundle = { policy, proof, publicSignals };
  const verifyStart = performance.now();
  if (!(await verifyProof(bundle, assets.vk))) throw new ProofError("INVALID_PROOF");
  const timing = {
    witnessMs: witnessEnd - started,
    proveMs: proofEnd - witnessEnd,
    verifyMs: performance.now() - verifyStart,
  };
  return { bundle, timing };
}

/** Run this function inside a dedicated worker, with authenticated local artifacts. */
export async function prove(
  request: ProofRequest,
  assets: ProvingAssets,
  onVerify?: () => void,
): Promise<ProofBundle> {
  return (await proveWithTiming(request, assets, onVerify)).bundle;
}
