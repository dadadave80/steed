import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { root } from "@steed/engine";
import {
  passes,
  policyRoot,
  proofRequest,
  type Raw,
  type Slot,
  sealRecord,
  toFiling,
} from "@steed/mission/waybill";
import type { ProofBundle, ProofRequest } from "@steed/prover";
import { checkAsset, checkRelease, type ProofRelease } from "@steed/prover/artifacts";
import { type ProvingAssets, prove, verifyProof } from "@steed/prover/engine";
import { testnetServer } from "@steed/provision";
import {
  grid,
  keySigner,
  recordContext,
  recordMessage,
  waybillChain,
  waybillId,
} from "@steed/sdk/waybill";
import {
  type Answer,
  type Chain,
  type Filing,
  type Landed,
  WAYBILL_PIN as PIN,
  type Signer,
  type Waybill,
  type WaybillState,
  type WaybillTerms,
} from "@steed/sdk/waybill-types";
import {
  Address,
  Keypair,
  type rpc,
  scValToNative,
  Transaction,
  TransactionBuilder,
} from "@stellar/stellar-sdk";
import { requestFunding } from "../packages/provision/src/cli";
import { readPrivateFile, withDirectory, writePrivateFile } from "../packages/provision/src/files";
import { accountKey, requireNetwork, rpcInteger } from "../packages/provision/src/health";
import { RPC_URL } from "../packages/provision/src/release";

const usage = `Finishes four sample waybills on the pinned contract, on Stellar Testnet.

  bun --no-env-file scripts/waybill-finish.ts --check
  bun --no-env-file scripts/waybill-finish.ts --confirm-testnet-writes --dir <private folder> --evidence <folder>
  bun --no-env-file scripts/waybill-finish.ts --verify <evidence folder>

--check reads the contract and makes every proof on this machine. It sends nothing.
The run makes throwaway keys in the private folder. Both folders must be outside Git.
If it stops half way, run the same command with the same folders. It looks up what it sent first.
--verify rebuilds each fingerprint from the saved files, and compares them with the ledger. It sends nothing.`;

export const KINDS = ["sealed-and-cold", "opened", "out-of-range", "unproven"] as const;
export type Kind = (typeof KINDS)[number];
export const LIES = ["changed answer", "swapped readings"] as const;
type Lie = (typeof LIES)[number];

const XLM = 10_000_000n;
const FEES = { pickup_fee: 10n * XLM, delivery_fee: 50n * XLM, bonus: 20n * XLM };
const EACH = 5n * XLM;
const LABEL =
  "Sample on Stellar Testnet. The boxes, readings and companies are made up, and one script held every key.";
/** Seconds between the pickup and the delivery. */
const TRIP = 30;
/** How long the SDK lets a signed transaction land, in seconds on the ledger's clock. */
const VALID = 300;
const POLLS = 500;
const TRIES = 20;

// The box is fine for the first half of the trip. What goes wrong goes wrong in the second half.
type Box = { opened: boolean; warm: boolean };
const GOOD: Box = { opened: false, warm: false };
export const PLAN: Record<Kind, { box: Box; ends: WaybillState; proveSecs: number }> = {
  "sealed-and-cold": { box: GOOD, ends: "Cold", proveSecs: 3600 },
  opened: { box: { opened: true, warm: false }, ends: "Warm", proveSecs: 3600 },
  "out-of-range": { box: { opened: false, warm: true }, ends: "Warm", proveSecs: 3600 },
  // A good box whose proof is never sent.
  unproven: { box: GOOD, ends: "Refunded", proveSecs: 600 },
};
/** The box a liar makes up: a good one for a bad box, and an opened one for a good box. */
const invented = (box: Box): Box => (box.opened || box.warm ? GOOD : { opened: true, warm: false });

function must(value: unknown, message: string): asserts value {
  if (!value) throw Error(message);
}
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");
const random = () => hex(crypto.getRandomValues(new Uint8Array(32)));
const xlm = (stroops: bigint) => `${Number(stroops) / 1e7} XLM`;
const publicKey = (seed: string) => Keypair.fromRawEd25519Seed(Buffer.from(seed, "hex"));

type Step = "accounts" | "open" | "pickup" | "deliver" | `lie: ${Lie}` | "prove" | "refund";
export type Sent = {
  step: Step;
  hash: string;
  payer: string;
  deadline: number;
  // sent: it may have landed. expired: it never landed, and no longer can.
  state: "sent" | "landed" | "refused" | "failed" | "expired";
  /** What the SDK answered. The state is what the ledger says. */
  sdk?: string;
  ledger?: number;
  at?: number;
  fee?: string;
  code?: number;
  paid?: Paid;
};
type Paid = { to: string; amount: string };
type Call = { contract: string; name: string; args: unknown[] };
/** One transaction as the ledger holds it, read without the SDK's own code. */
export type Found =
  | {
      status: "SUCCESS" | "FAILED";
      ledger: number;
      at: number;
      fee: string;
      payer: string;
      call?: Call;
      code?: number;
      /** The contract's payment event, with the waybill it names. */
      paid?: Paid & { id: string };
    }
  | { status: "NOT_FOUND"; latest: number; oldest: number };
export type Lookup = (hash: string) => Promise<Found>;

export async function lookUp(server: Pick<rpc.Server, "getTransaction">, id: string): Promise<Found> {
  const got = await server.getTransaction(id);
  if (got.status === "NOT_FOUND")
    return {
      status: got.status,
      latest: rpcInteger(got.latestLedgerCloseTime),
      oldest: rpcInteger(got.oldestLedgerCloseTime),
    };
  const tx = TransactionBuilder.fromXDR(got.envelopeXdr.toXdr("base64"), PIN.passphrase);
  must(tx instanceof Transaction, `${id} is not a plain transaction.`);
  const op = tx.operations[0];
  const target =
    op?.type === "invokeHostFunction" && op.func.type === "hostFunctionTypeInvokeContract"
      ? op.func.invokeContract
      : undefined;
  let code: number | undefined;
  for (const { event } of got.status === "FAILED" ? (got.diagnosticEventsXdr ?? []) : []) {
    const [name, error] = event.body.v0.topics;
    if (name?.type !== "scvSymbol" || String(name.sym) !== "host_fn_failed") continue;
    code =
      error?.type === "scvError" && error.error.type === "sceContract"
        ? error.error.contractCode
        : undefined;
  }
  let paid: (Paid & { id: string }) | undefined;
  for (const event of got.status === "SUCCESS" ? got.events.contractEventsXdr.flat() : []) {
    const { topics, data } = event.body.v0;
    if (!event.contractId || Address.contract(event.contractId.toBytes()).toString() !== PIN.contract)
      continue;
    if (topics[0]?.type !== "scvSymbol" || String(topics[0].sym) !== "paid") continue;
    const { amount } = scValToNative(data) as { amount: bigint };
    paid = {
      id: hex(scValToNative(topics[1]!) as Uint8Array),
      to: scValToNative(topics[2]!) as string,
      amount: String(amount),
    };
  }
  return {
    status: got.status,
    ledger: got.ledger,
    at: rpcInteger(got.createdAt),
    fee: String(got.resultXdr.feeCharged),
    payer: tx.source,
    call: target && {
      contract: Address.fromScAddress(target.contractAddress).toString(),
      name: String(target.functionName),
      args: target.args.map((arg) => scValToNative(arg)),
    },
    code,
    paid,
  };
}

/** What the simulated logger measured, once a second from the pickup to the delivery. */
function readings(box: Box, pickedAt: number, deliveredAt: number): Raw[] {
  const usual = [480, 455, 520, 600];
  return Array.from({ length: deliveredAt - pickedAt + 1 }, (_, s) => {
    const late = 2 * s >= deliveredAt - pickedAt;
    return {
      at: (pickedAt + s) * 1000,
      centi: late && box.warm ? 940 : usual[s % 4]!,
      opened: late && box.opened,
    };
  });
}

type Trip = { id: string; loggerSeed: string; pickedAt: number; deliveredAt: number };
/** The logger's real record and the liar's invented one. The liar has no logger key. */
function records(kind: Kind, trip: Trip, salts: { real: string; invented: string }) {
  const { box } = PLAN[kind];
  const raw = (b: Box) => readings(b, trip.pickedAt, trip.deliveredAt);
  return {
    real: sealRecord({ ...trip, raw: raw(box), salt: salts.real }),
    invented: sealRecord({
      ...trip,
      loggerSeed: random(),
      raw: raw(invented(box)),
      salt: salts.invented,
    }),
  };
}
type Prove = (request: ProofRequest) => Promise<ProofBundle>;
/** Both proofs are genuine and bound to the real record. Only one is about its readings. */
async function proofs({ real, invented }: ReturnType<typeof records>, make: Prove) {
  const request = proofRequest(invented);
  const bundles = {
    real: await make(proofRequest(real)),
    invented: await make({ ...request, context: real.context }),
  };
  must(
    bundles.real.publicSignals[0] !== bundles.invented.publicSignals[0],
    "The invented proof must say the opposite of the real one.",
  );
  return bundles;
}
type Bundles = Awaited<ReturnType<typeof proofs>>;
function filings(record: ReturnType<typeof sealRecord>, bundles: Bundles) {
  const honest = toFiling(record, bundles.real);
  const lies: Record<Lie, Filing> = {
    "changed answer": { ...honest, cold: !honest.cold },
    "swapped readings": toFiling(record, bundles.invented),
  };
  return { honest, lies };
}

type SavedTerms = {
  [K in keyof WaybillTerms]: WaybillTerms[K] extends bigint ? string : WaybillTerms[K];
};
const saveTerms = (t: WaybillTerms): SavedTerms => ({
  ...t,
  pickup_fee: String(t.pickup_fee),
  delivery_fee: String(t.delivery_fee),
  bonus: String(t.bonus),
  pickup_by: String(t.pickup_by),
  deliver_by: String(t.deliver_by),
});
const termsOf = (t: SavedTerms): WaybillTerms => ({
  ...t,
  pickup_fee: BigInt(t.pickup_fee),
  delivery_fee: BigInt(t.delivery_fee),
  bonus: BigInt(t.bonus),
  pickup_by: BigInt(t.pickup_by),
  deliver_by: BigInt(t.deliver_by),
});
const sameTerms = (a: WaybillTerms, b: WaybillTerms) =>
  Object.keys(b).every((k) => a[k as keyof WaybillTerms] === b[k as keyof WaybillTerms]);

/** What one waybill has done so far. Its file holds no key. */
export type Job = {
  id?: string;
  terms?: SavedTerms;
  salts: { real: string; invented: string };
  bundles?: Bundles;
  sent: Sent[];
};

export type Evidence = ReturnType<typeof evidenceOf>;
function evidenceOf(p: {
  kind: Kind;
  job: Job;
  waybill: Waybill;
  made: ReturnType<typeof records>;
  bundles: Bundles;
}) {
  const { kind, job, waybill, made, bundles } = p;
  const { honest, lies } = filings(made.real, bundles);
  const paidTo = (address: string) =>
    String(job.sent.reduce((sum, s) => sum + (s.paid?.to === address ? BigInt(s.paid.amount) : 0n), 0n));
  return {
    label: LABEL,
    kind,
    network: PIN.passphrase,
    contract: PIN.contract,
    waybill: waybill.id,
    state: waybill.state,
    terms: saveTerms(waybill.terms),
    pickedAt: waybill.picked_at,
    deliveredAt: waybill.delivered_at,
    closedAt: waybill.closed_at,
    // Stroops, from the contract's own payment events.
    paid: { carrier: paidTo(waybill.terms.carrier), backToSponsor: paidTo(waybill.terms.sponsor) },
    record: {
      first: made.real.first,
      step: made.real.step,
      readings: made.real.readings,
      salt: made.real.salt,
      fingerprint: made.real.root,
      context: made.real.context,
      signature: made.real.signature,
    },
    invented: {
      readings: made.invented.readings,
      salt: made.invented.salt,
      fingerprint: made.invented.root,
    },
    proofs: bundles,
    honest: { filing: honest, sent: waybill.state !== "Refunded" },
    lies: LIES.map((name) => ({ name, filing: lies[name] })),
    transactions: job.sent,
  };
}

/** Filing fields of a prove call, as the ledger holds them. */
function filed(call: Call | undefined): (Filing & { id: string }) | undefined {
  if (call?.name !== "prove" || call.contract !== PIN.contract) return;
  const [id, record, cold, binding, proof] = call.args as [
    Uint8Array,
    { root: Uint8Array; signature: Uint8Array },
    boolean,
    Uint8Array,
    { a: Uint8Array; b: Uint8Array; c: Uint8Array },
  ];
  return {
    id: hex(id),
    root: hex(record.root),
    signature: hex(record.signature),
    cold,
    binding: hex(binding),
    proof: hex(proof.a) + hex(proof.b) + hex(proof.c),
  };
}
const word = (decimal: string) => BigInt(decimal).toString(16).padStart(64, "0");

/** The waybill a call is about, as the ledger holds the call. An open is about the id its terms give. */
function subject(call: Call | undefined): string | undefined {
  const [about] = call?.args ?? [];
  if (about instanceof Uint8Array) return hex(about);
  if (call?.name !== "open" || !about) return;
  const t = about as Omit<WaybillTerms, "nonce" | "logger"> & Record<"nonce" | "logger", Uint8Array>;
  return waybillId({ ...t, nonce: hex(t.nonce), logger: hex(t.logger) });
}

// A shape is a pattern for text, a type's name, a list with one shape for each item, or an object with
// exactly these fields.
type Shape = RegExp | "whole" | "boolean" | readonly Shape[] | { readonly [field: string]: Shape };
function misfit(value: unknown, shape: Shape, at: string): string | undefined {
  if (shape instanceof RegExp)
    return typeof value === "string" && shape.test(value) ? undefined : `${at} is not as expected`;
  if (shape === "whole") return Number.isSafeInteger(value) ? undefined : `${at} is not a whole number`;
  if (shape === "boolean") return typeof value === "boolean" ? undefined : `${at} is not true or false`;
  if (typeof value !== "object" || value === null || Array.isArray(value) !== Array.isArray(shape))
    return `${at} is not as expected`;
  if (Array.isArray(shape) && (value as unknown[]).length !== shape.length)
    return `${at} has ${(value as unknown[]).length} items, not ${shape.length}`;
  const fields = shape as { readonly [field: string]: Shape };
  const unknown = Object.keys(value).find((field) => !Object.hasOwn(fields, field));
  if (unknown !== undefined) return `${at} has an unknown field ${unknown}`;
  for (const [field, inner] of Object.entries(fields)) {
    if (!Object.hasOwn(value, field)) return `${at} has no ${field}`;
    const fault = misfit((value as Record<string, unknown>)[field], inner, `${at}.${field}`);
    if (fault) return fault;
  }
  return undefined;
}
const DIGEST = /^[0-9a-f]{64}$/;
const LONG = /^[0-9a-f]{128}$/;
const DECIMAL = /^\d{1,78}$/;
const ACCOUNT = /^G[A-Z2-7]{55}$/;
const exactly = (text: string) => new RegExp(`^${text.replace(/[^\w ]/g, "\\$&")}$`);
const SIXTEEN: Shape = Array.from(
  { length: 16 },
  () => ({ centi: "whole", opened: "boolean" }) as const,
);
const BUNDLE: Shape = {
  policy: /^mission$/,
  proof: {
    pi_a: [DECIMAL, DECIMAL, DECIMAL],
    pi_b: [
      [DECIMAL, DECIMAL],
      [DECIMAL, DECIMAL],
      [DECIMAL, DECIMAL],
    ],
    pi_c: [DECIMAL, DECIMAL, DECIMAL],
    protocol: /^groth16$/,
    curve: /^bn128$/,
  },
  publicSignals: [DECIMAL, DECIMAL, DECIMAL, DECIMAL, DECIMAL, DECIMAL],
};
const FILING: Shape = {
  root: DIGEST,
  signature: LONG,
  cold: "boolean",
  binding: DIGEST,
  proof: /^[0-9a-f]{512}$/,
};
/** The fields one saved transaction must have. They depend on its step and on how it ended. */
function sentShape(sent: Partial<Sent> | null): Shape {
  const ended = sent?.state !== "expired";
  return {
    step: /^(open|pickup|deliver|prove|refund|lie: (changed answer|swapped readings))$/,
    hash: DIGEST,
    payer: ACCOUNT,
    deadline: "whole",
    state: /^(landed|refused|expired)$/,
    // What the SDK said is missing when the run stopped before its answer.
    ...(sent && Object.hasOwn(sent, "sdk") ? { sdk: /^[\w ]+$/ } : {}),
    ...(ended ? { ledger: "whole", at: "whole", fee: DECIMAL } : {}),
    ...(sent?.state === "refused" ? { code: "whole" } : {}),
    ...(sent?.state === "landed" && sent.step !== "open"
      ? { paid: { to: ACCOUNT, amount: DECIMAL } }
      : {}),
  };
}
function evidenceShape(kind: Kind, saved: unknown): Shape {
  const sent = (saved as Partial<Evidence> | null)?.transactions;
  return {
    label: exactly(LABEL),
    kind: exactly(kind),
    network: exactly(PIN.passphrase),
    contract: exactly(PIN.contract),
    waybill: DIGEST,
    state: /^(Cold|Warm|Refunded)$/,
    terms: {
      nonce: DIGEST,
      sponsor: ACCOUNT,
      carrier: ACCOUNT,
      giver: ACCOUNT,
      receiver: ACCOUNT,
      logger: DIGEST,
      pickup_fee: DECIMAL,
      delivery_fee: DECIMAL,
      bonus: DECIMAL,
      pickup_by: DECIMAL,
      deliver_by: DECIMAL,
      prove_secs: "whole",
    },
    pickedAt: "whole",
    deliveredAt: "whole",
    closedAt: "whole",
    paid: { carrier: DECIMAL, backToSponsor: DECIMAL },
    record: {
      first: "whole",
      step: "whole",
      readings: SIXTEEN,
      salt: DIGEST,
      fingerprint: DIGEST,
      context: DIGEST,
      signature: LONG,
    },
    invented: { readings: SIXTEEN, salt: DIGEST, fingerprint: DIGEST },
    proofs: { real: BUNDLE, invented: BUNDLE },
    honest: { filing: FILING, sent: "boolean" },
    lies: LIES.map((name) => ({ name: exactly(name), filing: FILING })),
    transactions: Array.isArray(sent) ? sent.map(sentShape) : [],
  };
}

/** The kind that 16 readings and the state on the ledger show, whatever a file calls itself. */
export function kindOf(readings: readonly Slot[], state: WaybillState): Kind | undefined {
  if (state === "Refunded") return "unproven";
  const inRange = readings.every(({ centi }) => passes({ centi, opened: false }));
  const from = readings.findIndex((r) => r.opened);
  if (from < 0) {
    if (inRange) return state === "Cold" ? "sealed-and-cold" : undefined;
    return state === "Warm" ? "out-of-range" : undefined;
  }
  const stayedOpen = readings.slice(from).every((r) => r.opened);
  return inRange && stayedOpen && state === "Warm" ? "opened" : undefined;
}

type Checks = { chain: Pick<Chain, "read">; lookup: Lookup; vk: unknown };
/** Checks the four files together: each one is its own kind, and no waybill is shown twice. */
export async function recheckAll(saved: Record<Kind, unknown>, checks: Checks): Promise<string[]> {
  const faults = (await Promise.all(KINDS.map((kind) => recheck(kind, saved[kind], checks)))).flat();
  const ids = KINDS.map((kind) => (saved[kind] as Partial<Evidence> | null)?.waybill);
  if (new Set(ids).size !== KINDS.length) faults.push("two files show the same waybill");
  return faults;
}

/**
 * Checks one saved file from the start: both fingerprints from the readings and salts, both proofs, and
 * every transaction and the final state on the ledger. Answers what is wrong, in words. kind is what the
 * file's name says.
 */
export async function recheck(
  kind: Kind,
  saved: unknown,
  { chain, lookup, vk }: Checks,
): Promise<string[]> {
  const bad = misfit(saved, evidenceShape(kind, saved), "the file");
  if (bad) return [`${kind}: ${bad}`];
  const e = saved as Evidence;
  const faults: string[] = [];
  const check = (ok: unknown, fault: string) => {
    if (!ok) faults.push(`${kind}: ${fault}`);
  };
  const plan = PLAN[kind];
  const terms = termsOf(e.terms);
  check(waybillId(terms) === e.waybill, "the terms do not give the waybill's id");
  check(e.state === plan.ends, `ended ${e.state}, not ${plan.ends}`);

  const { first, step } = grid(e.pickedAt, e.deliveredAt);
  check(first === e.record.first && step === e.record.step, "the reading times are not the trip's");
  const rebuild = (part: { readings: Evidence["record"]["readings"]; salt: string }) => {
    const again = sealRecord({
      id: e.waybill,
      loggerSeed: "00".repeat(32),
      raw: part.readings.map((r, i) => ({ at: first * 1000 + i * step, ...r })),
      pickedAt: e.pickedAt,
      deliveredAt: e.deliveredAt,
      salt: part.salt,
    });
    // The logger's rules may not change a saved reading on the way to the fingerprint.
    check(isDeepStrictEqual(again.readings, part.readings), "the saved readings are not a logger's");
    return again.root;
  };
  const [real, made] = [rebuild(e.record), rebuild(e.invented)];
  check(real === e.record.fingerprint, "the readings and salt do not give the record's fingerprint");
  check(made === e.invented.fingerprint, "the readings and salt do not give the invented fingerprint");
  const context = recordContext(e.waybill, real, first, step);
  check(context === e.record.context, "the record's context differs");
  check(
    Keypair.fromPublicKey(Address.account(Buffer.from(terms.logger, "hex")).toString()).verify(
      Buffer.from(recordMessage(e.waybill, real, first, step)),
      Buffer.from(e.record.signature, "hex"),
    ),
    "the logger did not sign the record",
  );
  const good = !plan.box.opened && !plan.box.warm;
  for (const [name, bundle, print, cold] of [
    ["real", e.proofs.real, real, good],
    ["invented", e.proofs.invented, made, !good],
  ] as const) {
    const [outcome, policy, evidence, , hi, lo] = bundle.publicSignals;
    check(await verifyProof(bundle, vk), `the ${name} proof does not verify`);
    check(
      outcome === (cold ? "1" : "0") &&
        word(policy) === PIN.policy &&
        word(evidence) === print &&
        word(hi).slice(32) + word(lo).slice(32) === context,
      `the ${name} proof is about something else`,
    );
  }
  const record = { ...e.record, id: e.waybill, root: e.record.fingerprint };
  const { honest, lies } = filings(record, e.proofs);
  check(
    isDeepStrictEqual(e.honest, { filing: honest, sent: plan.ends !== "Refunded" }) &&
      e.lies.every((l) => isDeepStrictEqual(l.filing, lies[l.name])),
    "the saved claims are not the ones the record and the proofs give",
  );

  const same = (a: Filing | undefined, b: Filing) =>
    a !== undefined &&
    (["root", "signature", "cold", "binding", "proof"] as const).every((k) => a[k] === b[k]);
  const closing: Step = plan.ends === "Refunded" ? "refund" : "prove";
  const steps: Step[] = ["open", "pickup", "deliver", ...LIES.map((l) => `lie: ${l}` as const), closing];
  const counted = e.transactions.filter((t) => t.state !== "expired");
  check(counted.map((t) => t.step).join() === steps.join(), "not the expected transactions, in order");
  const paid = new Map<string, bigint>();
  const liars = new Set<string>();
  for (const sent of counted) {
    const lie = LIES.find((name) => sent.step === `lie: ${name}`);
    const found = await lookup(sent.hash);
    if (found.status === "NOT_FOUND") {
      check(false, `the ledger does not show ${sent.step} ${sent.hash}`);
      continue;
    }
    check(
      found.payer === sent.payer &&
        found.ledger === sent.ledger &&
        found.at === sent.at &&
        found.fee === sent.fee &&
        found.call?.contract === PIN.contract,
      `${sent.step} ${sent.hash} differs on the ledger`,
    );
    check(subject(found.call) === e.waybill, `${sent.step} ${sent.hash} is about another waybill`);
    if (lie) {
      const call = filed(found.call);
      liars.add(found.payer);
      check(
        found.status === "FAILED" && found.code === 307,
        `the contract did not refuse the ${lie} with 307`,
      );
      check(
        call?.id === e.waybill && same(call, lies[lie]),
        `the ledger holds another claim for the ${lie}`,
      );
      continue;
    }
    check(found.status === "SUCCESS" && found.call?.name === sent.step, `${sent.step} did not succeed`);
    if (sent.step === "prove") {
      const call = filed(found.call);
      check(call?.id === e.waybill && same(call, honest), "the ledger holds another proof");
    }
    if (sent.step !== "open")
      check(
        found.paid?.id === e.waybill &&
          found.paid.to === sent.paid?.to &&
          found.paid.amount === sent.paid?.amount,
        `${sent.step} ${sent.hash} did not make the saved payment for this waybill`,
      );
    if (found.paid?.id === e.waybill)
      paid.set(found.paid.to, (paid.get(found.paid.to) ?? 0n) + BigInt(found.paid.amount));
  }
  const parties = [terms.sponsor, terms.carrier, terms.giver, terms.receiver];
  check(
    liars.size === LIES.length && parties.every((p) => !liars.has(p)),
    "the lies were not signed by their own two keys",
  );
  const total = terms.pickup_fee + terms.delivery_fee + terms.bonus;
  const bonus = plan.ends === "Cold" ? terms.bonus : 0n;
  const earned = terms.pickup_fee + terms.delivery_fee + bonus;
  check(
    paid.get(terms.carrier) === earned && (paid.get(terms.sponsor) ?? 0n) === total - earned,
    "the money did not go where the state says",
  );
  check(
    e.paid.carrier === String(earned) && e.paid.backToSponsor === String(total - earned),
    "the saved amounts differ from the ledger's",
  );
  const now = await chain.read([e.waybill]);
  const live = now.kind === "ok" ? now.value[0] : undefined;
  check(
    live &&
      live.state === plan.ends &&
      live.root === (plan.ends === "Refunded" ? null : real) &&
      live.picked_at === e.pickedAt &&
      live.delivered_at === e.deliveredAt &&
      live.closed_at === e.closedAt &&
      sameTerms(live.terms, terms),
    "the waybill on the ledger differs",
  );
  if (live) {
    const shown = kindOf(e.record.readings, live.state);
    check(shown === kind, `the readings and the ledger show ${shown ?? "none of the four kinds"}`);
  }
  return faults;
}

export type Store = {
  load(name: string): string | undefined;
  save(name: string, text: string): void;
};
export type Options = {
  chain: Chain;
  lookup: Lookup;
  exists: (address: string) => Promise<boolean>;
  friendbot: (address: string) => Promise<void>;
  prove: Prove;
  store: Store;
  publish: (kind: Kind, text: string) => void;
  kinds?: readonly Kind[];
  sleep?: () => Promise<unknown>;
  say?: (line: string) => void;
};
const said = (answer: Answer<unknown>) =>
  answer.kind === "ok" ? "ok" : `${answer.kind} ${answer.kind === "refused" ? answer.code : answer.why}`;

/** The contract at the pinned address is the pinned one, and the published rule gives its policy. */
export async function preflight(chain: Pick<Chain, "read">) {
  must(policyRoot() === PIN.policy, "The published rule does not give the pinned policy root.");
  const seen = await chain.read(["00".repeat(32)]);
  must(
    seen.kind === "ok",
    `Contract ${PIN.contract} could not be read as the pinned one (${said(seen)}). Nothing was sent.`,
  );
}

export async function finish(o: Options): Promise<Evidence[]> {
  const { chain, lookup, store, kinds = KINDS, sleep = () => Bun.sleep(1200), say = () => {} } = o;
  await preflight(chain);

  const seats = ["sponsor", "giver", "receiver"];
  for (const kind of KINDS)
    for (const role of ["carrier", "logger", ...LIES]) seats.push(`${kind} ${role}`);
  if (!store.load("keys.json")) {
    must(
      ["setup", ...KINDS].every((name) => !store.load(`${name}.json`)),
      "This folder has a log but no keys.",
    );
    store.save("keys.json", JSON.stringify(Object.fromEntries(seats.map((seat) => [seat, random()]))));
  }
  const keys = JSON.parse(store.load("keys.json")!) as Record<string, string>;
  const seed = (seat: string) => {
    must(/^[a-f0-9]{64}$/.test(keys[seat] ?? ""), `The key of the ${seat} is missing.`);
    return keys[seat]!;
  };
  const signer = (seat: string) => keySigner(seed(seat));
  const sponsor = signer("sponsor");

  type Log = { contract: string; sponsor: string; sent: Sent[] };
  function open<T extends { sent: Sent[] }>(name: string, fresh: T) {
    const text = store.load(`${name}.json`);
    const log = (
      text ? JSON.parse(text) : { contract: PIN.contract, sponsor: sponsor.address, ...fresh }
    ) as T & Log;
    must(
      log.contract === PIN.contract && log.sponsor === sponsor.address,
      "The log in this folder belongs to another run.",
    );
    const save = () => store.save(`${name}.json`, JSON.stringify(log));
    save();
    return { log, save };
  }

  /** Looks one sent transaction up until its end is certain. It never sends. */
  async function settle(sent: Sent, save: () => void) {
    for (let i = 0; sent.state === "sent"; i++) {
      must(
        i < POLLS,
        `No certain answer yet for ${sent.step} ${sent.hash}. Run the same command again. It looks this up first.`,
      );
      if (i) await sleep();
      const found = await lookup(sent.hash).catch(() => undefined);
      if (!found) continue;
      if (found.status === "NOT_FOUND") {
        // Never landed: its time is over, and this node still knows every ledger it could have landed in.
        if (found.latest <= sent.deadline || found.oldest > sent.deadline - VALID) continue;
        sent.state = "expired";
      } else {
        const { ledger, at, fee, code, paid } = found;
        Object.assign(sent, {
          ledger,
          at,
          fee,
          code,
          paid: paid && { to: paid.to, amount: paid.amount },
        });
        sent.state = found.status === "SUCCESS" ? "landed" : code === 307 ? "refused" : "failed";
      }
      save();
    }
  }

  /** One transaction, at most once on the ledger. Its hash is on disk before the SDK has it to send. */
  async function once(
    { log, save }: { log: { sent: Sent[] }; save: () => void },
    step: Step,
    payer: Signer,
    go: (payer: Signer) => Promise<Answer<Landed>>,
  ) {
    const want = step.startsWith("lie: ") ? "refused" : "landed";
    const last = log.sent.findLast((s) => s.step === step);
    if (last) {
      await settle(last, save);
      if (last.state === want) return;
      must(last.state === "expired", `${step} ${last.hash} ended as ${last.state} on Testnet.`);
    }
    for (let tries = 0; ; tries++) {
      let mine: Sent | undefined;
      const noted: Signer = {
        ...payer,
        async transaction(envelope) {
          must(!mine, "The SDK asked for a second signature.");
          const signed = await payer.transaction(envelope);
          const tx = TransactionBuilder.fromXDR(signed, PIN.passphrase);
          const deadline = Number(tx instanceof Transaction && tx.timeBounds?.maxTime);
          must(deadline > 0, "A transaction without a deadline is not sent.");
          const next: Sent = {
            step,
            hash: hex(tx.hash()),
            payer: payer.address,
            deadline,
            state: "sent",
          };
          log.sent.push(next);
          save();
          mine = next;
          return signed;
        },
      };
      const answer = await go(noted);
      const sent = mine as Sent | undefined;
      if (sent) {
        sent.sdk = said(answer);
        save();
        await settle(sent, save);
        say(`${step} ${sent.hash} ${sent.state}${sent.code ? ` ${sent.code}` : ""}`);
        must(
          sent.state !== "expired",
          `${step} ${sent.hash} never landed (${sent.sdk}). Run the same command again.`,
        );
        must(sent.state === want, `${step} ${sent.hash} ended as ${sent.state} on Testnet.`);
        must(
          answer.kind === "ok" || answer.kind === "silent",
          `The SDK said "${sent.sdk}" for ${step} ${sent.hash}, but the ledger shows it as ${sent.state}.`,
        );
        return;
      }
      // Nothing was signed, so nothing was sent. No answer, and a clock that is not there yet, may pass.
      const passing = answer.kind === "silent" || (answer.kind === "refused" && answer.code === 306);
      must(passing && tries < TRIES, `${step}: ${said(answer)}. Nothing was sent.`);
      await sleep();
    }
  }

  async function told<T>(what: string, ask: () => Promise<Answer<T>>): Promise<T> {
    for (let tries = 0; ; tries++) {
      const answer = await ask();
      if (answer.kind === "ok") return answer.value;
      must(answer.kind === "silent" && tries < TRIES, `${what}: ${said(answer)}.`);
      await sleep();
    }
  }
  const clock = async () => (await told("The ledger's time", () => chain.time())).at;
  async function until(at: number) {
    while ((await clock()) < at) await sleep();
  }
  async function reach(id: string, what: string, there: (w: Waybill) => boolean): Promise<Waybill> {
    for (let i = 0; i < TRIES; i++) {
      const [w] = await told("The waybill", () => chain.read([id]));
      if (w && there(w)) return w;
      await sleep();
    }
    throw Error(`Waybill ${id} is not ${what} on Testnet.`);
  }

  async function run(kind: Kind) {
    const plan = PLAN[kind];
    const job = open<Job>(kind, { salts: { real: random(), invented: random() }, sent: [] });
    const { log, save } = job;
    const logger = seed(`${kind} logger`);
    const carrier = signer(`${kind} carrier`);
    if (!log.terms) {
      const now = BigInt(await clock());
      log.terms = saveTerms({
        nonce: random(),
        sponsor: sponsor.address,
        carrier: carrier.address,
        giver: signer("giver").address,
        receiver: signer("receiver").address,
        logger: hex(publicKey(logger).rawPublicKey()),
        ...FEES,
        pickup_by: now + 3600n,
        deliver_by: now + 7200n,
        prove_secs: plan.proveSecs,
      });
      log.id = waybillId(termsOf(log.terms));
      save();
    }
    const terms = termsOf(log.terms);
    const id = waybillId(terms);
    must(id === log.id, "The saved terms do not give the saved waybill id.");

    await once(job, "open", sponsor, (payer) =>
      chain.send({ kind: "open", terms }, { payer, signers: [] }),
    );
    const opened = await reach(id, "open", () => true);
    must(sameTerms(opened.terms, terms), `Waybill ${id} holds other terms.`);
    await once(job, "pickup", sponsor, (payer) =>
      chain.send({ kind: "pickup", id }, { payer, signers: [signer("giver"), carrier] }),
    );
    const { picked_at } = await reach(id, "picked up", (w) => w.picked_at > 0);
    await until(picked_at + TRIP);
    await once(job, "deliver", sponsor, (payer) =>
      chain.send({ kind: "deliver", id }, { payer, signers: [signer("receiver")] }),
    );
    const { delivered_at } = await reach(id, "delivered", (w) => w.delivered_at > 0);

    const trip = { id, loggerSeed: logger, pickedAt: picked_at, deliveredAt: delivered_at };
    const made = records(kind, trip, log.salts);
    if (!log.bundles) {
      log.bundles = await proofs(made, o.prove);
      save();
    }
    const bundles = log.bundles;
    must(
      word(bundles.real.publicSignals[2]) === made.real.root &&
        word(bundles.invented.publicSignals[2]) === made.invented.root,
      "The saved proofs are about other readings.",
    );
    const { honest, lies } = filings(made.real, bundles);
    must(honest.cold === (plan.box === GOOD), "The real proof does not say what the box went through.");

    const closes = delivered_at + plan.proveSecs;
    for (const name of LIES) {
      const step = `lie: ${name}` as const;
      await once(job, step, signer(`${kind} ${name}`), async (payer) => {
        must(
          (await clock()) < closes - 30,
          `The proof window of waybill ${id} is over. Use a new folder.`,
        );
        const limits = await chain.ask({ kind: "prove", id, ...honest });
        if (limits.kind !== "ok") return limits;
        return chain.recordRefusal(
          { kind: "prove", id, ...lies[name] },
          { payer, limits: limits.value.limits },
        );
      });
    }
    // Only a waybill whose two lies the ledger shows as refused is closed.
    if (plan.ends === "Refunded") {
      await until(closes);
      await once(job, "refund", sponsor, (payer) =>
        chain.send({ kind: "refund", id }, { payer, signers: [] }),
      );
    } else
      await once(job, "prove", sponsor, (payer) =>
        chain.send({ kind: "prove", id, ...honest }, { payer, signers: [] }),
      );
    const waybill = await reach(id, "closed", (w) => w.closed_at > 0);
    must(waybill.state === plan.ends, `Waybill ${id} ended ${waybill.state}, not ${plan.ends}.`);
    const evidence = evidenceOf({ kind, job: log, waybill, made, bundles });
    const text = JSON.stringify(evidence, null, 2);
    must(
      Object.values(keys).every((key) => !text.includes(key) && !text.includes(publicKey(key).secret())),
      "The evidence would hold a secret key. Nothing was written.",
    );
    o.publish(kind, text);
    return evidence;
  }

  const setup = open("setup", { sent: [] as Sent[] });
  if (!(await o.exists(sponsor.address))) {
    // The faucet sends its own transaction. A lost answer is settled by looking for the account.
    await o.friendbot(sponsor.address).catch(() => {});
    for (let i = 0; !(await o.exists(sponsor.address)); i++) {
      must(i < TRIES, "The faucet has not paid yet. Run the same command again.");
      await sleep();
    }
  }
  const others = seats.filter((seat) => seat !== "sponsor" && !seat.endsWith(" logger"));
  await once(setup, "accounts", sponsor, (payer) =>
    chain.createAccounts(
      payer,
      others.map((seat) => signer(seat).address),
      EACH,
    ),
  );
  // One that stops does not cut another off between sending and looking up.
  const ended = await Promise.allSettled(kinds.map(run));
  const stops = ended.flatMap((end, i) =>
    end.status === "rejected"
      ? [`${kinds[i]}: ${end.reason instanceof Error ? end.reason.message : "stopped"}`]
      : [],
  );
  must(!stops.length, stops.join("\n"));
  return ended.flatMap((end) => (end.status === "fulfilled" ? [end.value] : []));
}

/** The published prover files, each checked against the release's own list. */
export async function loadProver(): Promise<ProvingAssets> {
  const dir = resolve(root, "circuits/release");
  const bytes = (file: string) => Bun.file(join(dir, file)).bytes();
  const manifest = (await Bun.file(join(dir, "manifest.json")).json()) as ProofRelease;
  checkRelease(manifest);
  const { wasm, zkey, vk } = manifest.policies.mission;
  const [w, z, v] = await Promise.all([wasm, zkey, vk].map((asset) => bytes(asset.file)));
  await Promise.all([checkAsset(wasm, w!), checkAsset(zkey, z!), checkAsset(vk, v!)]);
  return { wasm: w!, zkey: z!, vk: JSON.parse(new TextDecoder().decode(v)) };
}

/** Every record and proof of the plan, made on this machine for a trip that never happened. */
export async function rehearse(make: Prove) {
  const pickedAt = 1_800_000_000;
  const lines: string[] = [];
  for (const kind of KINDS) {
    const trip = { id: random(), loggerSeed: random(), pickedAt, deliveredAt: pickedAt + TRIP };
    const made = records(kind, trip, { real: random(), invented: random() });
    const { honest } = filings(made.real, await proofs(made, make));
    must(honest.cold === (PLAN[kind].box === GOOD), `The proof of ${kind} says the wrong thing.`);
    lines.push(
      `${kind}: the real proof says ${honest.cold ? "passed" : "failed"}, the invented one the opposite`,
    );
  }
  return lines;
}

/** The evidence is for others to read, so it stays outside Git and apart from the folder with the keys. */
export function evidenceFolder(evidence: string, keys: string) {
  const [folder, own] = [resolve(evidence), resolve(keys)];
  must(
    !`${folder}/`.startsWith(`${own}/`) && !`${own}/`.startsWith(`${folder}/`),
    "The evidence and the keys need two separate folders.",
  );
  for (let at = folder; ; at = dirname(at)) {
    must(!existsSync(join(at, ".git")), "The evidence folder must be outside Git.");
    if (at === dirname(at)) return folder;
  }
}

async function main(args: string[]) {
  const { values } = parseArgs({
    args,
    strict: true,
    options: {
      check: { type: "boolean" },
      "confirm-testnet-writes": { type: "boolean" },
      dir: { type: "string" },
      evidence: { type: "string" },
      verify: { type: "string" },
    },
  });
  const { check, dir, evidence, verify } = values;
  const write = values["confirm-testnet-writes"];
  const modes = [check, write, verify].filter(Boolean).length;
  if (modes !== 1 || (write ? !dir || !evidence : dir || evidence)) return usage;

  const server = testnetServer();
  await requireNetwork(server);
  const chain = waybillChain(RPC_URL);
  const assets = await loadProver();
  const make: Prove = (request) => prove(request, assets);
  const lookup: Lookup = (id) => lookUp(server, id);
  const verified = async (files: Record<Kind, unknown>) => {
    const faults = await recheckAll(files, { chain, lookup, vk: assets.vk });
    must(!faults.length, `The saved files do not hold up:\n${faults.join("\n")}`);
    return "Every fingerprint, proof, refusal and payment was checked again from the saved files.";
  };
  if (check) {
    await preflight(chain);
    return [
      `Contract ${PIN.contract} is the pinned one. Nothing was sent.`,
      ...(await rehearse(make)),
    ].join("\n");
  }
  const read = (folder: string) =>
    Object.fromEntries(
      KINDS.map((kind) => [kind, JSON.parse(readFileSync(join(folder, `${kind}.json`), "utf8"))]),
    ) as Record<Kind, unknown>;
  if (verify) return verified(read(resolve(verify)));

  const folder = evidenceFolder(evidence!, dir!);
  mkdirSync(folder, { recursive: true });
  const outcome = await withDirectory(dir!, async (_, own) => {
    try {
      const result = await finish({
        chain,
        lookup,
        exists: async (address) => {
          const { entries } = await server.getLedgerEntries(accountKey(address));
          return entries.length > 0;
        },
        friendbot: requestFunding,
        prove: make,
        store: {
          load: (name) => (existsSync(join(own, name)) ? readPrivateFile(join(own, name)) : undefined),
          save: (name, text) => writePrivateFile(own, name, text),
        },
        publish: (kind, text) => writePrivateFile(folder, `${kind}.json`, text),
        say: (line) => console.log(line),
      });
      return { result };
    } catch (error) {
      return { error };
    }
  });
  if (!outcome.result) throw outcome.error;
  return [
    ...outcome.result.map(
      (e) =>
        `${e.kind} ${e.waybill} ${e.state}, carrier ${xlm(BigInt(e.paid.carrier))}, back to the sponsor ${xlm(BigInt(e.paid.backToSponsor))}`,
    ),
    await verified(read(folder)),
  ].join("\n");
}

if (import.meta.main) {
  try {
    console.log(await main(process.argv.slice(2)));
    process.exit(0);
  } catch (error) {
    console.error(error instanceof Error ? error.message : "The run stopped.");
    process.exit(1);
  }
}
