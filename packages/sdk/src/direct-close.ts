// SPDX-License-Identifier: Apache-2.0
import { asHex, type ChainJob, type ChainRow, coreABI } from "@steed/chain";
import {
  claimContext,
  type Deployment,
  digest,
  noEvidence,
  rawDigest,
  type Source,
  TESTNET,
  xlm,
} from "@steed/schema";
import {
  Account,
  BASE_FEE,
  Contract,
  Keypair,
  rpc,
  StrKey,
  Transaction,
  TransactionBuilder,
} from "@stellar/stellar-sdk";
import { agreementActions } from "./actions";
import { ledgerTimestamp } from "./effects";
import { LedgerError, requireMatch, testnetPin } from "./pins";
import { type ConfirmedSettlement, type LedgerReader, testnetRpc } from "./rpc";
import {
  bytes,
  checkedSnapshot,
  dataKey,
  decode,
  jobKey,
  planFor,
  releaseKeys,
  typeDef,
} from "./storage";

export type DirectCloseServer = LedgerReader &
  Pick<rpc.Server, "getLatestLedger" | "getAccount" | "simulateTransaction" | "sendTransaction">;

export type DirectCloseStatus = Readonly<{
  id: string;
  core: string;
  sponsor: string;
  source: Source;
  ledger: number;
  ledgerTime: number;
  claimEnd: number;
  revision: number;
  closed: boolean;
  ready: boolean;
  feeRefund: string;
  principalRefund: string;
  totalRefund: string;
}>;

export type PreparedClose = DirectCloseStatus &
  Readonly<{
    signer: string;
    hash: string;
    xdr: string;
    feeStroops: string;
    expiresAt: number;
    summary: string;
  }>;

const messages = {
  INVALID_INPUT: "Use a valid agreement ID and a Stellar Testnet account.",
  TOO_EARLY: "Wait until the filing deadline on Stellar before closing.",
  ALREADY_CLOSED: "This agreement is already closed. Check its final receipt.",
  UNVERIFIED: "Stellar could not confirm the expected agreement and refund.",
  STALE: "The ledger or account changed. Review the agreement again.",
  EXPIRED: "The transaction expired. Check the agreement before preparing another.",
  FEE_LIMIT: "The network fee exceeds the 0.1 XLM Testnet limit.",
  SIGNATURE: "The signed transaction differs from the reviewed Testnet close.",
  USED: "This review has already been used. Check its original hash.",
  REJECTED: "Stellar rejected the close. Check the agreement before retrying.",
  UNAVAILABLE: "Stellar Testnet is unavailable. Check the ledger again later.",
} as const;

export class DirectCloseError extends Error {
  constructor(readonly code: keyof typeof messages) {
    super(messages[code]);
    this.name = "DirectCloseError";
  }
}

export class ClosePending extends Error {
  constructor(readonly hash: string) {
    super("Confirmation is pending. Check this hash before requesting another signature.");
    this.name = "ClosePending";
  }
}

function check(condition: unknown, code: keyof typeof messages = "UNVERIFIED"): asserts condition {
  if (!condition) throw new DirectCloseError(code);
}

async function request<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch {
    throw new DirectCloseError("UNAVAILABLE");
  }
}

const lifetime = 120;
const feeLimit = 1_000_000n;
const now = () => Math.floor(Date.now() / 1000);
const publicRpc = () =>
  new rpc.Server("https://soroban-testnet.stellar.org", { allowHttp: false, timeout: 12000 });

/** The caller supplies a trusted deployment independently of the receipt. */
export function directClose(deployment: Deployment, server: DirectCloseServer = publicRpc()) {
  return client(testnetPin(deployment), server);
}

/** Only the work roles vary per budget job. The application selects the trusted
 * budget address independently, never from the agreement being inspected. */
export function directCloseForBudget(
  deployment: Deployment,
  trustedBudgetAddress: string,
  server: DirectCloseServer = publicRpc(),
) {
  const pin = testnetPin(deployment);
  check(
    StrKey.isValidContract(trustedBudgetAddress) &&
      ![pin.core, pin.asset, pin.mission.verifier, pin.payments.verifier].includes(trustedBudgetAddress),
    "INVALID_INPUT",
  );
  return client(pin, server, trustedBudgetAddress);
}

function client(release: Deployment, server: DirectCloseServer, budget?: string) {
  const reviews = new WeakMap<PreparedClose, { job: string; tx: Transaction; used: boolean }>();

  async function inspect(id: string) {
    check(digest.safeParse(id).success, "INVALID_INPUT");
    const network = await request(() => server.getNetwork());
    requireMatch(network.passphrase === TESTNET, "WRONG_NETWORK");
    const latest = await request(() => server.getLatestLedger());
    const ledgerTime = ledgerTimestamp(latest.closeTime);
    const ledger = latest.sequence;
    check(Number.isSafeInteger(ledger) && ledger > 0 && ledger <= 0xffff_ffff, "STALE");
    const slot = jobKey(id);
    const keys = [...releaseKeys(release), dataKey(release.core, slot)];
    const snapshot = checkedSnapshot(
      await request(() => server.getLedgerEntries(...keys)),
      keys,
      release,
    );
    check(snapshot.latestLedger >= ledger, "STALE");
    const wire = snapshot.read(slot);
    const job = decode<ChainJob>(wire, "Job");
    let pin = release;
    if (budget) {
      const p = job.plan;
      check(
        p.sponsor === budget &&
          p.owner === budget &&
          (p.source === 1 || p.source === 2) &&
          ![budget, release.core, release.asset].includes(p.worker) &&
          ![budget, release.core, release.asset].includes(p.operator),
      );
      pin = testnetPin({ ...release, sponsor: budget, worker: p.worker, payee: p.operator });
    }
    const plan = planFor(pin, id, job);
    const state = agreementActions(pin, plan).at(job, ledgerTime);
    const { claimEnd, source, sponsor, core } = state.agreement;
    const feeRefund = job.closed ? state.fees.refunded : state.fees.held;
    const principalRefund = (job.closed ? state.principal?.refunded : state.principal?.held) ?? "0";
    const totalRefund = String(BigInt(feeRefund) + BigInt(principalRefund));
    const status: DirectCloseStatus = Object.freeze({
      id,
      core,
      sponsor,
      source,
      ledger,
      ledgerTime,
      claimEnd,
      revision: job.revision,
      closed: job.closed,
      ready: !job.closed && ledgerTime >= claimEnd && BigInt(feeRefund) > 0n,
      feeRefund,
      principalRefund,
      totalRefund,
    });
    return {
      pin,
      status,
      job,
      state,
      wire: wire.toXdr("base64"),
      snapshotLedger: snapshot.latestLedger,
    };
  }

  async function read(id: string) {
    return (await inspect(id)).status;
  }

  async function prepare(signer: string, id: string): Promise<PreparedClose> {
    check(StrKey.isValidEd25519PublicKey(signer), "INVALID_INPUT");
    const { pin, status, job, state, wire, snapshotLedger } = await inspect(id);
    check(!status.closed, "ALREADY_CLOSED");
    check(status.ready, "TOO_EARLY");
    const expiresAt = status.ledgerTime + lifetime;
    check(expiresAt > now() && status.ledgerTime <= now() + 10, "STALE");
    const source = await request(() => server.getAccount(signer));
    check(source.accountId() === signer);
    const op = new Contract(pin.core).call("close", bytes(id));
    const raw = new TransactionBuilder(new Account(signer, source.sequenceNumber()), {
      networkPassphrase: TESTNET,
      fee: BASE_FEE,
      timebounds: { minTime: 0, maxTime: expiresAt },
    })
      .addOperation(op)
      .build();
    const simulation = await request(() => server.simulateTransaction(raw, undefined, "enforce"));
    check(
      rpc.Api.isSimulationSuccess(simulation) &&
        !rpc.Api.isSimulationRestore(simulation) &&
        simulation.result &&
        simulation.result.auth.length === 0 &&
        Number.isSafeInteger(simulation.latestLedger) &&
        simulation.latestLedger >= snapshotLedger,
    );
    const result = simulation.result.retval;
    const row = decode<ChainRow>(result, "ResultRow");
    const context = state.context ?? claimContext(state.agreement, job.revision, noEvidence);
    check(
      row.at >= BigInt(status.ledgerTime) &&
        row.at <= BigInt(expiresAt) &&
        result.equals(
          coreABI.nativeToScVal(
            {
              at: row.at,
              revision: job.revision + 1,
              context: rawDigest(context),
              count: job.count,
              root: job.root,
              paid: job.paid,
              delta: 0n,
              outcome: 0,
              closed: true,
              principal: BigInt(state.principal?.paid ?? 0),
              principal_back: BigInt(status.principalRefund),
              refunded: BigInt(status.feeRefund),
            },
            typeDef("ResultRow"),
          ),
        ),
    );
    const resource = simulation.transactionData.build().resourceFee;
    const fee = resource + BigInt(BASE_FEE);
    check(
      resource >= 0n && resource.toString() === simulation.minResourceFee && fee <= feeLimit,
      "FEE_LIMIT",
    );
    const tx = rpc.assembleTransaction(raw, simulation).build();
    const envelope = tx.toEnvelope();
    check(
      tx.networkPassphrase === TESTNET &&
        tx.source === signer &&
        tx.sequence === raw.sequence &&
        tx.memo.type === "none" &&
        tx.timeBounds?.minTime === "0" &&
        tx.timeBounds.maxTime === String(expiresAt) &&
        tx.signatures.length === 0 &&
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
      ...status,
      signer,
      hash: asHex(tx.hash()),
      xdr: tx.toXdr(),
      feeStroops: tx.fee,
      expiresAt,
      summary: `Return ${xlm(status.totalRefund)} XLM to sponsor ${pin.sponsor}. This wallet pays only the network fee.`,
    });
    reviews.set(prepared, { job: wire, tx, used: false });
    return prepared;
  }

  function signed(prepared: PreparedClose, signedXdr: string) {
    const review = reviews.get(prepared);
    check(review && !review.used, "USED");
    check(prepared.expiresAt > now(), "EXPIRED");
    check(typeof signedXdr === "string" && signedXdr.length <= 65536, "SIGNATURE");
    try {
      const tx = TransactionBuilder.fromXdr(signedXdr, TESTNET);
      check(
        tx instanceof Transaction && tx.toXdr() === signedXdr && tx.signatures.length === 1,
        "SIGNATURE",
      );
      const original = review.tx.toEnvelope();
      const actual = tx.toEnvelope();
      const key = Keypair.fromPublicKey(prepared.signer);
      const signature = tx.signatures[0]!;
      check(
        original.type === "envelopeTypeTx" &&
          actual.type === "envelopeTypeTx" &&
          original.value.tx.equals(actual.value.tx) &&
          asHex(tx.hash()) === prepared.hash &&
          asHex(signature.hint.value) === asHex(key.signatureHint()) &&
          key.verify(tx.hash(), signature.signature),
        "SIGNATURE",
      );
      return { review, tx };
    } catch {
      throw new DirectCloseError("SIGNATURE");
    }
  }

  function checkSigned(prepared: PreparedClose, signedXdr: string) {
    return asHex(signed(prepared, signedXdr).tx.hash());
  }

  async function confirm(id: string, hash?: string): Promise<ConfirmedSettlement> {
    if (hash !== undefined) check(digest.safeParse(hash).success, "INVALID_INPUT");
    const { pin, job } = await inspect(id);
    const ledger = testnetRpc(server, pin);
    if (hash !== undefined) {
      const lookup = await request(() => server.getTransaction(hash));
      check(lookup.txHash === hash);
      if (lookup.status === rpc.Api.GetTransactionStatus.SUCCESS)
        return ledger.confirmSettlement(hash, { method: "close", id });
      if (!job.closed) {
        if (lookup.status === rpc.Api.GetTransactionStatus.NOT_FOUND) throw new ClosePending(hash);
        throw new DirectCloseError("REJECTED");
      }
    }
    check(job.closed && job.returned > 0n, job.closed ? "ALREADY_CLOSED" : "UNVERIFIED");
    // A different fee payer may have won the race. Return its actual verified hash.
    return ledger.findClose(id, job.revision);
  }

  async function submit(prepared: PreparedClose, signedXdr: string): Promise<ConfirmedSettlement> {
    const { review, tx } = signed(prepared, signedXdr);
    review.used = true;
    const { id, hash, signer, expiresAt } = prepared;
    const { pin, job, wire, status } = await inspect(id);
    const ledger = testnetRpc(server, pin);
    if (job.closed && job.returned > 0n) return ledger.findClose(id, job.revision);
    check(
      status.ready &&
        status.ledger >= prepared.ledger &&
        status.ledgerTime >= prepared.ledgerTime &&
        wire === review.job,
      "STALE",
    );
    const account = await request(() => server.getAccount(signer));
    check(
      account.accountId() === signer && BigInt(account.sequenceNumber()) + 1n === BigInt(tx.sequence),
      "STALE",
    );
    check(expiresAt > now() && expiresAt > status.ledgerTime, "EXPIRED");

    // From here on, an RPC interruption cannot establish that the transaction
    // failed. Preserve the local hash and never re-send an uncertain envelope.
    try {
      const sent = await server.sendTransaction(tx);
      if (sent.hash !== hash) throw new ClosePending(hash);
      if (sent.status === "ERROR") {
        const current = await inspect(id);
        if (current.job.closed && current.job.returned > 0n)
          return await ledger.findClose(id, current.job.revision);
        throw new DirectCloseError("REJECTED");
      }
      if (sent.status !== "PENDING" && sent.status !== "DUPLICATE") throw new ClosePending(hash);
      for (let i = 0; i < 20; i++) {
        const result = await server.getTransaction(hash);
        check(result.txHash === hash);
        if (result.status === rpc.Api.GetTransactionStatus.SUCCESS)
          return await ledger.confirmSettlement(hash, { method: "close", id });
        if (result.status === rpc.Api.GetTransactionStatus.FAILED) return await confirm(id, hash);
        await new Promise((resolve) => setTimeout(resolve, 1500));
      }
      return await confirm(id, hash);
    } catch (error) {
      if (error instanceof DirectCloseError && error.code === "REJECTED") throw error;
      if (error instanceof LedgerError && error.code === "SETTLEMENT_MISMATCH") throw error;
      throw new ClosePending(hash);
    }
  }

  return { read, prepare, checkSigned, submit, confirm };
}
