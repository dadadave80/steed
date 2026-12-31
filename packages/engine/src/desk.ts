import type { Admission, FundingRoute } from "@steed/db";
import type { ProofRequest } from "@steed/prover";
import type { Agreement, Balances, Confirmation, EvidenceRef, Mandate, Receipt } from "@steed/schema";

export const FLIGHT_SECONDS = 18;
export const EXCEPTION_SECONDS = 12;
/** Seconds to work, then seconds to file a proof. Any unearned fee returns when both end. */
export const FLIGHT_WINDOWS = { work: 90, filing: 150 } as const;
export type Rail = "x402" | "mpp";
export type Step = {
  action: "dispatch" | "report" | "inspect" | "propose-repair" | "prepare-proof";
  ticket?: number;
  mode: "Live AI planner" | "Deterministic fallback";
  detail: string;
};
export type Report = {
  rail: Rail;
  status: "rehearsal" | "confirmed";
  provider: string;
  asset: "XLM";
  priceStroops: string;
  chargedStroops: string;
  hash: string | null;
  ledger: number | null;
};
export type Assessment = {
  billed: number[];
  duplicateRows: number[];
  missing: number[];
  qualified: number;
  earnedStroops: string;
  heldStroops: string;
};
export type Transfer = {
  index: number;
  ticket: string;
  recipient: string;
  confirmed: Confirmation | null;
};
export type PaymentView = {
  mandate: Mandate;
  rail: Rail;
  transfers: Transfer[];
  assessment: Assessment | null;
  steps: Step[];
  report: Report | null;
  /** Charge outcome unknown after filing. No receipt or debit can be inferred. */
  reportStatus?: "unresolved";
  denied: string | null;
};
export type MissionView = {
  deviation: boolean;
  endsAt: number;
  lockAt: number;
  sensorSignature?: string;
  dockSignature?: string;
  sensorKey: string;
  dockKey: string;
};
export type Activity = {
  method: string;
  confirmed: Confirmation | null;
  approval?: Omit<Confirmation, "eventIndex">;
  cpu?: number;
  memory?: number;
};
export type ReceiptSummary = Pick<
  Receipt,
  | "publicId"
  | "revision"
  | "settledAt"
  | "action"
  | "delta"
  | "fees"
  | "principal"
  | "outcome"
  | "confirmed"
>;
export type Stage = "executing" | "provable" | "held" | "paid" | "returned" | "revoked";

/** Scoped to the user's private workspace. Only strict Receipt objects can enter public storage. */
export type DeskState = {
  agreement: Agreement;
  reference: string;
  owner: string;
  stage: Stage;
  revision: number;
  revoked: boolean;
  fees: Balances;
  principal: Balances | null;
  history: Activity[];
  receipts: ReceiptSummary[];
  evidence: EvidenceRef | null;
  request: ProofRequest | null;
  mission: MissionView | null;
  payment: PaymentView | null;
};
export type Draft = {
  intent: { core: string; owner: string; mandateHash: string; expires: number };
  nonce: string;
  feeCap: string;
  principal: string;
};
export type NetworkStatus = {
  network: "local" | "testnet";
  /** Configured Testnet admission only. Null denotes direct sponsorship. */
  fundingRoute?: FundingRoute | null;
  epoch: string;
  paused: boolean;
  /** New sponsorship is paused, but the service can still resume an existing Testnet run. */
  admissionPausedOnly?: true;
  /** New starts only. A valid session includes its own workspace limits. Recheck on enqueue. */
  admission?: Admission;
  core: string;
  rails: Rail[];
  passkeys: boolean;
  wallet: boolean;
  now: number;
};
