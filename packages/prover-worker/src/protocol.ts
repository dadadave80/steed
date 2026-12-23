import type { ProofBundle, ProofErrorCode, ProofRequest } from "@steed/prover/signals";

export type Operation =
  | { type: "prove"; request: ProofRequest; wasm: Uint8Array; zkey: Uint8Array; vk: unknown }
  | { type: "verify"; bundle: ProofBundle; vk: unknown };

export type Response =
  | { type: "verifying" }
  | { type: "proof"; bundle: ProofBundle }
  | { type: "verified"; valid: boolean }
  | { type: "failed"; code: ProofErrorCode };
