import {
  asField,
  asHex,
  type ChainJob,
  type JobSpec,
  jobId,
  paymentTicket,
  termsHash,
} from "@steed/chain";
import { type Actor, ServiceError, type StartInput } from "@steed/db";
import { missionWitness } from "@steed/mission";
import { missionPolicyRoot, type PaymentsWitness, paymentPolicyRoot } from "@steed/prover";
import { agreement, allocation, feeCap, mandate, sourceTag, TERMS } from "@steed/schema";
import type { DeskState, Draft } from "./desk";
import { EXCEPTION_SECONDS, FLIGHT_SECONDS, FLIGHT_WINDOWS } from "./desk";
import type { History, Ledger, LedgerResult } from "./ledger";
import { derive, passphrase } from "./releases";

export type SavedState = DeskState & { internal: { plan: JobSpec; calls: History } };
export const projectState = ({ internal: _, ...desk }: SavedState): DeskState => desk;
export function draftNonce(
  ledger: Ledger,
  scope: Pick<Actor, "workspaceId" | "principalId">,
  input: StartInput,
  expires: number,
) {
  if (!scope.principalId) throw new ServiceError("NOT_AUTHORIZED");
  return derive(
    ledger.authorities.secret,
    "approval",
    ledger.deployment.epoch,
    scope.workspaceId,
    scope.principalId,
    input.kind,
    input.rail ?? "x402",
    String(input.deviation ?? false),
    String(expires),
  );
}
export const opening = (ledger: Ledger, id: string, index: number) =>
  derive(ledger.authorities.secret, "ticket", id, String(index));
export function witness(ledger: Ledger, id: string, deviation: boolean) {
  return missionWitness(
    deviation,
    derive(ledger.authorities.secret, "route", id),
    derive(ledger.authorities.secret, "flight", id),
  );
}
export function roster(ledger: Ledger, id: string, records: string[]): PaymentsWitness {
  const tickets = ledger.authorities.recipients.map((to, i) =>
    paymentTicket(id, i, to, opening(ledger, id, i)),
  );
  return {
    policy: "payments",
    tickets,
    records,
    policySalt: derive(ledger.authorities.secret, "roster", id),
  };
}
export function buildPlan(
  ledger: Ledger,
  nonce: string,
  owner: string,
  input: StartInput,
  windows: { work: number; filing: number } = input.kind === "mission"
    ? FLIGHT_WINDOWS
    : { work: TERMS.workSeconds, filing: TERMS.filingSeconds },
) {
  const d = ledger.deployment;
  const id = jobId(d.core, d.sponsor, nonce, passphrase(d.network));
  const flight = input.kind === "mission";
  const route = witness(ledger, id, false);
  const list = roster(ledger, id, []);
  const policyRoot = flight
    ? missionPolicyRoot(route.reference, route.policySalt)
    : paymentPolicyRoot(list.tickets, list.policySalt);
  const plan: JobSpec = {
    nonce,
    owner,
    sponsor: d.sponsor,
    operator: d.payee,
    worker: d.worker,
    source: flight ? "simulator" : "contract",
    policyRoot,
    tickets: flight ? [] : [...list.tickets],
    workSeconds: windows.work,
    filingSeconds: windows.filing,
  };
  return { id, plan, hash: termsHash(id, plan) };
}

export function prepare(ledger: Ledger, actor: Actor, input: StartInput, time: number): Draft {
  if (!actor.principalId || ledger.deployment.network !== "testnet")
    throw new ServiceError("NOT_AUTHORIZED");
  const expires = time + 300;
  const nonce = draftNonce(ledger, actor, input, expires);
  const { hash } = buildPlan(ledger, nonce, actor.principalId, input);
  return {
    intent: { owner: actor.principalId, core: ledger.deployment.core, mandateHash: hash, expires },
    nonce,
    feeCap: feeCap(input.kind).toString(),
    principal: input.kind === "mission" ? "0" : String(TERMS.beneficiary * 4n),
  };
}
export function assertJob(id: string, plan: JobSpec, j: ChainJob) {
  const p = j.plan;
  if (
    j.terms.length !== 32 ||
    asHex(j.terms) !== termsHash(id, plan) ||
    asHex(p.nonce) !== plan.nonce ||
    p.worker !== plan.worker ||
    p.owner !== plan.owner ||
    p.sponsor !== plan.sponsor ||
    p.operator !== plan.operator ||
    p.source !== sourceTag[plan.source] ||
    asField(p.policy) !== plan.policyRoot ||
    p.tickets.length !== plan.tickets.length ||
    p.tickets.some((t, i) => asHex(t) !== plan.tickets[i]) ||
    j.work_end - j.opened !== BigInt(plan.workSeconds) ||
    j.claim_end - j.work_end !== BigInt(plan.filingSeconds)
  ) {
    throw new ServiceError("SOURCE_MISMATCH");
  }
}
export function initial(
  ledger: Ledger,
  id: string,
  plan: JobSpec,
  input: StartInput,
  result: LedgerResult,
): SavedState {
  const { job: j } = result;
  const d = ledger.deployment;
  assertJob(id, plan, j);
  if (j.revision !== 0 || j.closed || j.count !== 0) throw new ServiceError("ALREADY_APPLIED");
  const a = agreement.parse({
    version: 1,
    id,
    kind: input.kind,
    network: d.network,
    epoch: d.epoch,
    core: d.core,
    verifier: d[input.kind].verifier,
    asset: d.asset,
    source: plan.source,
    termsHash: asHex(j.terms),
    policyRoot: plan.policyRoot,
    payee: d.payee,
    sponsor: d.sponsor,
    openedAt: Number(j.opened),
    workEnd: Number(j.work_end),
    claimEnd: Number(j.claim_end),
  });
  const flight = input.kind === "mission";
  return {
    agreement: a,
    reference: (flight ? "BAY-" : "PAY-") + id.slice(0, 6).toUpperCase(),
    stage: "executing",
    owner: plan.owner,
    revision: 0,
    revoked: false,
    receipts: [],
    history: result.effects,
    fees: allocation(feeCap(input.kind)),
    principal: flight ? null : allocation(4n * TERMS.beneficiary),
    evidence: null,
    request: null,
    mission: flight
      ? {
          deviation: input.deviation ?? false,
          endsAt: a.openedAt + FLIGHT_SECONDS,
          lockAt: a.openedAt + EXCEPTION_SECONDS,
          sensorKey: d.sensor,
          dockKey: d.dock,
        }
      : null,
    payment: flight
      ? null
      : {
          rail: input.rail ?? "x402",
          transfers: [],
          steps: [],
          report: null,
          assessment: null,
          denied: null,
          mandate: mandate.parse({
            quantity: 4,
            transferStroops: TERMS.beneficiary.toString(),
            feeStroops: TERMS.commission.toString(),
            maxToolStroops: TERMS.maxTool.toString(),
            expiresAt: a.workEnd,
            ticketCommitments: plan.tickets,
          }),
        },
    internal: { plan, calls: result.history },
  };
}
