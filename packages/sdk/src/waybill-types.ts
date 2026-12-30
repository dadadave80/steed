// SPDX-License-Identifier: Apache-2.0
// The frozen Waybill contract as the SDK and every screen see it. Contract names stay as they are in code.
export const WAYBILL_PIN = {
  passphrase: "Test SDF Network ; September 2015",
  contract: "CCHE6UQZ24HFSLAEAYQRMA443DEI3HPB6757HGCXQLD4T7CWFLKDAFGJ",
  wasmSha256: "84c7652eea14959a8df48db8c56ac5cb8c63dc6340a422f9b7ae277afe491fde",
  verifier: "CA425XQXYOU7X7XUUQZCVIIRWSOIFESPFPZDKMLS2OM7GTLBAWOALBT3",
  policy: "29867e7714265ac1ab152884e91e161ae227c88cf0157b6b34650378afeb79cb",
  asset: "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC",
} as const;

/** Everything the sponsor signs. Addresses start with G, or with C for a passkey company. nonce and logger are 64 hex digits, money is stroops. */
export type WaybillTerms = {
  nonce: string;
  sponsor: string;
  carrier: string;
  giver: string;
  receiver: string;
  logger: string;
  pickup_fee: bigint;
  delivery_fee: bigint;
  bonus: bigint;
  pickup_by: bigint;
  deliver_by: bigint;
  prove_secs: number;
};
export type WaybillState = "Open" | "Moving" | "Delivered" | "Cold" | "Warm" | "Refunded";
export type Waybill = {
  id: string;
  terms: WaybillTerms;
  state: WaybillState;
  // Ledger time of each step, in Unix seconds. Times are 0 until they happen.
  picked_at: number;
  delivered_at: number;
  closed_at: number;
  root: string | null;
};
export const WAYBILL_ERRORS = {
  301: "Terms",
  302: "Exists",
  303: "Unknown",
  304: "State",
  305: "Late",
  306: "Early",
  307: "Proof",
} as const;

export type Answer<T> =
  | { kind: "ok"; value: T }
  | { kind: "refused"; code: keyof typeof WAYBILL_ERRORS }
  // Certain: nothing landed, and the contract gave no code.
  // funds: the company's own money. fee: the account that pays the network fees for it, see Signer.feePayer.
  | { kind: "failed"; why: "wallet" | "signature" | "funds" | "fee" | "other" }
  // Not certain. hash: it was sent, and may have landed.
  | { kind: "silent"; why: "busy" | "down" | "timeout"; hash?: string };

export type Signer = {
  address: string;
  /** A Stellar signed message (SEP-53). Answers the 64-byte signature in base64. */
  message(text: string): Promise<string>;
  /**
   * Signs one Soroban authorization for this address. Takes the entry's HashIdPreimage (envelopeTypeSorobanAuthorization)
   * as base64 XDR. Answers the 64-byte ed25519 signature over the SHA-256 of those bytes, in base64.
   */
  authorize(preimage: string): Promise<string>;
  /** Signs as the payer. Takes a transaction envelope as base64 XDR and answers the signed envelope as base64 XDR. */
  transaction(xdr: string): Promise<string>;
  /**
   * Only for a company that cannot pay network fees itself. Answers the G address that pays, ready to pay.
   * transaction() then signs as that address. It is never a company in the call.
   */
  feePayer?(): Promise<string>;
  /**
   * Only for a company whose signature is not a plain ed25519 one. Takes the whole authorization entry and gives it
   * back signed, both as base64 XDR, good until that ledger.
   */
  entry?(entry: string, until: number): Promise<string>;
};
/**
 * The logger's record and one answer about it. Every field but cold is lower-case hex with no prefix.
 * root: the record's root, 32 bytes, 64 digits. signature: the logger's ed25519 signature, 64 bytes, 128 digits.
 * binding: 32 bytes, 64 digits. proof: the contract's Proof struct as a (64 bytes), b (128 bytes) and c (64 bytes)
 * joined in that order, 256 bytes, 512 digits.
 */
export type Filing = { root: string; signature: string; cold: boolean; binding: string; proof: string };
export type Act =
  | { kind: "open"; terms: WaybillTerms }
  | { kind: "pickup" | "deliver" | "refund"; id: string }
  | ({ kind: "prove"; id: string } & Filing);
export type Landed = { hash: string; ledger: number; at: number };

export interface Chain {
  time(): Promise<Answer<{ ledger: number; at: number }>>;
  read(ids: readonly string[]): Promise<Answer<(Waybill | null)[]>>;
  /** Prove and refund. Sends nothing. */
  ask(act: Act): Promise<Answer<{ limits: string }>>;
  send(act: Act, by: { payer: Signer; signers: Signer[]; limits?: string }): Promise<Answer<Landed>>;
  /**
   * One company's own permission for a pickup, for the other company to finish it with. Sends nothing. entry is
   * base64 XDR and until is the last ledger it is good for. Only for a pickup.
   */
  half(act: Act, signer: Signer): Promise<Answer<{ entry: string; until: number }>>;
  recordRefusal(act: Act, by: { payer: Signer; limits: string }): Promise<Answer<Landed>>;
  opened(sponsor: string): Promise<Answer<{ ids: string[]; complete: boolean }>>;
  createAccounts(payer: Signer, addresses: readonly string[], each: bigint): Promise<Answer<Landed>>;
}
