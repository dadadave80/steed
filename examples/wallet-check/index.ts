// Prepare one isolated synthetic address first, fund it separately, then run the check.
// Repeating the same invocation recovers the same approved mission and its closing receipt.
import { ClientError, type Operation, type Run } from "@steed/api/client";
import { asHex, jobId } from "@steed/chain";
import { errors, type OwnerAuthorization } from "@steed/db";
import type { DeskState, Draft, NetworkStatus } from "@steed/engine/desk";
import {
  agreement,
  confirmation,
  deployment,
  digest,
  feeCap,
  rawDigest,
  receipt,
  TERMS,
} from "@steed/schema";
import { checkReceipt, ReceiptError } from "@steed/sdk";
import {
  confirmedInvocation,
  LedgerError,
  type LedgerReader,
  ledgerTimestamp,
  testnetRpc,
} from "@steed/sdk/rpc";
import { Address, rpc, xdr } from "@stellar/stellar-sdk";
import { AccountError, approvalCall, revocationCall } from "../../packages/accounts/src";
import {
  defaultDirectory,
  deploymentPin,
  ProvisionError,
  testnetServer,
} from "../../packages/provision/src";
import { requireNetwork } from "../../packages/provision/src/health";
import { API, CheckFailure, check, ORIGIN } from "../account-check/state";
import { type Profile, profile, type Transport } from "./profile";
import { type Wallet, withWallet } from "./state";

type Server = LedgerReader & Pick<rpc.Server, "getLatestLedger" | "getAccount">;
type Options = {
  directory: string;
  server: Server;
  send: Transport;
  wait: (ms: number) => Promise<void>;
  log: (message: string) => void;
};
const budget = feeCap("mission").toString();

function confirmed(run: Run<DeskState>, wallet: Wallet) {
  const { progress, deployment: d } = wallet;
  const s = run.state;
  check(
    run.runId === progress.runId &&
      run.kind === "mission" &&
      s &&
      s.owner === wallet.key.publicKey() &&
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
      a.workEnd - a.openedAt === TERMS.workSeconds &&
      a.claimEnd - a.workEnd === TERMS.filingSeconds &&
      s.fees.funded === budget &&
      s.fees.paid === "0" &&
      !s.principal,
    "AGREEMENT",
  );
  return s;
}

async function approvedMission(p: Profile, wallet: Wallet, options: Options) {
  const { api, accounts } = p;
  const { progress, deployment: d, save } = wallet;
  const owner = wallet.key.publicKey();
  if (!progress.start) {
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
    p.allow(approvalCall(intent));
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
    options.log("Submitting one sponsored delivery agreement");
    const { approval, key } = progress.start;
    const prior = await api.findStart(key);
    const operation = await resolve(
      p,
      prior.operation ?? (await api.start({ kind: "mission", approval }, key)),
      options,
    );
    progress.runId = operation.runId;
    save();
  }
  const id = progress.runId;
  let s = confirmed(await api.run(id), wallet);
  if (!s.revoked) {
    if (!progress.revoke) {
      const intent = { owner, core: d.core, id: progress.start.id };
      p.allow(revocationCall(intent));
      progress.revoke = { key: crypto.randomUUID(), payload: await accounts.signRevocation(intent) };
      save();
    }
    options.log("Revoking the mandate with the external owner");
    const { payload, key } = progress.revoke;
    await resolve(p, await api.revoke(id, payload, key), options);
    s = confirmed(await api.run(id), wallet);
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

async function verifyRevocation(wallet: Wallet, s: DeskState, server: Server) {
  const { deployment: d, progress } = wallet;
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
        Address.fromString(wallet.key.publicKey()).toScVal(),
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

async function refund(p: Profile, wallet: Wallet, options: Options) {
  const { progress } = wallet;
  const id = progress.runId!;
  let run = await p.api.run(id);
  if (!run.terminal) {
    // A worker may have raced this close. Wait for its receipt instead of authorizing another job.
    progress.close ??= crypto.randomUUID();
    wallet.save();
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
  const s = confirmed(run, wallet);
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

async function checkMission(wallet: Wallet, options: Options) {
  const { server, send, wait, log } = options;
  const { deployment: d, key } = wallet;
  const owner = key.publicKey();
  const connect = () => profile(wallet, send, async () => (await server.getLatestLedger()).sequence);
  const first = connect();
  const network = await first.api.network<NetworkStatus>();
  check(
    network.network === "testnet" &&
      network.epoch === d.epoch &&
      network.core === d.core &&
      !network.paused &&
      network.wallet === true,
    "TESTNET_DISABLED",
  );
  const live = await send(`${API}/public/deployments/current`, {
    method: "GET",
    headers: { Origin: ORIGIN },
    redirect: "error",
    signal: AbortSignal.timeout(15000),
  });
  check(
    live.ok && !live.redirected && deploymentPin(deployment.parse(await live.json())) === wallet.pin,
    "PIN",
  );
  await requireNetwork(server);
  const rpc = testnetRpc(server, d);
  await rpc.verifyDeployment();
  const account = await server.getAccount(owner).catch(() => null);
  check(account?.accountId() === owner, "OWNER_ACCOUNT_UNAVAILABLE");
  let state: DeskState;
  try {
    await first.login();
    state = await approvedMission(first, wallet, options);
  } finally {
    await first.logout();
  }
  const transactions = await verifyRevocation(wallet, state, server);
  const deadline = state.agreement.claimEnd;
  log(
    `Owner disconnected. Revocation confirmed and grant consumed. Refund due ${new Date(deadline * 1_000).toISOString()}`,
  );
  // The mission simulator and the wallet are disconnected. Only a closed ledger can authorize the refund.
  let closed = ledgerTimestamp((await server.getLatestLedger()).closeTime);
  check(deadline - closed <= TERMS.workSeconds + TERMS.filingSeconds + 60, "CLOCK");
  if (closed < deadline) await wait((deadline - closed + 1) * 1000);
  for (let i = 0; i < 30 && closed < deadline; i++) {
    closed = ledgerTimestamp((await server.getLatestLedger()).closeTime);
    if (closed < deadline) await wait(2000);
  }
  check(closed >= deadline, "LEDGER_BEHIND");
  const second = connect();
  let id: string;
  try {
    await second.login();
    id = await refund(second, wallet, options);
  } finally {
    await second.logout();
  }
  const result = receipt.parse(await second.api.receipt(id));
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
  const checks = await checkReceipt(result, { pin: d, settlement: rpc.settlement });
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
    owner,
    revoked: true,
    grantConsumed: true,
    refundedStroops: result.fees.refunded,
    publicId: id,
    transactions: { ...transactions, close: result.confirmed.hash },
    checks,
  };
}

export async function run(args: string[], options?: Options) {
  const prepare = args[0] === "--prepare-synthetic-wallet";
  check(args.length === 1 && (prepare || args[0] === "--confirm-testnet-writes"), "CONFIRM");
  return withWallet(options?.directory ?? defaultDirectory(), prepare, async (wallet) => {
    if (prepare) return wallet.key.publicKey();
    return checkMission(
      wallet,
      options ?? {
        directory: defaultDirectory(),
        server: testnetServer(),
        send: (url, init) => fetch(url, { ...init, proxy: false, verbose: false }),
        wait: (ms) => Bun.sleep(ms),
        log: (line) => process.stderr.write(`${line}\n`),
      },
    );
  });
}

function reason(error: unknown) {
  if (error instanceof CheckFailure) return error.message;
  if (error instanceof ClientError && Object.hasOwn(errors, error.detail.code)) return error.detail.code;
  if (
    error instanceof AccountError ||
    error instanceof ProvisionError ||
    error instanceof ReceiptError ||
    error instanceof LedgerError
  )
    return error.code;
  return "UNAVAILABLE";
}
if (import.meta.main) {
  try {
    const result = await run(Bun.argv.slice(2));
    process.stdout.write(`${typeof result === "string" ? result : JSON.stringify(result, null, 2)}\n`);
  } catch (error) {
    const code = reason(error);
    process.stderr.write(
      code === "CONFIRM"
        ? "Choose --prepare-synthetic-wallet or --confirm-testnet-writes.\n"
        : `Synthetic wallet check stopped (${code}).\n`,
    );
    process.exitCode = 1;
  }
}
