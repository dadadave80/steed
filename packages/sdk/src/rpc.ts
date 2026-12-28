import { asField, asHex, type ChainJob, type ChainRow, coreABI } from "@steed/chain";
import {
  type Confirmation,
  type Deployment,
  deployment,
  digest,
  type Receipt,
  sourceTag,
  TESTNET,
} from "@steed/schema";
import { rpc, xdr } from "@stellar/stellar-sdk";
import { parseReceipt, type SettlementCheck, trusted } from "./check";
import { invocationEffects, type SettlementAction, verifySettled } from "./effects";
import { LedgerError, requireMatch, testnetPin } from "./pins";
import {
  bytes,
  checkedSnapshot,
  dataKey,
  decode,
  jobKey,
  planFor,
  releaseKeys,
  rowKey,
  symbol,
  typeDef,
} from "./storage";

export {
  assertGatewayFunding,
  confirmedInvocation,
  type FundingGateway,
  gatewayFundingEffects,
  gatewayFundingKeys,
  type InvocationEffects,
  invocationEffects,
  ledgerTimestamp,
  type SettlementAction,
  settlementEvent,
  transferEffect,
  transferIndex,
} from "./effects";
export {
  checkRelease as checkProofRelease,
  LedgerError,
  type LedgerErrorCode,
  PROOF_MANIFEST_SHA256,
  testnetPin,
} from "./pins";

export { planFor } from "./storage";

export type LedgerReader = Pick<rpc.Server, "getNetwork" | "getLedgerEntries" | "getTransaction"> &
  Partial<Pick<rpc.Server, "getEvents">>;
export type ConfirmedSettlement = { confirmed: Confirmation; job: ChainJob; row: ChainRow };

function connection(source: string | LedgerReader): LedgerReader {
  if (typeof source !== "string") return source;
  const url = new URL(source);
  requireMatch(
    url.protocol === "https:" && !url.username && !url.password && !url.hash,
    "INVALID_INPUT",
  );
  return new rpc.Server(url.href, { allowHttp: false, timeout: 12_000 });
}

async function read<T>(request: () => Promise<T>): Promise<T> {
  try {
    return await request();
  } catch {
    // Do not return provider URLs, headers or request payloads in public error messages.
    throw new LedgerError("RPC_UNAVAILABLE");
  }
}
function validId(id: string) {
  requireMatch(digest.safeParse(id).success, "INVALID_INPUT");
}
function validRevision(revision: number) {
  requireMatch(Number.isSafeInteger(revision) && revision >= 1 && revision <= 5, "INVALID_INPUT");
}

function checkHead(head: ChainJob, settled: ChainJob) {
  requireMatch(
    head.revision >= settled.revision &&
      asHex(head.terms) === asHex(settled.terms) &&
      head.opened === settled.opened &&
      head.paid >= settled.paid &&
      head.count >= settled.count &&
      (head.mask & settled.mask) === settled.mask &&
      head.observed >= settled.observed &&
      (!settled.revoked || head.revoked) &&
      (!settled.closed || (head.revision === settled.revision && head.count === settled.count)),
  );
  // Evidence can grow after a partial settlement without another receipt being issued yet.
  if (head.count === settled.count)
    requireMatch(
      asHex(head.root) === asHex(settled.root) && asHex(head.attestation) === asHex(settled.attestation),
    );
  if (head.revision === settled.revision) {
    requireMatch(
      head.paid === settled.paid && head.returned === settled.returned && head.closed === settled.closed,
    );
  } else requireMatch(head.paid > settled.paid || head.returned > 0n);
}

function compareReceipt(r: Receipt, { row, job }: Pick<ConfirmedSettlement, "row" | "job">) {
  const { agreement: a, principal } = r;
  requireMatch(
    job.plan.source === sourceTag[a.source] &&
      asHex(job.terms) === a.termsHash &&
      asField(job.plan.policy) === a.policyRoot &&
      job.opened === BigInt(a.openedAt) &&
      job.work_end === BigInt(a.workEnd) &&
      job.claim_end === BigInt(a.claimEnd) &&
      row.at === BigInt(r.settledAt) &&
      row.revision === r.revision &&
      asHex(row.context) === r.context &&
      row.outcome === (r.outcome ?? 0) &&
      row.delta === BigInt(r.delta) &&
      row.paid === BigInt(r.fees.paid) &&
      row.refunded === BigInt(r.fees.refunded) &&
      row.closed === (r.fees.held === "0") &&
      row.principal === BigInt(principal?.paid ?? 0) &&
      row.principal_back === BigInt(principal?.refunded ?? 0),
  );
  if (r.evidence) {
    requireMatch(row.count === r.evidence.count && asField(row.root) === r.evidence.root);
  }
}

/** A read-only RPC client. The caller selects the endpoint and supplies a trusted deployment
 * independently. No receipt field can select a server, code release, account or signer. */
export function testnetRpc(source: string | LedgerReader, deploymentPin: Deployment) {
  const pin = testnetPin(deploymentPin);
  const server = connection(source);
  const network = async () => {
    const { passphrase } = await read(() => server.getNetwork());
    requireMatch(passphrase === TESTNET, "WRONG_NETWORK");
  };
  const snapshot = async (...slots: xdr.ScVal[]) => {
    const keys = [...releaseKeys(pin), ...slots.map((slot) => dataKey(pin.core, slot))];
    const response = await read(() => server.getLedgerEntries(...keys));
    return checkedSnapshot(response, keys, pin);
  };
  const verifyDeployment = async (): Promise<void> => {
    await network();
    await snapshot();
  };
  const loadJob = (id: string, state: Awaited<ReturnType<typeof snapshot>>) => {
    const j = decode<ChainJob>(state.read(jobKey(id)), "Job");
    planFor(pin, id, j);
    return j;
  };
  const readJob = async (id: string, minimumLedger = 0): Promise<ChainJob> => {
    validId(id);
    requireMatch(Number.isSafeInteger(minimumLedger) && minimumLedger >= 0, "INVALID_INPUT");
    await network();
    const state = await snapshot(jobKey(id));
    requireMatch(state.latestLedger >= minimumLedger, "HISTORY_UNAVAILABLE");
    return loadJob(id, state);
  };
  const readReceipt = async (id: string, revision: number): Promise<ChainRow> => {
    validId(id);
    validRevision(revision);
    await network();
    const key = rowKey(id, revision);
    const state = await snapshot(jobKey(id), key);
    const row = decode<ChainRow>(state.read(key), "ResultRow");
    const head = loadJob(id, state);
    requireMatch(row.revision === revision && head.revision >= revision);
    return row;
  };
  const lookup = async (hash: string) => {
    validId(hash);
    await network();
    const tx = await read(() => server.getTransaction(hash));
    requireMatch(tx.txHash === hash);
    return tx;
  };
  const confirmSettlement = async (
    hash: string,
    action: SettlementAction,
  ): Promise<ConfirmedSettlement> => {
    validId(action.id);
    return confirmTransaction(await lookup(hash), action);
  };
  const confirmTransaction = async (
    tx: rpc.Api.GetTransactionResponse,
    action: SettlementAction,
  ): Promise<ConfirmedSettlement> => {
    const effects = invocationEffects(tx, pin, action);
    // Read the revision returned by this exact invocation, including permissionless closes.
    const { revision } = decode<ChainRow>(effects.returnValue, "ResultRow");
    validRevision(revision);
    const key = rowKey(action.id, revision);
    const state = await snapshot(jobKey(action.id), key);
    requireMatch(state.latestLedger >= effects.ledger, "HISTORY_UNAVAILABLE");
    const row = decode<ChainRow>(state.read(key), "ResultRow");
    const job = loadJob(action.id, state);
    const { job: settled, confirmed } = verifySettled(effects, pin, action, row);
    checkHead(job, settled);
    // The final refund leaves no mutable agreement state behind.
    if (action.method === "close")
      requireMatch(coreABI.nativeToScVal(settled, typeDef("Job")).equals(state.read(jobKey(action.id))));
    return { job, row, confirmed };
  };
  // A permissionless refund may precede our own worker. The immutable receipt's
  // creation ledger narrows discovery to one ledger. The index supplies a candidate
  // hash only. Require the full committed operation and exact same stored result.
  const findClose = async (id: string, revision: number): Promise<ConfirmedSettlement> => {
    validId(id);
    validRevision(revision);
    await network();
    const key = rowKey(id, revision);
    const state = await snapshot(jobKey(id), key);
    const job = loadJob(id, state);
    const stored = state.read(key);
    const row = decode<ChainRow>(stored, "ResultRow");
    requireMatch(
      job.closed &&
        job.returned > 0n &&
        job.revision === revision &&
        row.closed &&
        row.revision === revision &&
        row.refunded === job.returned &&
        row.delta === 0n,
    );
    const ledger = state.modified(key);
    requireMatch(
      server.getEvents &&
        ledger !== undefined &&
        Number.isSafeInteger(ledger) &&
        ledger > 0 &&
        ledger < 0xffff_ffff,
      "HISTORY_UNAVAILABLE",
    );
    const topics = [symbol("settled"), bytes(id), xdr.ScVal.scvU32(revision)];
    const page = await read(() =>
      server.getEvents!({
        startLedger: ledger,
        endLedger: ledger + 1,
        filters: [
          { type: "contract", contractIds: [pin.core], topics: [topics.map((t) => t.toXdr("base64"))] },
        ],
        limit: 2,
      }),
    );
    const [event] = page.events;
    requireMatch(
      page.latestLedger >= ledger && page.oldestLedger <= ledger && event,
      "HISTORY_UNAVAILABLE",
    );
    const expected = xdr.ScVal.scvMap([new xdr.ScMapEntry({ key: symbol("row"), val: stored })]);
    requireMatch(
      page.events.length === 1 &&
        event.ledger === ledger &&
        event.type === "contract" &&
        event.contractId?.contractId() === pin.core &&
        event.inSuccessfulContractCall !== false &&
        event.topic.length === topics.length &&
        topics.every((t, i) => event.topic[i]?.equals(t)) &&
        event.value.equals(expected) &&
        digest.safeParse(event.txHash).success,
    );
    const result = await confirmSettlement(event.txHash, { method: "close", id });
    requireMatch(
      result.confirmed.ledger === ledger &&
        result.confirmed.closedAt === Number(row.at) &&
        coreABI.nativeToScVal(result.row, typeDef("ResultRow")).equals(stored) &&
        coreABI.nativeToScVal(result.job, typeDef("Job")).equals(state.read(jobKey(id))),
    );
    return result;
  };
  // The contract writes each row once and keeps it after the RPC drops the transaction. The row
  // cannot name the hash or event that wrote it.
  const matchRecord = async (
    r: Receipt,
    ledger: number,
    history: rpc.Api.GetMissingTransactionResponse,
  ) => {
    const { id } = r.agreement;
    const key = rowKey(id, r.revision);
    const state = await snapshot(jobKey(id), key);
    const row = decode<ChainRow>(state.read(key), "ResultRow");
    const job = loadJob(id, state);
    const { revision, paid, refunded: returned, closed, count, root } = row;
    checkHead(job, { ...job, revision, paid, returned, closed, count, root });
    compareReceipt(r, { row, job });
    const written = state.modified(key);
    // Extending a row's lifetime keeps this ledger. Restoring an evicted row replaces it, no sooner
    // than the 180,000 ledgers for which the contract keeps a new row live. The RPC's own pace dates
    // the first write from row.at. A much later ledger is a restore, which cannot show the original.
    const { latestLedger, oldestLedger } = history;
    const end = Number(history.latestLedgerCloseTime);
    const pace = (end - Number(history.oldestLedgerCloseTime)) / (latestLedger - oldestLedger);
    const first = latestLedger - (end - Number(row.at)) / pace;
    requireMatch(pace > 0 && written !== undefined && written < first + 90_000, "HISTORY_UNAVAILABLE");
    requireMatch(written === ledger);
    return job.revision;
  };
  const settlement: SettlementCheck = async (input, expected) => {
    try {
      const r = parseReceipt(input);
      requireMatch(
        JSON.stringify(deployment.parse(expected)) === JSON.stringify(pin) &&
          trusted(r, pin) &&
          r.confirmed,
      );
      const id = r.agreement.id;
      const action: SettlementAction =
        r.action === "close"
          ? { method: "close", id }
          : { method: "claim", id, prior: r.revision - 1, bundle: r.proof! };
      const { hash, ledger, eventIndex, closedAt } = r.confirmed;
      const tx = await lookup(hash);
      if (tx.status === rpc.Api.GetTransactionStatus.NOT_FOUND) {
        const latest = await matchRecord(r, ledger, tx);
        // An RPC that still covers this ledger should know the hash.
        requireMatch(tx.oldestLedger > ledger, "HISTORY_UNAVAILABLE");
        return { result: "recorded", latest };
      }
      const { confirmed, row, job } = await confirmTransaction(tx, action);
      requireMatch(
        hash === confirmed.hash &&
          ledger === confirmed.ledger &&
          eventIndex === confirmed.eventIndex &&
          closedAt === confirmed.closedAt,
      );
      compareReceipt(r, { row, job });
      return { result: "confirmed", latest: job.revision };
    } catch (error) {
      if (
        error instanceof LedgerError &&
        (error.code === "HISTORY_UNAVAILABLE" || error.code === "RPC_UNAVAILABLE")
      )
        return { result: "unavailable" };
      return { result: "mismatch" };
    }
  };
  return { verifyDeployment, readJob, readReceipt, confirmSettlement, findClose, settlement };
}
