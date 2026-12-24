// SPDX-License-Identifier: Apache-2.0
import {
  type Action,
  asField,
  asHex,
  type ChainJob,
  type JobSpec,
  scValue,
  toInvocation,
} from "@steed/chain";
import {
  type Deployment,
  digest,
  entitlement,
  sourceTag,
  TERMS,
  TESTNET,
  XLM,
  xlm,
} from "@steed/schema";
import {
  Account,
  BASE_FEE,
  Contract,
  Operation,
  rpc,
  StrKey,
  type Transaction,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import { ActionError, agreementActions } from "./actions";
import { DispatchPending } from "./dispatch";
import { limit, verifyWalletBody } from "./dispatch-wallet";
import { checkResult, checkWorkEffects } from "./dispatch-work-effects";
import { ledgerTimestamp } from "./effects";
import { LedgerError, requireMatch, testnetPin } from "./pins";
import { checkedSnapshot, dataKey, decode, jobKey, planFor, releaseKeys } from "./storage";

export { type JobSpec, jobId, paymentTicket } from "@steed/chain";
export type { ProofBundle } from "@steed/schema";
export { DispatchPending };

export type WorkAction = Extract<Action, { method: "pay_once" | "claim" }>;
export type WorkStatus = Readonly<{
  id: string;
  core: string;
  plan: JobSpec;
  termsHash: string;
  ledger: number;
  ledgerTime: number;
  openedAt: number;
  workEnd: number;
  claimEnd: number;
  revision: number;
  count: number;
  /** Ticket membership only. The contract does not store an ordered list. */
  mask: number;
  /** Decimal field element. Verify the exact ordered witness against it before proving. */
  root: string;
  revoked: boolean;
  closed: boolean;
  context: string | null;
  paid: string;
  returned: string;
}>;
export type PreparedWork = Readonly<{
  id: string;
  method: WorkAction["method"];
  signer: string;
  hash: string;
  xdr: string;
  summary: string;
  expiresAt: number;
  feeStroops: string;
}>;
export type WorkServer = Pick<
  rpc.Server,
  | "getNetwork"
  | "getLatestLedger"
  | "getLedgerEntries"
  | "getAccount"
  | "simulateTransaction"
  | "sendTransaction"
  | "getTransaction"
>;

const messages = {
  INVALID_INPUT: "Check the Testnet budget address, agreement and requested action.",
  NOT_WORKER: "Connect the worker wallet named in the funded agreement.",
  STALE: "The agreement or signing account changed. Refresh and review the action again.",
  EXPIRED: "The approval window ended. Refresh the agreement before continuing.",
  FEE_LIMIT: "The quoted network fee exceeds the 1 XLM Testnet limit.",
  SIGNATURE: "The signed transaction differs from the reviewed Testnet action.",
  USED: "This approval is no longer active. Check its transaction hash.",
  SIMULATION: "Stellar could not simulate the exact action. Check the agreement and wallet balance.",
  REJECTED: "Stellar rejected the transaction. Check the agreement before retrying.",
  UNAVAILABLE: "Stellar Testnet is unavailable. Check the ledger again later.",
} as const;

export class WorkError extends Error {
  constructor(readonly code: keyof typeof messages) {
    super(messages[code]);
    this.name = "WorkError";
  }
}
function check(condition: unknown, code: keyof typeof messages = "INVALID_INPUT"): asserts condition {
  if (!condition) throw new WorkError(code);
}
async function request<T>(send: () => Promise<T>) {
  try {
    return await send();
  } catch {
    throw new WorkError("UNAVAILABLE");
  }
}
const now = () => Math.floor(Date.now() / 1000);

function operation(core: string, action: WorkAction) {
  const call = toInvocation(action);
  const { body } = new Contract(core).call(call.method, ...call.args.map(scValue));
  requireMatch(body.type === "invokeHostFunction");
  const func = body.invokeHostFunctionOp.hostFunction;
  requireMatch(func.type === "hostFunctionTypeInvokeContract");
  const auth: xdr.SorobanAuthorizationEntry[] = [];
  if (action.method === "pay_once") {
    auth.push(
      new xdr.SorobanAuthorizationEntry({
        credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
        rootInvocation: new xdr.SorobanAuthorizedInvocation({
          function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
            func.invokeContract,
          ),
          subInvocations: [],
        }),
      }),
    );
  }
  return { op: Operation.invokeHostFunction({ func, auth }), auth };
}

type Review = {
  tx: Transaction;
  action: WorkAction;
  wire: string;
  ledger: number;
  ledgerTime: number;
  simulated: string;
  used: boolean;
};

/** Caller supplies a trusted budget independently of the job. The original
 * grant can expire or be replaced without blocking already funded work. */
export function budgetWork(
  deployment: Deployment,
  trustedBudgetAddress: string,
  server: WorkServer = new rpc.Server("https://soroban-testnet.stellar.org", {
    allowHttp: false,
    timeout: 12000,
  }),
) {
  const release = testnetPin(deployment);
  const budget = trustedBudgetAddress;
  check(
    StrKey.isValidContract(budget) &&
      ![release.core, release.asset, release.mission.verifier, release.payments.verifier].includes(
        budget,
      ),
  );
  const reviews = new WeakMap<PreparedWork, Review>();

  async function inspect(id: string) {
    check(digest.safeParse(id).success);
    const network = await request(() => server.getNetwork());
    requireMatch(network.passphrase === TESTNET, "WRONG_NETWORK");
    const slot = jobKey(id);
    const keys = [...releaseKeys(release), dataKey(release.core, slot)];
    const snapshot = checkedSnapshot(
      await request(() => server.getLedgerEntries(...keys)),
      keys,
      release,
    );
    const ledger = snapshot.latestLedger;
    const latest = await request(() => server.getLatestLedger());
    const ledgerTime = ledgerTimestamp(latest.closeTime);
    check(
      Number.isSafeInteger(latest.sequence) &&
        latest.sequence >= ledger &&
        latest.sequence <= ledger + 2,
      "STALE",
    );
    const wire = snapshot.read(slot);
    const job = decode<ChainJob>(wire, "Job");
    const p = job.plan;
    requireMatch(
      p.sponsor === budget &&
        p.owner === budget &&
        p.source === sourceTag.contract &&
        StrKey.isValidEd25519PublicKey(p.worker) &&
        ![budget, release.core, release.asset].includes(p.operator),
    );
    const pin = testnetPin({ ...release, sponsor: budget, worker: p.worker, payee: p.operator });
    const plan = planFor(pin, id, job);
    const state = agreementActions(pin, plan).at(job, ledgerTime);
    const { openedAt, workEnd, claimEnd, termsHash } = state.agreement;
    const status: WorkStatus = Object.freeze({
      id,
      core: pin.core,
      plan,
      termsHash,
      ledger,
      ledgerTime,
      openedAt,
      workEnd,
      claimEnd,
      count: job.count,
      mask: job.mask,
      revision: job.revision,
      root: asField(job.root),
      revoked: job.revoked,
      closed: job.closed,
      context: state.context,
      paid: String(job.paid),
      returned: String(job.returned),
    });
    return { status, job, pin, state, wire: wire.toXdr("base64") };
  }

  async function read(id: string): Promise<WorkStatus> {
    return (await inspect(id)).status;
  }

  async function prepare(signer: string, input: WorkAction): Promise<PreparedWork> {
    check(StrKey.isValidEd25519PublicKey(signer));
    const copy = structuredClone(input);
    check(copy && (copy.method === "pay_once" || copy.method === "claim"));
    check(
      Object.keys(copy).sort().join() ===
        (copy.method === "pay_once" ? "id,index,method,salt,to" : "bundle,id,method,prior"),
    );
    const { status, job, state, wire } = await inspect(copy.id);
    const { id, ledger, ledgerTime, plan, claimEnd, workEnd } = status;
    let action: WorkAction;
    let summary: string;
    if (copy.method === "pay_once") {
      check(signer === plan.worker, "NOT_WORKER");
      action = state.payOnce(copy.index, copy.to, copy.salt);
      summary = `Pay stipend ${copy.index + 1} of 4. Transfer ${xlm(TERMS.beneficiary)} XLM from the agreement to ${copy.to}.`;
    } else {
      if (copy.prior !== job.revision) throw new ActionError("STALE_REVISION");
      action = state.claim(copy.bundle);
      const delta = entitlement("payments", Number(action.bundle.publicSignals[0])) - job.paid;
      summary = `Release ${xlm(delta)} XLM in earned fees to ${plan.operator}. This wallet pays only the network fee.`;
    }
    const expiresAt = Math.min(
      ledgerTime + limit,
      (action.method === "pay_once" ? workEnd : claimEnd) - 1,
    );
    check(ledgerTime <= now() + 10 && expiresAt > now() && expiresAt > ledgerTime, "EXPIRED");
    const account = await request(() => server.getAccount(signer));
    check(account.accountId() === signer, "STALE");
    const { op, auth } = operation(status.core, action);
    const raw = new TransactionBuilder(new Account(signer, account.sequenceNumber()), {
      networkPassphrase: TESTNET,
      fee: BASE_FEE,
      timebounds: { minTime: 0, maxTime: expiresAt },
    })
      .addOperation(op)
      .build();
    // Supply the entire source-account authorization tree ourselves. Never
    // approve a recipient or nested authorization suggested by an RPC.
    const sim = await request(() => server.simulateTransaction(raw, undefined, "enforce"));
    check(
      rpc.Api.isSimulationSuccess(sim) &&
        !rpc.Api.isSimulationRestore(sim) &&
        sim.result &&
        Number.isSafeInteger(sim.latestLedger) &&
        sim.latestLedger >= ledger &&
        (!sim.result.auth.length ||
          (sim.result.auth.length === auth.length &&
            sim.result.auth.every((entry, i) => entry.equals(auth[i]!)))),
      "SIMULATION",
    );
    checkResult(action, job, status.context, sim.result.retval, ledgerTime, expiresAt);
    const resource = sim.transactionData.build().resourceFee;
    const fee = resource + BigInt(BASE_FEE);
    check(resource >= 0n && String(resource) === sim.minResourceFee && fee <= XLM, "FEE_LIMIT");
    const tx = rpc.assembleTransaction(raw, sim).build();
    const envelope = tx.toEnvelope();
    requireMatch(
      tx.networkPassphrase === TESTNET &&
        tx.source === signer &&
        tx.sequence === raw.sequence &&
        tx.memo.type === "none" &&
        tx.signatures.length === 0 &&
        tx.timeBounds?.minTime === "0" &&
        tx.timeBounds.maxTime === String(expiresAt) &&
        BigInt(tx.fee) === fee &&
        envelope.type === "envelopeTypeTx" &&
        envelope.value.tx.cond.type === "precondTime" &&
        envelope.value.tx.ext.type === "sorobanData" &&
        envelope.value.tx.ext.value.resourceFee === resource &&
        envelope.value.tx.operations.length === 1 &&
        envelope.value.tx.operations[0]?.equals(op),
    );
    check(expiresAt > now(), "EXPIRED");
    const prepared = Object.freeze({
      id,
      method: action.method,
      signer,
      summary,
      expiresAt,
      feeStroops: tx.fee,
      hash: asHex(tx.hash()),
      xdr: tx.toXdr(),
    });
    reviews.set(prepared, {
      action,
      tx,
      wire,
      ledger,
      ledgerTime,
      simulated: sim.result.retval.toXdr("hex"),
      used: false,
    });
    return prepared;
  }

  function signed(prepared: PreparedWork, signedXdr: string) {
    const review = reviews.get(prepared);
    check(review && !review.used, "USED");
    check(prepared.expiresAt > now(), "EXPIRED");
    check(typeof signedXdr === "string" && signedXdr.length <= 65536, "SIGNATURE");
    try {
      return { review, tx: verifyWalletBody(review.tx, prepared, signedXdr) };
    } catch {
      throw new WorkError("SIGNATURE");
    }
  }
  function checkSigned(prepared: PreparedWork, signedXdr: string) {
    return asHex(signed(prepared, signedXdr).tx.hash());
  }
  async function submit(prepared: PreparedWork, signedXdr: string): Promise<string> {
    const { review, tx } = signed(prepared, signedXdr);
    review.used = true;
    const { id, hash, signer, expiresAt } = prepared;
    const { pin, job, status, wire } = await inspect(id);
    check(
      status.ledger >= review.ledger && status.ledgerTime >= review.ledgerTime && wire === review.wire,
      "STALE",
    );
    const account = await request(() => server.getAccount(signer));
    check(
      account.accountId() === signer && BigInt(account.sequenceNumber()) + 1n === BigInt(tx.sequence),
      "STALE",
    );
    check(expiresAt > now() && expiresAt > status.ledgerTime, "EXPIRED");
    try {
      const sent = await server.sendTransaction(tx);
      if (sent.hash !== hash) throw new DispatchPending(hash);
      if (sent.status === "ERROR") throw new WorkError("REJECTED");
      if (sent.status !== "PENDING" && sent.status !== "DUPLICATE") throw new DispatchPending(hash);
      for (let i = 0; i < 20; i++) {
        const result = await server.getTransaction(hash);
        // An unindexed transaction is still pending. Some RPCs omit the
        // hash on this response. Only a matching final result can settle it.
        if (result.status === rpc.Api.GetTransactionStatus.NOT_FOUND) {
          if (i < 19) await new Promise((resolve) => setTimeout(resolve, 1500));
          continue;
        }
        if (result.txHash !== hash) throw new DispatchPending(hash);
        if (result.status === rpc.Api.GetTransactionStatus.FAILED) throw new WorkError("REJECTED");
        if (result.status === rpc.Api.GetTransactionStatus.SUCCESS) {
          const closedAt = ledgerTimestamp(result.createdAt);
          requireMatch(
            result.ledger >= status.ledger && closedAt >= status.ledgerTime && closedAt <= expiresAt,
          );
          checkWorkEffects(result, signedXdr, pin, review.action, job, review.simulated);
          return hash;
        }
      }
      throw new DispatchPending(hash);
    } catch (error) {
      if (error instanceof WorkError || error instanceof LedgerError) throw error;
      throw new DispatchPending(hash);
    }
  }
  return { read, prepare, checkSigned, submit };
}
