// SPDX-License-Identifier: GPL-3.0-only
// Optional local adapter. The independent Apache SDK has no snarkjs dependency.
import { checkAsset, checkRelease, type ProofRelease, sha256 } from "@steed/prover/artifacts";
import { checkKey, prove, verifyProof } from "@steed/prover/engine";
import { type ProofRequest, validBundle } from "@steed/prover/signals";
import { type Deployment, type Kind, proofBundle } from "@steed/schema";
import {
  type PolicyAdapter,
  type PolicyRegistration,
  type ProofAdapter,
  type ProofCheck,
  parseReceipt,
  trusted,
} from "@steed/sdk";
import { checkProofRelease, PROOF_MANIFEST_SHA256 } from "@steed/sdk/rpc";

const base = `${import.meta.dir}/../../circuits/release/`;
const file = (name: string) => Bun.file(base + name).bytes();
export async function proofAdapter(pin: Deployment) {
  checkProofRelease(pin);
  const manifestBytes = await file("manifest.json");
  if ((await sha256(manifestBytes)) !== PROOF_MANIFEST_SHA256) throw Error("ARTIFACT_MISMATCH");
  const manifest = JSON.parse(new TextDecoder().decode(manifestBytes)) as ProofRelease;
  checkRelease(manifest);
  const artifact = async (kind: Kind, fileKind: "vk" | "wasm" | "zkey") => {
    const asset = manifest.policies[kind][fileKind];
    const bytes = await file(asset.file);
    await checkAsset(asset, bytes);
    return bytes;
  };
  const key = async (kind: Kind) => {
    const vk: unknown = JSON.parse(new TextDecoder().decode(await artifact(kind, "vk")));
    checkKey(vk);
    return vk;
  };
  const keys = { mission: await key("mission"), payments: await key("payments") };
  const check: ProofCheck = async (kind, bundle, expectedKeyHash) => {
    if (
      bundle.policy !== kind ||
      !validBundle(bundle) ||
      manifest.policies[kind].vk.sha256 !== expectedKeyHash
    )
      return false;
    return verifyProof(bundle, keys[kind]);
  };
  const adapter: ProofAdapter<ProofRequest["witness"]> = {
    // Used only for local proofs and testing. Checking a receipt needs neither witnesses nor proving keys.
    async prove(witness, context, signal) {
      signal?.throwIfAborted();
      const [wasm, zkey] = await Promise.all([
        artifact(witness.policy, "wasm"),
        artifact(witness.policy, "zkey"),
      ]);
      signal?.throwIfAborted();
      const result = await prove({ witness, context }, { wasm, zkey, vk: keys[witness.policy] });
      signal?.throwIfAborted();
      return proofBundle.parse(result);
    },
    async verify(input) {
      const r = parseReceipt(input);
      return !!r.proof && trusted(r, pin) && check(r.agreement.kind, r.proof, r.keyHash);
    },
  };
  function policy(registration: PolicyRegistration): PolicyAdapter<ProofRequest["witness"]> {
    const kind = registration.policy;
    if (
      (kind !== "mission" && kind !== "payments") ||
      registration.verifier !== pin[kind].verifier ||
      registration.keyHash !== pin[kind].keyHash ||
      (kind === "mission") !== (registration.source === "simulator")
    )
      throw Error("ARTIFACT_MISMATCH");
    return {
      registration: Object.freeze({ ...registration }),
      prove: adapter.prove,
      verify: async (proof, context) => {
        const [, root, , , hi, lo] = proof.publicSignals;
        return (
          root === registration.policyRoot &&
          hi === BigInt(`0x${context.slice(0, 32)}`).toString() &&
          lo === BigInt(`0x${context.slice(32)}`).toString() &&
          check(kind, proof, pin[kind].keyHash)
        );
      },
    };
  }
  return { ...adapter, check, policy };
}
