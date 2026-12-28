// SPDX-License-Identifier: GPL-3.0-only
import { encodeProof, encodeSignals, verifierABI } from "@steed/chain";
import { type Deployment, type ProofBundle, type Receipt, TESTNET } from "@steed/schema";
import { confirmedInvocation, LedgerError, type LedgerReader, testnetRpc } from "@steed/sdk/rpc";
import {
  Account,
  BASE_FEE,
  Contract,
  rpc,
  StrKey,
  TransactionBuilder,
  type xdr,
} from "@stellar/stellar-sdk";

export type TraceReader = LedgerReader & Pick<rpc.Server, "getAccount" | "simulateTransaction">;
type Success = rpc.Api.GetSuccessfulTransactionResponse;

export function testnetReader(): TraceReader {
  const server = new rpc.Server("https://soroban-testnet.stellar.org", {
    allowHttp: false,
    timeout: 12_000,
  });
  return {
    getNetwork: () => server.getNetwork(),
    getLedgerEntries: (...keys) => server.getLedgerEntries(...keys),
    getTransaction: (hash) => server.getTransaction(hash),
    getAccount: (address) => server.getAccount(address),
    simulateTransaction: (tx, options, auth) => server.simulateTransaction(tx, options, auth),
  };
}

// Core diagnostic counters are optional and never used to establish settlement. Require an
// unambiguous numeric counter from the host, not a contract event with similar topics.
function cpu(events: xdr.DiagnosticEvent[], limit: number | null) {
  const counts: bigint[] = [];
  for (const { event, inSuccessfulContractCall } of events) {
    if (!inSuccessfulContractCall || event.contractId || event.type.name !== "diagnostic") continue;
    const { topics, data } = event.body.value;
    if (
      topics.length !== 2 ||
      topics[0]?.type !== "scvSymbol" ||
      topics[0].sym.toString() !== "core_metrics" ||
      topics[1]?.type !== "scvSymbol" ||
      topics[1].sym.toString() !== "cpu_insn"
    )
      continue;
    if (data.type !== "scvU64" && data.type !== "scvI64") return null;
    counts.push(data.value);
  }
  const n = counts[0];
  return counts.length === 1 && n !== undefined && n > 0n && n <= BigInt(limit ?? 0xffff_ffff)
    ? Number(n)
    : null;
}

/** Only call after the SDK has matched this exact transaction to an immutable receipt.
 * The outer result is the fee actually charged, including in a fee bump. The inner
 * envelope declares maximum CPU, which must never be labelled as actual consumption. */
export function transactionCost(tx: Success) {
  const total = tx.resultXdr.feeCharged;
  const meta = tx.resultMetaXdr;
  if (total < 0n || (meta.type !== "v3" && meta.type !== "v4"))
    throw new LedgerError("SETTLEMENT_MISMATCH");
  const ext = meta.value.sorobanMeta?.ext;
  const envelope = confirmedInvocation(tx).inner.toEnvelope();
  const txExt = envelope.type === "envelopeTypeTx" ? envelope.value.tx.ext : null;
  const limit = txExt?.type === "sorobanData" ? txExt.sorobanData.resources.instructions : null;
  let components = null;
  if (ext?.type === "v1") {
    const {
      totalNonRefundableResourceFeeCharged: fixed,
      totalRefundableResourceFeeCharged: refundable,
      rentFeeCharged: rent,
    } = ext.v1;
    const resource = fixed + refundable;
    if (fixed < 0n || refundable < 0n || rent < 0n || rent > refundable || resource > total)
      throw new LedgerError("SETTLEMENT_MISMATCH");
    components = {
      inclusion: String(total - resource),
      resource: String(resource),
      rentWithinResource: String(rent),
    };
  }
  const diagnostics =
    meta.type === "v4" ? meta.value.diagnosticEvents : meta.value.sorobanMeta?.diagnosticEvents;
  return {
    feeBump: tx.feeBump,
    chargedStroops: String(total),
    componentsStroops: components,
    declaredInstructionLimit: limit,
    diagnosticCpuInstructions: cpu(
      diagnostics?.length ? diagnostics : (tx.diagnosticEventsXdr ?? []),
      limit,
    ),
  };
}

async function simulate(
  reader: TraceReader,
  source: Account,
  verifier: string,
  bundle: ProofBundle,
  minLedger: number,
) {
  const args = verifierABI.funcArgsToScVals("verify", {
    proof: encodeProof(bundle.proof),
    signals: encodeSignals(bundle.publicSignals),
  });
  const tx = new TransactionBuilder(new Account(source.accountId(), source.sequenceNumber()), {
    fee: BASE_FEE,
    networkPassphrase: TESTNET,
  })
    .addOperation(new Contract(verifier).call("verify", ...args))
    .setTimeout(60)
    .build();
  const result = await reader.simulateTransaction(tx, undefined, "enforce");
  if (
    !rpc.Api.isSimulationSuccess(result) ||
    rpc.Api.isSimulationRestore(result) ||
    !Number.isSafeInteger(result.latestLedger) ||
    result.latestLedger < minLedger ||
    result.result?.retval.type !== "scvBool" ||
    result.result.auth.length !== 0 ||
    typeof result.minResourceFee !== "string" ||
    !/^(0|[1-9][0-9]{0,18})$/.test(result.minResourceFee)
  )
    return null;
  return {
    returned: result.result.retval.b,
    ledger: result.latestLedger,
    estimatedInstructionLimit: result.transactionData.build().resources.instructions,
    estimatedMinResourceFeeStroops: result.minResourceFee,
  };
}

type Comparison = { receipt: Receipt; other: ProofBundle | null };

// Simulation is deliberately behind the deployment, transaction and complete history checks.
// A timeout/restore request is inconclusive. Only an explicit false counts as a rejection.
async function compare(reader: TraceReader, pin: Deployment, { receipt, other }: Comparison) {
  if (!other || !receipt.proof || !receipt.confirmed) return { status: "not-required" as const };
  const unavailable = { status: "unavailable" as const };
  if (!StrKey.isValidEd25519PublicKey(pin.worker)) return unavailable;
  try {
    const source = await reader.getAccount(pin.worker);
    if (source.accountId() !== pin.worker) return unavailable;
    const verifier = pin[receipt.agreement.kind].verifier;
    const original = await simulate(reader, source, verifier, receipt.proof, receipt.confirmed.ledger);
    if (!original) return unavailable;
    if (!original.returned) return { status: "mismatch" as const, original };
    const changed = await simulate(reader, source, verifier, other, original.ledger);
    if (!changed) return { ...unavailable, original };
    return { status: changed.returned ? ("mismatch" as const) : ("passed" as const), original, changed };
  } catch {
    return unavailable;
  }
}

export async function traceLedger(pin: Deployment, rows: Comparison[], reader: TraceReader) {
  // The SDK checks each envelope, immutable result, invocation, events and native balance
  // changes. Derive costs from that very response, never a second lookup of the hash.
  const transactions = new Map<string, Success>();
  const sdk = testnetRpc(
    {
      getNetwork: () => reader.getNetwork(),
      getLedgerEntries: (...keys) => reader.getLedgerEntries(...keys),
      async getTransaction(hash) {
        const tx = await reader.getTransaction(hash);
        if (tx.status === rpc.Api.GetTransactionStatus.SUCCESS) transactions.set(hash, tx);
        return tx;
      },
    },
    pin,
  );
  await sdk.verifyDeployment();
  const traces = [];
  let latestSeen = rows.at(-1)!.receipt.revision;
  for (const { receipt: r } of rows) {
    const { result, latest } = await sdk.settlement(r, pin);
    if (result === "mismatch") throw new LedgerError("SETTLEMENT_MISMATCH");
    const tx = transactions.get(r.confirmed!.hash);
    if (
      result === "unavailable" ||
      (result === "confirmed" && !tx) ||
      latest === undefined ||
      latest < latestSeen
    )
      throw new LedgerError("HISTORY_UNAVAILABLE");
    latestSeen = latest;
    traces.push({
      revision: r.revision,
      settlement: result,
      // The contract record proves the ledger. Only a transaction can prove its hash and cost.
      hash: tx?.txHash ?? null,
      ledger: r.confirmed!.ledger,
      latest,
      freshness: r.revision < latest ? "historical" : "latest",
      cost: tx ? transactionCost(tx) : null,
    });
  }
  const comparisons: Awaited<ReturnType<typeof compare>>[] = [];
  for (const row of rows) comparisons.push(await compare(reader, pin, row));
  const code = comparisons.some((c) => c.status === "mismatch")
    ? 1
    : comparisons.some((c) => c.status === "unavailable")
      ? 2
      : 0;
  return {
    code,
    result: {
      deployment: "verified",
      settlement: traces.every((t) => t.settlement === "confirmed") ? "confirmed" : "recorded",
      freshness: traces.at(-1)!.freshness,
      transactions: traces.map((trace, i) => ({ ...trace, verifierSimulation: comparisons[i] })),
    },
  };
}
