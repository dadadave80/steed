import { NATIVE } from "@steed/chain";
import { type Deployment, deployment } from "@steed/schema";
import { StrKey } from "@stellar/stellar-sdk";

// Committed, test-only release. The XDR digest covers the exact value of the verifier's
// "vk" instance slot. No snarkjs implementation or file fetching is required here.
export const release = {
  manifest: "fb1f87965f33b72fd6026f5ccc6314f158861c0a6170fda7d681121d800e94a9",
  mission: {
    keyHash: "c53f899a3d2093cb54d47ba3c6a0da513bcccd098e587ab9b57fae4b8b098e0f",
    programHash: "fc63a97ba10e983c3503e84b3fcdb11fdc88185b50cff600531f78e989936b2e",
    provingKeyHash: "c3a8672b88114cf5e2b0b92c4cef1e3617ee7d0a2cb065ce03fb783ef18f3a7f",
    circuitHash: "de449f052ec8e2ef88a9b62be9d64acd3afa2a065a070de2e642fabec3033f54",
    xdrHash: "3f5ab25e7ffa0c4a8b103eaf43b0195127391ee7a3588f17cfe3684b67b82afb",
  },
  payments: {
    keyHash: "70f3823a8699b2e4e6a90766774f0cd3bfe3256bc8e9f8449d0e010823d1cc17",
    programHash: "1fdd77671765df9eb40d1fef96349fee37fd3a43ad8edcabb3923bdd3ec0a576",
    provingKeyHash: "e92a4d2724436d176e91e17a008ef44781ab8b3e0a3f7b715f30e1c328a801d1",
    circuitHash: "43ba356e96de165141c016963b8cda1c223f5f84f6abd3842c1b4e8dd0267c50",
    xdrHash: "51245ca86688cb3088047b2ee48e8e058fb17fc9bfb693da7e71e7681018c672",
  },
} as const;

export const PROOF_MANIFEST_SHA256 = release.manifest;

const messages = {
  WRONG_NETWORK: "This reader only accepts Stellar Testnet.",
  ARTIFACT_MISMATCH: "The deployment does not match the pinned release.",
  SETTLEMENT_MISMATCH: "The transaction or ledger state conflicts with the expected operation.",
  HISTORY_UNAVAILABLE: "The selected RPC does not have the required ledger history.",
  RPC_UNAVAILABLE: "Unable to read the Stellar RPC.",
  INVALID_INPUT: "Invalid ledger lookup.",
} as const;
export type LedgerErrorCode = keyof typeof messages;
export class LedgerError extends Error {
  constructor(readonly code: LedgerErrorCode) {
    super(messages[code]);
    this.name = "LedgerError";
  }
}
export function requireMatch(
  predicate: unknown,
  code: LedgerErrorCode = "SETTLEMENT_MISMATCH",
): asserts predicate {
  if (!predicate) throw new LedgerError(code);
}

export function checkRelease(pin: Deployment) {
  for (const policy of ["mission", "payments"] as const) {
    for (const field of ["keyHash", "programHash", "provingKeyHash", "circuitHash"] as const)
      requireMatch(pin[policy][field] === release[policy][field], "ARTIFACT_MISMATCH");
  }
}

export function testnetPin(value: Deployment): Deployment {
  const parsed = deployment.safeParse(value);
  requireMatch(parsed.success, "ARTIFACT_MISMATCH");
  const pin = parsed.data;
  requireMatch(
    pin.network === "testnet" &&
      pin.networkId === "cee0302d59844d32bdca915c8203dd44b33fbb7edc19051ea37abedf28ecd472",
    "WRONG_NETWORK",
  );
  const contracts = [pin.core, pin.mission.verifier, pin.payments.verifier, pin.asset];
  requireMatch(
    pin.asset === NATIVE &&
      new Set(contracts).size === contracts.length &&
      contracts.every((address) => StrKey.isValidContract(address)) &&
      [pin.sponsor, pin.payee, pin.worker].every(
        (address) => StrKey.isValidContract(address) || StrKey.isValidEd25519PublicKey(address),
      ) &&
      pin.sponsor !== pin.payee &&
      pin.worker !== pin.payee &&
      pin.payee !== pin.core &&
      pin.sponsor !== pin.core &&
      new Set([pin.sensor, pin.dock, pin.observer]).size === 3 &&
      pin.coreHash !== pin.verifierHash,
    "ARTIFACT_MISMATCH",
  );
  checkRelease(pin);
  return pin;
}
