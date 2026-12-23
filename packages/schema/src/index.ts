import { z } from "zod";
import { claimContext, statement } from "./context";

export const VERSION = 1 as const;
export const TESTNET = "Test SDF Network ; September 2015";
export const XLM = 10_000_000n;
export const TERMS = {
  delivery: 75n * XLM,
  bonus: 25n * XLM,
  beneficiary: 10n * XLM,
  commission: XLM,
  maxTool: 100_000n,
  count: 4,
  samples: 16,
  tolerance: 50,
  sampleTime: 30,
  workSeconds: 600,
  filingSeconds: 300,
  deviationIndex: 11,
} as const;

export const digest = z.string().regex(/^[a-f0-9]{64}$/, { abort: true });
export const amount = z
  .string()
  .regex(/^(0|[1-9][0-9]{0,38})$/, { abort: true })
  .refine((s) => BigInt(s) < 1n << 127n, { abort: true });
export const kind = z.enum(["mission", "payments"]);
export const source = z.enum(["simulator", "contract", "observer"]);
export const networks = z.enum(["local", "testnet"]);
export * from "./context";
export const account = z.string().regex(/^[GC][A-Z2-7]{55}$/);
export const publicId = z.string().regex(/^[a-zA-Z0-9_-]{12,100}$/);
// Restrict timestamps to seconds supported by the Date API in the browser and SDK.
const sec = z.number().int().nonnegative().max(8_640_000_000_000);
const word = z.string().regex(/^(0|[1-9][0-9]{0,77})$/, { abort: true });
export const field = word.refine(
  (s) => BigInt(s) < 21888242871839275222246405745257275088548364400416034343698204186575808495617n,
);
const proof = z.strictObject({
  pi_a: z.tuple([word, word, z.literal("1")]),
  pi_b: z.tuple([
    z.tuple([word, word]),
    z.tuple([word, word]),
    z.tuple([z.literal("1"), z.literal("0")]),
  ]),
  pi_c: z.tuple([word, word, z.literal("1")]),
  protocol: z.literal("groth16"),
  curve: z.literal("bn128"),
});
export const proofBundle = z.strictObject({
  policy: kind,
  proof,
  publicSignals: z.array(field).length(6),
});
export const evidenceRef = z.strictObject({
  source,
  root: field,
  count: z.number().int().min(1).max(8),
  observedAt: sec,
  attestation: digest,
});
export const mandate = z.strictObject({
  quantity: z.literal(4),
  transferStroops: z.literal("100000000"),
  feeStroops: z.literal("10000000"),
  maxToolStroops: amount,
  expiresAt: sec,
  ticketCommitments: z.array(digest).length(4),
});
export const agreement = z
  .strictObject({
    version: z.literal(VERSION),
    id: digest,
    kind,
    network: networks,
    epoch: z.string().regex(/^[a-zA-Z0-9:_.-]{1,96}$/),
    core: account,
    verifier: account,
    asset: account,
    source,
    termsHash: digest,
    policyRoot: field,
    payee: account,
    sponsor: account,
    openedAt: sec,
    workEnd: sec,
    claimEnd: sec,
  })
  .refine(
    (a) =>
      (a.kind === "mission") === (a.source === "simulator") &&
      a.openedAt < a.workEnd &&
      a.workEnd < a.claimEnd,
    "Invalid policy or work window",
  );

export const balances = z
  .strictObject({ funded: amount, paid: amount, held: amount, refunded: amount })
  .refine(
    (b) => BigInt(b.funded) === BigInt(b.paid) + BigInt(b.held) + BigInt(b.refunded),
    "Reserve does not balance",
  );
export const confirmation = z.strictObject({
  hash: digest,
  ledger: z.number().int().positive(),
  closedAt: sec,
  eventIndex: z.number().int().nonnegative(),
});
export const receipt = z
  .strictObject({
    version: z.literal(VERSION),
    publicId,
    previous: publicId.nullable(),
    agreement,
    revision: z.number().int().min(1).max(10),
    action: z.enum(["claim", "close"]),
    context: digest,
    evidence: evidenceRef.nullable(),
    proof: proofBundle.nullable(),
    keyHash: digest,
    fees: balances,
    delta: amount,
    principal: balances.nullable(),
    outcome: z.number().int().min(0).max(4).nullable(),
    confirmed: confirmation.nullable(),
    settledAt: sec,
  })
  .superRefine((r, ctx) => {
    const fail = (message: string) => ctx.addIssue({ code: "custom", message });
    if ((r.agreement.network === "testnet") !== !!r.confirmed) fail("Invalid network evidence");
    if (r.confirmed && r.confirmed.closedAt !== r.settledAt) fail("Wrong settlement time");
    if ((r.revision === 1) !== (r.previous === null)) fail("Invalid receipt linkage");
    if (r.agreement.kind === "mission" && r.principal) fail("No mission principal");
    if ((r.agreement.source === "contract") !== !!r.principal) fail("Unexpected principal source");
    if (r.principal?.funded !== undefined && BigInt(r.principal.funded) !== 40n * XLM)
      fail("Invalid principal budget");
    const cap = feeCap(r.agreement.kind);
    if (BigInt(r.fees.funded) !== cap) fail("Invalid fee reserve");
    if (r.action === "claim") {
      if (r.principal && r.principal.refunded !== "0") fail("Principal refunded before close");
      if (
        !r.proof ||
        !r.evidence ||
        r.outcome === null ||
        r.agreement.kind !== r.proof.policy ||
        r.agreement.source !== r.evidence.source
      )
        return fail("Missing or mismatched evidence");
      if (
        r.settledAt >= r.agreement.claimEnd ||
        r.evidence.observedAt >= r.agreement.workEnd ||
        r.evidence.observedAt < r.agreement.openedAt ||
        r.settledAt < r.evidence.observedAt
      )
        fail("Claim outside window");
      const attestation = statement(
        r.evidence.source === "simulator"
          ? "dock"
          : r.evidence.source === "contract"
            ? "book"
            : "observer",
        r.agreement,
        r.evidence,
      );
      if (
        attestation !== r.evidence.attestation ||
        claimContext(r.agreement, r.revision - 1, r.evidence) !== r.context
      )
        fail("Mismatched agreement or evidence binding");
      const [result, policyRoot, evidenceRoot, , hi, lo] = r.proof.publicSignals;
      if (
        result !== String(r.outcome) ||
        policyRoot !== r.agreement.policyRoot ||
        evidenceRoot !== r.evidence.root ||
        hi !== BigInt("0x" + r.context.slice(0, 32)).toString() ||
        lo !== BigInt("0x" + r.context.slice(32)).toString()
      )
        fail("Unbound signals");
      if (
        r.agreement.kind === "mission" &&
        (r.outcome > 1 || r.evidence.count !== 1 || r.revision !== 1)
      )
        fail("Invalid delivery result");
      if (r.agreement.kind === "payments" && (r.outcome < 1 || r.outcome > r.evidence.count))
        fail("Invalid count");
      if (r.principal && BigInt(r.principal.paid) !== BigInt(r.evidence.count) * TERMS.beneficiary)
        fail("Transfers do not match confirmed count");
      if (
        BigInt(r.fees.paid) !== entitlement(r.agreement.kind, r.outcome) ||
        BigInt(r.delta) <= 0n ||
        BigInt(r.delta) > BigInt(r.fees.paid) ||
        r.fees.refunded !== "0"
      )
        fail("Invalid release");
      if (r.revision === 1 && r.delta !== r.fees.paid) fail("Nonzero prior fees");
    } else if (
      r.proof ||
      r.evidence ||
      r.outcome !== null ||
      r.delta !== "0" ||
      r.fees.held !== "0" ||
      r.settledAt < r.agreement.claimEnd ||
      (r.principal && r.principal.held !== "0")
    ) {
      fail("Invalid refund");
    }
  });

export const runEvent = z.strictObject({
  version: z.literal(VERSION),
  eventId: publicId,
  aggregateId: z.string().min(1),
  sequence: z.number().int().positive(),
  operationId: z.string().min(1),
  occurredAt: sec,
  visibility: z.enum(["private", "public"]),
  network: networks,
  type: z.string().min(1),
  payload: z.unknown(),
});
export const errorCode = z.enum([
  "WRONG_NETWORK",
  "NOT_AUTHORIZED",
  "EXPIRED",
  "REVOKED",
  "LIMIT_EXCEEDED",
  "SOURCE_MISMATCH",
  "EVIDENCE_INCOMPLETE",
  "UNTRUSTED_EVIDENCE",
  "INVALID_PROOF",
  "STALE_REVISION",
  "ALREADY_APPLIED",
  "PENDING_CHAIN",
  "ARTIFACT_MISMATCH",
  "HISTORY_UNAVAILABLE",
  "NOT_READY",
  "INVALID_INPUT",
  "PAYMENT_UNAVAILABLE",
]);
export type Agreement = z.infer<typeof agreement>;
export type EvidenceRef = z.infer<typeof evidenceRef>;
export type Receipt = z.infer<typeof receipt>;
export type ProofBundle = z.infer<typeof proofBundle>;
export type Balances = z.infer<typeof balances>;
export type Mandate = z.infer<typeof mandate>;
export type RunEvent = z.infer<typeof runEvent>;
export type Kind = z.infer<typeof kind>;
export type Source = z.infer<typeof source>;
export type Network = z.infer<typeof networks>;

export function feeCap(job: Kind): bigint {
  return job === "mission" ? TERMS.delivery + TERMS.bonus : TERMS.commission * BigInt(TERMS.count);
}
export function entitlement(job: Kind, result: number): bigint {
  if (!Number.isInteger(result) || result < 0 || result > (job === "mission" ? 1 : TERMS.count))
    throw new RangeError("Invalid outcome");
  return job === "mission"
    ? TERMS.delivery + BigInt(result) * TERMS.bonus
    : BigInt(result) * TERMS.commission;
}
export function allocation(funded: bigint, paid = 0n, closed = false): Balances {
  if (paid < 0n || paid > funded) throw new RangeError("Reserve exceeded");
  const left = (funded - paid).toString();
  return {
    funded: funded.toString(),
    paid: paid.toString(),
    held: closed ? "0" : left,
    refunded: closed ? left : "0",
  };
}
export function xlm(value: string | bigint) {
  const n = BigInt(value);
  if (n < 0n) throw new RangeError("Negative amount");
  const fraction = (n % XLM).toString().padStart(7, "0").replace(/0+$/, "");
  return (n / XLM).toString() + (fraction ? "." + fraction : "");
}
export function shorten(value: string, edge = 6) {
  return value.length > 2 * edge + 1 ? value.slice(0, edge) + "…" + value.slice(-edge) : value;
}

const verifierRelease = z.strictObject({
  verifier: account,
  keyHash: digest,
  programHash: digest,
  provingKeyHash: digest,
  circuitHash: digest,
});
export const deployment = z.strictObject({
  version: z.literal(1),
  network: networks,
  epoch: z.string().regex(/^[a-zA-Z0-9:_.-]{1,96}$/),
  networkId: digest,
  core: account,
  coreHash: digest,
  verifierHash: digest,
  asset: account,
  scale: z.literal(7),
  sponsor: account,
  payee: account,
  worker: account,
  sensor: digest,
  dock: digest,
  observer: digest,
  setup: z.literal("test-only"),
  mission: verifierRelease,
  payments: verifierRelease,
});
export type Deployment = z.infer<typeof deployment>;
export type Confirmation = z.infer<typeof confirmation>;
