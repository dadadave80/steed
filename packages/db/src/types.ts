export const commands = [
  "start",
  "deviation",
  "finish",
  "repair",
  "check-scope",
  "revoke",
  "close",
  "claims",
] as const;

export type Command = (typeof commands)[number];
export type JobStatus = "queued" | "running" | "pending" | "succeeded" | "failed";
export type RunKind = "mission" | "payments";
/** A point-in-time hint for new sponsorship only. No quota amounts or workspace identifiers. */
export type Admission = Readonly<Record<RunKind, boolean>>;

export interface OwnerAuthorization {
  func: string;
  auth: [string];
}

export interface FundingApproval extends OwnerAuthorization {
  nonce: string;
  expires: number;
  owner: string;
}

/** Sponsor-selected admission policy, independent of the client mandate and idempotency key. */
export type FundingRoute = Readonly<{ address: string; wasmHash: string; policyHash: string }>;

export interface StartInput {
  kind: RunKind;
  deviation?: boolean;
  rail?: "x402" | "mpp";
  approval?: FundingApproval;
}

export interface ClaimInput {
  proof: {
    pi_a: string[];
    pi_b: string[][];
    pi_c: string[];
    protocol: "groth16";
    curve: "bn128";
  };
  publicSignals: string[];
  revision: number;
}

export type ExecutionInput =
  | { kind: "start"; input: StartInput }
  | { kind: "claims"; input: ClaimInput }
  | { kind: "revoke"; input: OwnerAuthorization | Record<string, never> }
  | { kind: Exclude<Command, "start" | "claims" | "revoke">; input: Record<string, never> };

export interface Actor {
  workspaceId: string;
  /** Digest only. This identifier cannot be used as a session cookie. */
  sessionId: string;
  principalId: string | null;
  expiresAt: number;
}

export interface PublicSession extends Omit<Actor, "sessionId"> {
  csrfToken: string;
}

export interface Session {
  actor: Actor;
  token: string;
  view: PublicSession;
}

export interface Operation {
  operationId: string;
  runId: string;
  status: JobStatus;
  revision: number;
  error?: ServiceFailure;
}

/** A read-only snapshot of the active Testnet payment operation. */
export interface PaymentProgress {
  action: "finish" | "repair";
  status: "queued" | "running" | "pending";
  /** Distinct, zero-based ticket indexes with a confirmed payment. */
  transfers: number[];
  report: "awaiting" | "confirming" | "confirmed";
}

export interface Run<State = unknown> {
  runId: string;
  kind: RunKind;
  revision: number;
  state: State | null;
  /** Private detail reads only. The committed state supersedes this snapshot. */
  progress?: PaymentProgress;
  /** In-flight Testnet work on a private detail read. It implies no confirmed outcome. */
  settling?: "handoff" | "refund" | "claim";
  createdAt: number;
  updatedAt: number;
  terminal: boolean;
  /** Exclusive server cutoff in Unix seconds for the private case after completion. */
  privateUntil?: number;
}

export interface PrivateEvent {
  type: string;
  payload?: unknown;
}

export interface RunEvent extends PrivateEvent {
  version: 1;
  sequence: number;
  eventId: string;
  aggregateId: string;
  operationId: string;
  occurredAt: number;
  visibility: "private";
  payload: unknown;
  network: "local" | "testnet";
}

/** A trusted read of the exact signed report credential and the latest closed Testnet ledger.
 * validUntil and observedAt are Unix seconds. Both ledger fields are sequence numbers. */
export interface ReportExpiry {
  reference: string;
  validUntil: number;
  signatureExpirationLedger: number;
  observedLedger: number;
  observedAt: number;
}

export interface QuarantinedReport extends ReportExpiry {
  operationId: string;
  quarantinedAt: number;
}

export interface ExecutionResult<State = unknown, Bundle = unknown> {
  /** Session-private. Never reused as a receipt or public response. */
  state: State;
  /** An explicit public projection from a trusted handler, never request JSON. */
  receipt?: { publicId: string; bundle: Bundle };
  events?: PrivateEvent[];
  /** Unix seconds. Omit to preserve an existing deadline or use null to cancel. */
  closeAt?: number | null;
  /** Scheduled simulator handoff or agent execution, independent of browser playback. */
  finishAt?: number | null;
  terminal?: boolean;
  /** Internal recovery only. Retire never-transmitted preparations in the same commit as their run. */
  abandonUnsent?: readonly string[];
  /** Preserve an uncertain machine charge after both authorization windows and filing expire. */
  quarantineReport?: ReportExpiry;
}

export interface Effect {
  name: string;
  /** Stable canonical identity of the intended effect. */
  fingerprint: string;
  /** All charges and transfers using this signer share one active lane. */
  source: string;
}

export interface Attempt {
  reference: string;
  material: string;
  validUntil: number;
}

export interface EffectState {
  operationId: string;
  phase: "reserved" | "prepared" | "broadcast" | "confirmed" | "rejected";
  attempt?: Attempt;
  result?: unknown;
}

/** Recovery reads never include the signed material or a grant to submit it. */
export type EffectProgress = { name: string; phase: EffectState["phase"]; result?: unknown };

export interface EffectJournal {
  /** Current operation only, gated by a live worker lease. */
  progress?(): Promise<readonly EffectProgress[]>;
  reserve(effect: Effect): Promise<EffectState>;
  prepare(effect: Effect, attempt: Attempt): Promise<EffectState>;
  /** Exactly one worker may send the prepared attempt. Reclaimed leases must reconcile. */
  beginBroadcast(effect: Effect): Promise<boolean>;
  settle(effect: Effect, phase: "confirmed" | "rejected", result: unknown): Promise<void>;
}

export type ExecutionContext<State = unknown> = ExecutionInput & {
  runId: string;
  /** Trusted Testnet start metadata. Null means direct funding, including legacy queued starts. */
  fundingRoute?: FundingRoute | null;
  workspaceId: string;
  principalId: string | null;
  operationId: string;
  revision: number;
  now: number;
  current: State | null;
  /** If true, check the journal for an existing external effect before retrying. */
  resuming: boolean;
  effects: EffectJournal;
};

export type Execute<State = unknown, Bundle = unknown> = (
  context: ExecutionContext<State>,
) => Promise<ExecutionResult<State, Bundle>> | ExecutionResult<State, Bundle>;

export interface Lease {
  operationId: string;
  runId: string;
  workspaceId: string;
  token: string;
  revision: number;
  attempt: number;
  expiresAt: number;
}

export interface Limits {
  /** New guest workspaces in one minute, total per deployment. */
  sessionsPerMinute: number;
  activePerWorkspace: number;
  activeGlobal: number;
  startsPerHour: number;
  globalStartsPerHour: number;
  commandsPerMinute: number;
}

export const errors = {
  BAD_REQUEST: [400, "Check the request and try again."],
  WRONG_NETWORK: [400, "This action requires the configured Stellar Testnet."],
  NO_SESSION: [401, "Open a new session or sign in again."],
  NOT_AUTHORIZED: [403, "This session cannot perform that action."],
  NOT_FOUND: [404, "This record is unavailable."],
  EXPIRED: [409, "The action window has closed."],
  REVOKED: [403, "This authority has been revoked."],
  LIMIT_EXCEEDED: [429, "The service has reached a limit. Try again later."],
  SPONSOR_PAUSED: [503, "Sponsorship is paused. Existing work remains available."],
  SOURCE_MISMATCH: [409, "Use the evidence source agreed at funding."],
  EVIDENCE_INCOMPLETE: [409, "Complete the missing evidence before claiming."],
  UNTRUSTED_EVIDENCE: [422, "The evidence issuer or record could not be verified."],
  INVALID_PROOF: [422, "Recreate the proof for the latest run."],
  STALE_REVISION: [409, "Reload this run to use its current revision."],
  ALREADY_APPLIED: [409, "This action has already been applied."],
  IDEMPOTENCY_CONFLICT: [409, "This request key already identifies a different action."],
  OPERATION_PENDING: [409, "Another action on this run is still being checked."],
  PENDING_CHAIN: [503, "Checking the submitted transaction before any retry."],
  ARTIFACT_MISMATCH: [422, "Refresh the proving files and try again."],
  HISTORY_UNAVAILABLE: [503, "The ledger history is unavailable. Try again later."],
  SERVICE_UNAVAILABLE: [503, "The service is unavailable. Try again later."],
  PROCESSING_FAILED: [500, "This operation could not be completed."],
} as const;

export type ErrorCode = keyof typeof errors;

export interface ServiceFailure {
  code: ErrorCode;
  message: string;
  retryable: boolean;
}

export class ServiceError extends Error {
  readonly status: (typeof errors)[ErrorCode][0];

  constructor(readonly code: ErrorCode) {
    super(errors[code][1]);
    this.name = "ServiceError";
    this.status = errors[code][0];
  }

  asFailure(): ServiceFailure {
    const retryable = [
      "LIMIT_EXCEEDED",
      "SPONSOR_PAUSED",
      "SERVICE_UNAVAILABLE",
      "HISTORY_UNAVAILABLE",
    ].includes(this.code);
    return { code: this.code, message: this.message, retryable };
  }
}

export const isPublicId = (value: string) => /^[a-zA-Z0-9_-]{6,127}$/.test(value);
export const isRequestKey = (value: string) => /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{7,127}$/.test(value);
