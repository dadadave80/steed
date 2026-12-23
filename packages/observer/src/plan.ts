import { randomBytes } from "node:crypto";
import {
  type Action,
  asField,
  asHex,
  type ChainJob,
  type JobSpec,
  jobId,
  NATIVE,
  paymentTicket,
  scValue,
  termsHash,
  toInvocation,
} from "@steed/chain";
import { ServiceError, type Store } from "@steed/db";
import { paymentPolicyRoot } from "@steed/prover";
import {
  agreement,
  type Deployment,
  deployment as deploymentSchema,
  sourceTag,
  TERMS,
} from "@steed/schema";
import {
  Account,
  hash,
  Networks,
  Operation,
  type rpc,
  StrKey,
  scValToNative,
  TransactionBuilder,
} from "@stellar/stellar-sdk";

/** Private openings. Do not attach these to a public receipt or disclose them to a planner. */
export interface ObserverPlan {
  id: string;
  funding: Extract<Action, { method: "fund" }>;
  recipients: string[];
  salts: string[];
  policySalt: string;
}
export type ObserverStore = Pick<Store, "epoch" | "network" | "cas">;
export type ReadRpc = Pick<
  rpc.Server,
  "getNetwork" | "getTransaction" | "getLatestLedger" | "simulateTransaction"
>;
export const newSalt = () => randomBytes(32).toString("hex");
export const now = () => Math.floor(Date.now() / 1000);
export function valid(condition: unknown): asserts condition {
  if (!condition) throw new ServiceError("UNTRUSTED_EVIDENCE");
}

export function deployment(input: Deployment, store?: ObserverStore) {
  const d = deploymentSchema.parse(input);
  if (
    d.network !== "testnet" ||
    d.networkId !== asHex(hash(Buffer.from(Networks.TESTNET))) ||
    d.asset !== NATIVE ||
    (store && (store.network !== "testnet" || store.epoch !== d.epoch))
  )
    throw new ServiceError("WRONG_NETWORK");
  valid(
    StrKey.isValidContract(d.core) &&
      StrKey.isValidContract(d.payments.verifier) &&
      StrKey.isValidEd25519PublicKey(d.worker) &&
      new Set([
        d.worker,
        d.sponsor,
        d.payee,
        StrKey.encodeEd25519PublicKey(Buffer.from(d.observer, "hex")),
      ]).size === 4 &&
      d.observer !== d.sensor &&
      d.observer !== d.dock,
  );
  return d;
}

export function validatePlan(d: Deployment, plan: ObserverPlan) {
  const p = plan.funding.plan;
  if (p.source !== "observer") throw new ServiceError("SOURCE_MISMATCH");
  const excluded = new Set([
    d.worker,
    d.sponsor,
    d.payee,
    StrKey.encodeEd25519PublicKey(Buffer.from(d.observer, "hex")),
  ]);
  valid(
    plan.funding.method === "fund" &&
      p.owner === d.sponsor &&
      p.sponsor === d.sponsor &&
      p.operator === d.payee &&
      p.worker === d.worker &&
      plan.id === jobId(d.core, d.sponsor, p.nonce) &&
      plan.recipients.length === 4 &&
      new Set(plan.recipients).size === 4 &&
      plan.salts.length === 4 &&
      new Set(plan.salts).size === 4 &&
      p.tickets.length === 4 &&
      new Set(p.tickets).size === 4 &&
      plan.recipients.every(
        (to, index) =>
          StrKey.isValidEd25519PublicKey(to) &&
          !excluded.has(to) &&
          p.tickets[index] === paymentTicket(plan.id, index, to, plan.salts[index]!),
      ) &&
      paymentPolicyRoot(p.tickets, plan.policySalt) === p.policyRoot,
  );
  return p;
}

export function createObserverPlan(input: Deployment, recipients: readonly string[]): ObserverPlan {
  const d = deployment(input);
  const nonce = newSalt();
  const id = jobId(d.core, d.sponsor, nonce);
  const salts = Array.from({ length: TERMS.count }, newSalt);
  const policySalt = newSalt();
  valid(recipients.length === 4);
  const tickets = recipients.map((to, index) => paymentTicket(id, index, to, salts[index]!));
  const plan: JobSpec = {
    sponsor: d.sponsor,
    owner: d.sponsor,
    operator: d.payee,
    worker: d.worker,
    source: "observer",
    nonce,
    policyRoot: paymentPolicyRoot(tickets, policySalt),
    tickets,
    workSeconds: TERMS.workSeconds,
    filingSeconds: TERMS.filingSeconds,
  };
  const result: ObserverPlan = {
    id,
    funding: { method: "fund", plan },
    recipients: [...recipients],
    salts,
    policySalt,
  };
  validatePlan(d, result);
  return result;
}

export async function checkNetwork(server: ReadRpc) {
  const current = await server.getNetwork();
  if (current.passphrase !== Networks.TESTNET || !(Number(current.protocolVersion) >= 30))
    throw new ServiceError("WRONG_NETWORK");
}

async function read<T>(
  server: ReadRpc,
  d: Deployment,
  action: Extract<Action, { method: "config" }> | { method: "get"; id: string },
) {
  const call = toInvocation(action);
  const tx = new TransactionBuilder(
    new Account(StrKey.encodeEd25519PublicKey(new Uint8Array(32)), "0"),
    {
      networkPassphrase: Networks.TESTNET,
      fee: "100",
    },
  )
    .addOperation(
      Operation.invokeContractFunction({
        contract: d.core,
        function: call.method,
        args: call.args.map(scValue),
      }),
    )
    .setTimeout(30)
    .build();
  const response = await server.simulateTransaction(tx);
  if (
    !("result" in response) ||
    !response.result ||
    ("restorePreamble" in response && response.restorePreamble)
  )
    throw new ServiceError("SERVICE_UNAVAILABLE");
  const { auth, retval } = response.result;
  valid(auth.length === 0);
  return scValToNative(retval) as T;
}

export async function readJob(server: ReadRpc, d: Deployment, plan: ObserverPlan, mixed = false) {
  const p = validatePlan(d, plan);
  await checkNetwork(server);
  const [config, job, ledger] = await Promise.all([
    read<{ asset: string; payments: string; observer: Uint8Array }>(server, d, { method: "config" }),
    read<ChainJob>(server, d, { method: "get", id: plan.id }),
    server.getLatestLedger(),
  ]);
  valid(
    config.asset === NATIVE &&
      config.payments === d.payments.verifier &&
      asHex(config.observer) === d.observer,
  );
  const onChain = job.plan;
  if (onChain.source !== sourceTag.observer) throw new ServiceError("SOURCE_MISMATCH");
  const hash = termsHash(plan.id, p);
  valid(
    asHex(job.terms) === hash &&
      onChain.worker === p.worker &&
      onChain.owner === p.owner &&
      onChain.sponsor === p.sponsor &&
      onChain.operator === p.operator &&
      asHex(onChain.nonce) === p.nonce &&
      asField(onChain.policy) === p.policyRoot &&
      onChain.tickets.length === 4 &&
      onChain.tickets.every((value, index) => asHex(value) === p.tickets[index]) &&
      onChain.work_secs === p.workSeconds &&
      onChain.file_secs === p.filingSeconds &&
      job.work_end - job.opened === BigInt(p.workSeconds) &&
      job.claim_end - job.work_end === BigInt(p.filingSeconds) &&
      Number.isSafeInteger(ledger.sequence) &&
      ledger.sequence > 0 &&
      Number.isSafeInteger(Number(ledger.closeTime)) &&
      Number(ledger.closeTime) >= Number(job.opened) &&
      Number.isSafeInteger(job.revision) &&
      job.revision >= 0 &&
      Number.isSafeInteger(job.count) &&
      job.count >= 0 &&
      job.count <= (mixed ? 5 : 4),
  );
  const terms = agreement.parse({
    version: 1,
    id: plan.id,
    kind: "payments",
    network: d.network,
    epoch: d.epoch,
    core: d.core,
    verifier: d.payments.verifier,
    asset: d.asset,
    source: "observer",
    termsHash: hash,
    policyRoot: p.policyRoot,
    payee: d.payee,
    sponsor: d.sponsor,
    openedAt: Number(job.opened),
    workEnd: Number(job.work_end),
    claimEnd: Number(job.claim_end),
  });
  return { job, terms, ledger };
}
