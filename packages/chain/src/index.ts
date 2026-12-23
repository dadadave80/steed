import { hashParts, rawDigest, type Source, sourceTag, TERMS, unsigned } from "@steed/schema";
import { Address, Asset, hash, Networks, StrKey } from "@stellar/stellar-sdk";
import { Buffer } from "buffer";

export * from "./wire";

export const NATIVE = Asset.native().contractId(Networks.TESTNET);
export type Parties = { sponsor: string; owner: string; operator: string; worker: string };
export type JobSpec = Parties & {
  nonce: string;
  source: Source;
  policyRoot: string;
  tickets: string[];
  workSeconds: number;
  filingSeconds: number;
};
function addr(address: string) {
  if (!StrKey.isValidEd25519PublicKey(address) && !StrKey.isValidContract(address))
    throw Error("Invalid Stellar address");
  return new Address(address).toScVal().toXDR();
}

export function jobId(core: string, sponsor: string, nonce: string, network: string = Networks.TESTNET) {
  return hashParts(
    "steed/job/1",
    hash(Buffer.from(network)),
    addr(core),
    addr(sponsor),
    rawDigest(nonce),
  );
}
export function termsHash(id: string, p: JobSpec) {
  if (
    p.tickets.length !== (p.source === "simulator" ? 0 : 4) ||
    new Set(p.tickets).size !== p.tickets.length
  )
    throw Error("Invalid ticket list");
  return hashParts(
    "steed/terms/1",
    rawDigest(id),
    addr(p.owner),
    addr(p.operator),
    addr(p.worker),
    unsigned(sourceTag[p.source], 4),
    unsigned(p.policyRoot),
    unsigned(p.workSeconds, 4),
    unsigned(p.filingSeconds, 4),
    ...p.tickets.map(rawDigest),
  );
}
export function paymentTicket(id: string, index: number, to: string, salt: string) {
  if (index < 0 || index >= TERMS.count) throw Error("Ticket index out of bounds");
  return hashParts(
    "steed/ticket/1",
    rawDigest(id),
    unsigned(index, 4),
    addr(to),
    unsigned(TERMS.beneficiary, 16),
    rawDigest(salt),
  );
}
export * from "./abi";
