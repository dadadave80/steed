import { type ProofBundle, rawDigest, sourceTag } from "@steed/schema";
import { contract, scValToNative, xdr } from "@stellar/stellar-sdk";
import { Buffer } from "buffer";
import type { JobSpec } from "./index";
import { settlementSpec, verifierSpec } from "./spec.generated";
import { encodeKey, encodeProof, encodeSignals, FIELD, word } from "./wire";

export const coreABI = new contract.Spec(settlementSpec);
export const verifierABI = new contract.Spec(verifierSpec);
export type VerifyingKey = Parameters<typeof encodeKey>[0];
export type Setup = {
  asset: string;
  flight: string;
  payments: string;
  sensor: string;
  dock: string;
  observer: string;
};
const bin = (s: string) => Buffer.from(rawDigest(s));
function sig(s: string) {
  if (!/^[0-9a-f]{128}$/.test(s)) throw Error("Invalid Ed25519 signature");
  return Buffer.from(s, "hex");
}
export function setupArg(c: Setup) {
  return coreABI.funcArgsToScVals("__constructor", {
    settings: { ...c, sensor: bin(c.sensor), dock: bin(c.dock), observer: bin(c.observer) },
  })[0]!;
}
export function keyArg(key: VerifyingKey) {
  return verifierABI.funcArgsToScVals("__constructor", { key: encodeKey(key) })[0]!;
}
export function planValue(p: JobSpec) {
  return {
    nonce: bin(p.nonce),
    sponsor: p.sponsor,
    owner: p.owner,
    operator: p.operator,
    worker: p.worker,
    source: sourceTag[p.source],
    policy: word(p.policyRoot, FIELD),
    tickets: p.tickets.map(bin),
    work_secs: p.workSeconds,
    file_secs: p.filingSeconds,
  };
}
export type Action =
  | { method: "fund"; plan: JobSpec }
  | { method: "approve"; owner: string; mandate: string; expires: number }
  | { method: "seal"; id: string; root: string; at: number; sensor: string; dock: string }
  | { method: "observe"; id: string; root: string; at: number; count: number; signature: string }
  | { method: "pay_once"; id: string; index: number; to: string; salt: string }
  | { method: "claim"; id: string; prior: number; bundle: ProofBundle }
  | { method: "close" | "get" | "revoke"; id: string }
  | { method: "receipt"; id: string; revision: number }
  | { method: "config" };

export type Invocation = { method: Action["method"]; args: string[] };
/** Use the same generated ABI to serialize calls for RPC and the isolated local Soroban host. */
export function toInvocation(a: Action): Invocation {
  const encode = (args: object): Invocation => ({
    method: a.method,
    args: coreABI.funcArgsToScVals(a.method, args).map((v) => v.toXDR("hex")),
  });
  switch (a.method) {
    case "fund":
      return encode({ plan: planValue(a.plan) });
    case "config":
      return encode({});
    case "approve":
      return encode({ owner: a.owner, mandate: bin(a.mandate), expires: BigInt(a.expires) });
    case "seal":
      return encode({
        id: bin(a.id),
        root: word(a.root, FIELD),
        at: BigInt(a.at),
        sensor: sig(a.sensor),
        dock: sig(a.dock),
      });
    case "observe":
      return encode({
        id: bin(a.id),
        root: word(a.root, FIELD),
        count: a.count,
        at: BigInt(a.at),
        signature: sig(a.signature),
      });
    case "claim":
      return encode({
        id: bin(a.id),
        prior: a.prior,
        proof: encodeProof(a.bundle.proof),
        signals: encodeSignals(a.bundle.publicSignals),
      });
    case "receipt":
      return encode({ id: bin(a.id), revision: a.revision });
    case "pay_once":
      return encode({ id: bin(a.id), index: a.index, to: a.to, salt: bin(a.salt) });
    case "close":
    case "get":
    case "revoke":
      return encode({ id: bin(a.id) });
  }
}
export const scValue = (hex: string) => xdr.ScVal.fromXDR(hex, "hex");
export const nativeValue = (hex: string) => scValToNative(scValue(hex));
export const asHex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");
export const asField = (bytes: Uint8Array) => BigInt("0x" + asHex(bytes)).toString();

export type ChainJob = {
  plan: {
    owner: string;
    sponsor: string;
    operator: string;
    worker: string;
    source: number;
    policy: Uint8Array;
    tickets: Uint8Array[];
    nonce: Uint8Array;
    work_secs: number;
    file_secs: number;
  };
  terms: Uint8Array;
  opened: bigint;
  work_end: bigint;
  claim_end: bigint;
  revision: number;
  paid: bigint;
  returned: bigint;
  mask: number;
  count: number;
  root: Uint8Array;
  attestation: Uint8Array;
  observed: bigint;
  revoked: boolean;
  revoked_at: bigint;
  closed: boolean;
};
export type ChainRow = {
  at: bigint;
  revision: number;
  context: Uint8Array;
  root: Uint8Array;
  count: number;
  outcome: number;
  paid: bigint;
  delta: bigint;
  refunded: bigint;
  principal: bigint;
  principal_back: bigint;
  closed: boolean;
};
