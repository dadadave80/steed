import { type ProofRequest, paymentEvidenceRoot, paymentPolicyRoot } from "@steed/prover";
import { digest, field, TERMS, XLM } from "@steed/schema";
import {
  type DispatchPin,
  type JobSpec,
  jobId,
  termsHash,
  testnetWalletAddress,
} from "@steed/sdk/dispatch";
import { paymentTicket, type WorkStatus } from "@steed/sdk/dispatch-work";
import { InputNotice } from "./wallet-review";

type Ticket = { to: string; salt: string };
export type WorkFile = {
  format: "steed-stipend-plan-v1";
  core: string;
  budget: string;
  worker: string;
  operator: string;
  nonce: string;
  policySalt: string;
  tickets: Ticket[];
};
export type StipendPlan = { file: WorkFile; id: string; plan: JobSpec };

function requireInput(value: unknown, note: string): asserts value {
  if (!value) throw new InputNotice(note);
}
function newSalt() {
  return Array.from(crypto.getRandomValues(new Uint8Array(32)), (v) =>
    v.toString(16).padStart(2, "0"),
  ).join("");
}
function exactKeys(value: unknown, keys: string) {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.keys(value).sort().join() === keys
  );
}
export function planFromFile(
  core: string,
  pin: DispatchPin,
  raw: unknown,
  selected?: JobSpec,
): StipendPlan {
  const file = raw as WorkFile;
  requireInput(
    exactKeys(file, "budget,core,format,nonce,operator,policySalt,tickets,worker") &&
      file.format === "steed-stipend-plan-v1",
    "Use the original private plan file for this budget.",
  );
  requireInput(
    file.core === core && file.budget === pin.address,
    "The plan belongs to another budget or settlement contract.",
  );
  requireInput(
    testnetWalletAddress(file.worker) &&
      testnetWalletAddress(file.operator) &&
      file.worker !== file.operator,
    "Choose distinct, valid Testnet worker and operator G addresses.",
  );
  requireInput(
    Array.isArray(file.tickets) &&
      file.tickets.length === TERMS.count &&
      file.tickets.every((t) => exactKeys(t, "salt,to") && testnetWalletAddress(t.to)) &&
      new Set(file.tickets.map((t) => t.to)).size === TERMS.count,
    "Enter four distinct Testnet recipient G addresses.",
  );
  const unique = [file.nonce, file.policySalt, ...file.tickets.map((t) => t.salt)];
  requireInput(
    new Set(unique).size === unique.length &&
      unique.every((v) => digest.safeParse(v).success && !/^0+$/.test(v)),
    "The private file contains invalid or repeated commitments.",
  );
  const id = jobId(core, pin.address, file.nonce);
  const tickets = file.tickets.map((t, i) => paymentTicket(id, i, t.to, t.salt));
  const plan: JobSpec = {
    source: "contract",
    owner: pin.address,
    sponsor: pin.address,
    operator: file.operator,
    worker: file.worker,
    nonce: file.nonce,
    tickets,
    policyRoot: paymentPolicyRoot(tickets, file.policySalt),
    workSeconds: TERMS.workSeconds,
    filingSeconds: TERMS.filingSeconds,
  };
  const local = { file, id, plan };
  requireInput(
    !selected || matchesPlan(selected, local),
    "This file belongs to a different job. Choose the private plan for the selected agreement.",
  );
  return local;
}

export function createStipendPlan(
  core: string,
  pin: DispatchPin,
  operator: string,
  worker: string,
  recipients: readonly string[],
) {
  return planFromFile(core, pin, {
    format: "steed-stipend-plan-v1",
    core,
    budget: pin.address,
    operator: operator.trim(),
    worker: worker.trim(),
    nonce: newSalt(),
    policySalt: newSalt(),
    tickets: recipients.map((to) => ({ to: to.trim(), salt: newSalt() })),
  });
}

export function matchesPlan(job: JobSpec, local: StipendPlan) {
  return (
    job.source === "contract" &&
    job.nonce === local.plan.nonce &&
    termsHash(local.id, job) === termsHash(local.id, local.plan)
  );
}
export function checkJob(s: WorkStatus, local: StipendPlan) {
  requireInput(
    s.id === local.id &&
      s.core === local.file.core &&
      matchesPlan(s.plan, local) &&
      s.termsHash === termsHash(s.id, s.plan),
    "The private file does not match the exact funded job.",
  );
  // The guided browser pays in ticket order. Never infer an order if another worker
  // has recorded a different sequence. A full receipt needs the actual source order.
  const records = s.plan.tickets.slice(0, s.count);
  requireInput(
    s.mask === (1 << s.count) - 1 && paymentEvidenceRoot(records) === s.root,
    "The recorded payments differ from this guided sequence. Use the original ordered evidence with the SDK.",
  );
  return records;
}
export function workProof(s: WorkStatus, local: StipendPlan): ProofRequest {
  const records = checkJob(s, local);
  requireInput(
    !s.closed &&
      s.ledgerTime < s.claimEnd &&
      s.context &&
      records.length > 0 &&
      BigInt(s.paid) < BigInt(s.count) * TERMS.commission,
    "There is no new fee to claim in the current filing window.",
  );
  return {
    context: s.context,
    witness: {
      policy: "payments",
      tickets: local.plan.tickets,
      records,
      policySalt: local.file.policySalt,
    },
  };
}
export function exactAmount(value: string) {
  requireInput(
    /^(0|[1-9][0-9]{0,7})(?:\.[0-9]{1,7})?$/.test(value),
    "Enter XLM with up to seven decimal places.",
  );
  const [n = "", fraction = ""] = value.split(".");
  const amount = BigInt(n) * XLM + BigInt(fraction.padEnd(7, "0"));
  requireInput(amount > 0n, "Enter a positive Testnet amount.");
  return String(amount);
}

export async function readPlanFile(file: File): Promise<unknown> {
  requireInput(file.size > 0 && file.size <= 32768, "Choose a plan file no larger than 32 KB.");
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer()));
  } catch {
    throw new InputNotice("Choose a valid JSON plan file.");
  }
}

export function externalJobs(data: unknown, pin: DispatchPin): JobSpec[] {
  requireInput(
    Array.isArray(data) &&
      data.length >= 1 &&
      data.length <= 4 &&
      new Set(data.map((p) => p?.nonce)).size === data.length &&
      data.every(
        (p) =>
          exactKeys(
            p,
            "filingSeconds,nonce,operator,owner,policyRoot,source,sponsor,tickets,workSeconds,worker",
          ) &&
          p.owner === pin.address &&
          p.sponsor === pin.address &&
          testnetWalletAddress(p.worker) &&
          testnetWalletAddress(p.operator) &&
          p.operator !== p.worker &&
          digest.safeParse(p.nonce).success &&
          !/^0+$/.test(p.nonce) &&
          Array.isArray(p.tickets) &&
          p.tickets.length === (p.source === "contract" ? 4 : 0) &&
          new Set(p.tickets).size === p.tickets.length &&
          p.tickets.every(
            (t: unknown) => typeof t === "string" && digest.safeParse(t).success && !/^0+$/.test(t),
          ) &&
          field.safeParse(p.policyRoot).success &&
          p.policyRoot !== "0" &&
          (p.source === "contract" || p.source === "simulator") &&
          Number.isInteger(p.workSeconds) &&
          p.workSeconds >= 10 &&
          p.workSeconds <= TERMS.workSeconds &&
          Number.isInteger(p.filingSeconds) &&
          p.filingSeconds >= 10 &&
          p.filingSeconds <= TERMS.filingSeconds,
      ),
    "Choose one to four distinct SDK job plans for this budget, each with valid G addresses for operator and worker.",
  );
  return data;
}
