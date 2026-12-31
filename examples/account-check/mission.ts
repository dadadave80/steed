// Both Testnet checks use the same pinned mission, original signed requests and close verification.
import { ClientError, type createServiceClient, type Operation, type Run } from "@steed/api/client";
import { asHex, jobId } from "@steed/chain";
import { errors, type FundingApproval, type OwnerAuthorization } from "@steed/db";
import { type DeskState, type Draft, FLIGHT_WINDOWS } from "@steed/engine/desk";
import {
  agreement,
  confirmation,
  type Deployment,
  digest,
  feeCap,
  type Receipt,
  rawDigest,
  receipt,
  TERMS,
} from "@steed/schema";
import { checkReceipt } from "@steed/sdk";
import { confirmedInvocation, type LedgerReader, testnetRpc } from "@steed/sdk/rpc";
import { Address, rpc, xdr } from "@stellar/stellar-sdk";
import { approvalCall, revocationCall, type SteedAccounts } from "../../packages/accounts/src";
import { CheckFailure, check } from "./state";

export type MissionProgress = {
  start?: { key: string; approval: FundingApproval; mandate: string; id: string };
  runId?: string;
  revoke?: { key: string; payload: OwnerAuthorization };
  close?: string;
};

export type Mission = {
  owner: string;
  deployment: Deployment;
  progress: MissionProgress;
  save(): void;
  admission?: {
    beforeStart(): Promise<void>;
    verify(state: DeskState): Promise<void>;
  };
};

type Profile = {
  api: ReturnType<typeof createServiceClient<DeskState, Receipt>>;
  accounts: SteedAccounts;
  allow?(func: xdr.HostFunction): void;
};
export type Server = LedgerReader & Pick<rpc.Server, "getLatestLedger">;
type Options = { wait: (ms: number) => Promise<void>; log: (message: string) => void };

const budget = feeCap("mission").toString();
// A flight signed before the windows were shortened keeps the longer ones.
const windows = [FLIGHT_WINDOWS, { work: TERMS.workSeconds, filing: TERMS.filingSeconds }];

export function confirmed(run: Run<DeskState>, mission: Mission) {
  const { progress, deployment: d } = mission;
  const s = run.state;
  check(
    run.runId === progress.runId &&
      run.kind === "mission" &&
      s &&
      s.owner === mission.owner &&
      s.mission &&
      !s.payment,
    "MISSION",
  );
  const a = agreement.parse(s.agreement);
  check(
    a.kind === "mission" &&
      a.id === progress.start?.id &&
      a.termsHash === progress.start.mandate &&
      a.sponsor === d.sponsor &&
      a.payee === d.payee &&
      a.epoch === d.epoch &&
      a.core === d.core &&
      a.network === "testnet" &&
      a.verifier === d.mission.verifier &&
      a.asset === d.asset &&
      windows.some(
        ({ work, filing }) => a.workEnd - a.openedAt === work && a.claimEnd - a.workEnd === filing,
      ) &&
      s.fees.funded === budget &&
      s.fees.paid === "0" &&
      !s.principal,
    "AGREEMENT",
  );
  return s;
}

export async function approvedMission(p: Profile, mission: Mission, options: Options) {
  const { api, accounts } = p;
  const { progress, deployment: d, save } = mission;
  const owner = mission.owner;
  if (!progress.start) {
    await mission.admission?.beforeStart();
    check(!(await api.runs()).length, "EXISTING_RUN");
    const { intent, nonce, feeCap, principal } = await api.draft<Draft>({ kind: "mission" });
    check(
      intent.owner === owner &&
        intent.core === d.core &&
        digest.safeParse(nonce).success &&
        feeCap === budget &&
        principal === "0" &&
        intent.expires <= Date.now() / 1000 + 305,
      "DRAFT",
    );
    p.allow?.(approvalCall(intent));
    const authorization = await accounts.signIntent(intent);
    progress.start = {
      key: crypto.randomUUID(),
      id: jobId(d.core, d.sponsor, nonce),
      mandate: intent.mandateHash,
      approval: { ...authorization, owner, nonce, expires: intent.expires },
    };
    save();
  }
  if (!progress.runId) {
    const { approval, key } = progress.start;
    const prior = await api.findStart(key);
    // A lost reply can outlive a policy. Only a genuinely new start needs its current pin.
    if (!prior.operation) {
      await mission.admission?.beforeStart();
      options.log("Submitting one sponsored delivery agreement");
    }
    const operation = await resolve(
      p,
      prior.operation ?? (await api.start({ kind: "mission", approval }, key)),
      options,
    );
    progress.runId = operation.runId;
    save();
  }
  const id = progress.runId;
  let s = confirmed(await api.run(id), mission);
  await mission.admission?.verify(s);
  if (!s.revoked) {
    if (!progress.revoke) {
      const intent = { owner, core: d.core, id: progress.start.id };
      p.allow?.(revocationCall(intent));
      progress.revoke = { key: crypto.randomUUID(), payload: await accounts.signRevocation(intent) };
      save();
    }
    options.log("Revoking the mandate with the original owner");
    const { payload, key } = progress.revoke;
    await resolve(p, await api.revoke(id, payload, key), options);
    s = confirmed(await api.run(id), mission);
  }
  check(s.revoked && progress.revoke, "REVOKE");
  return s;
}

async function resolve(p: Profile, op: Operation, { wait }: Options) {
  let current = op;
  for (let i = 0; i < 100; i++) {
    check(current.operationId === op.operationId && current.runId === op.runId, "OPERATION");
    if (current.status === "succeeded") return current;
    if (current.status === "failed") {
      const code = current.error?.code;
      throw new CheckFailure(code && Object.hasOwn(errors, code) ? code : "OPERATION_FAILED");
    }
    await wait(1000);
    if (i % 4 === 3) await p.api.resume(op.runId);
    current = await p.api.operation(op.operationId);
  }
  throw new CheckFailure("PENDING");
}

export async function verifyRevocation(mission: Mission, s: DeskState, server: Server) {
  const { deployment: d, progress } = mission;
  const a = s.agreement;
  const storage = testnetRpc(server, d);
  const approval = s.history.find((h) => h.method === "approve")?.approval;
  const funded = confirmation.parse(s.history.find((h) => h.method === "fund")?.confirmed);
  const revoked = confirmation.parse(s.history.find((h) => h.method === "revoke")?.confirmed);
  check(
    approval &&
      digest.safeParse(approval.hash).success &&
      approval.ledger <= funded.ledger &&
      funded.ledger <= revoked.ledger &&
      revoked.closedAt >= funded.closedAt,
    "ACTIVITY",
  );
  async function checkOwnerCall(hash: string, ledger: number, auth: OwnerAuthorization) {
    const tx = await server.getTransaction(hash);
    check(
      tx.status === rpc.Api.GetTransactionStatus.SUCCESS && tx.txHash === hash && tx.ledger === ledger,
      "TRANSACTION",
    );
    const operation = confirmedInvocation(tx).inner.operations[0];
    check(
      operation?.type === "invokeHostFunction" &&
        operation.func.toXdr("base64") === auth.func &&
        operation.auth?.length === 1 &&
        operation.auth[0]!.toXdr("base64") === auth.auth[0],
      "SIGNED_AUTHORIZATION",
    );
  }
  const temporary = xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: Address.fromString(d.core).toScAddress(),
      key: xdr.ScVal.scvVec([
        xdr.ScVal.scvSymbol("Approval"),
        Address.fromString(mission.owner).toScVal(),
        xdr.ScVal.scvBytes(rawDigest(a.termsHash)),
      ]),
      durability: xdr.ContractDataDurability.temporary,
    }),
  );
  const [job, grant] = await Promise.all([
    storage.readJob(a.id),
    server.getLedgerEntries(temporary),
    checkOwnerCall(approval.hash, approval.ledger, progress.start!.approval),
    checkOwnerCall(revoked.hash, revoked.ledger, progress.revoke!.payload),
  ]);
  check(
    job.revoked &&
      job.revoked_at === BigInt(revoked.closedAt) &&
      job.plan.owner === s.owner &&
      asHex(job.terms) === a.termsHash &&
      job.paid === 0n &&
      job.claim_end === BigInt(a.claimEnd),
    "CHAIN_JOB",
  );
  check(grant.latestLedger >= revoked.ledger && grant.entries.length === 0, "APPROVAL_REMAINS");
  return { approve: approval.hash, fund: funded.hash, revoke: revoked.hash };
}

export async function refund(p: Profile, mission: Mission, options: Options) {
  const { progress } = mission;
  const id = progress.runId!;
  let run = await p.api.run(id);
  if (!run.terminal) {
    // A worker may have raced this close. Wait for its receipt instead of authorizing another job.
    progress.close ??= crypto.randomUUID();
    mission.save();
    try {
      await resolve(p, await p.api.command(id, "close", progress.close), options);
    } catch (error) {
      if (
        !(
          error instanceof ClientError &&
          ["ALREADY_APPLIED", "OPERATION_PENDING"].includes(error.detail.code)
        )
      )
        throw error;
    }
    for (let i = 0; i < 90; i++) {
      run = await p.api.run(id);
      if (run.terminal) break;
      await options.wait(1000);
      if (i % 4 === 3) await p.api.resume(id);
    }
  }
  const s = confirmed(run, mission);
  check(
    run.terminal &&
      s.revoked &&
      s.stage === "returned" &&
      s.receipts.length === 1 &&
      s.fees.refunded === budget &&
      s.fees.held === "0",
    "REFUND",
  );
  return s.receipts[0]!.publicId;
}

export async function verifyRefund(
  api: Profile["api"],
  mission: Mission,
  state: DeskState,
  id: string,
  transactions: Awaited<ReturnType<typeof verifyRevocation>>,
  server: Server,
) {
  const result = receipt.parse(await api.receipt(id));
  check(
    result.publicId === id &&
      result.agreement.id === state.agreement.id &&
      result.action === "close" &&
      result.revision === 1 &&
      result.fees.paid === "0" &&
      result.fees.refunded === budget &&
      result.fees.held === "0" &&
      result.confirmed,
    "RECEIPT",
  );
  const checks = await checkReceipt(result, {
    pin: mission.deployment,
    settlement: testnetRpc(server, mission.deployment).settlement,
  });
  check(
    checks.source === "pinned" &&
      checks.proof === "not-required" &&
      checks.economics === "valid" &&
      checks.ledger === "confirmed" &&
      checks.freshness === "latest",
    "SETTLEMENT",
  );
  return {
    network: "testnet",
    synthetic: true,
    owner: mission.owner,
    revoked: true,
    grantConsumed: true,
    refundedStroops: result.fees.refunded,
    publicId: id,
    transactions: { ...transactions, close: result.confirmed.hash },
    checks,
  };
}
