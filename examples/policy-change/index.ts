// SPDX-License-Identifier: GPL-3.0-only
import { asHex } from "@steed/chain";
import { deployment, type Receipt, TESTNET, XLM } from "@steed/schema";
import { checkArchive, parseArchive } from "@steed/sdk/check";
import {
  gatewayFundingEffects,
  gatewayFundingKeys,
  LedgerError,
  type LedgerReader,
  ledgerTimestamp,
  planFor,
  testnetPin,
  testnetRpc,
} from "@steed/sdk/rpc";
import { Address, Contract, hash, rpc, xdr } from "@stellar/stellar-sdk";
import { transactionCost } from "../../scripts/quality/trace-ledger";
import { proofAdapter } from "../verify-receipt/proof";
import release from "./fixtures/deployment.json";
import gateway from "./fixtures/funding-gateway.json";
import missionArchive from "./fixtures/gateway-mission.json";
import paymentArchive from "./fixtures/gateway-payment-2.json";
import history from "./fixtures/history.json";
import { type Change, checkChange, requireMatch, type Success } from "./governance";

const pin = testnetPin(deployment.parse(release));
const digest = (obj: unknown) => Bun.SHA256.hash(JSON.stringify(obj), "hex");
const order = (...items: number[]) =>
  items.every((item, i) => Number.isSafeInteger(item) && item > (items[i - 1] ?? 0));
const [first, cancel, proposal, activation] = history.changes as [Change, Change, Change, Change];

export async function localChecks() {
  requireMatch(
    digest([gateway, history, missionArchive, paymentArchive]) ===
      "9fd78741c7c1f9adc8d4b6b366cf75e49df8097453d51786604d5d85b1bdbf31" &&
      digest(pin) === gateway.releasePin &&
      gateway.coreHash === pin.coreHash &&
      gateway.owners.core === pin.core &&
      gateway.owners.sponsor === pin.sponsor &&
      new Set([pin.sponsor, gateway.owners.proposer, gateway.owners.approver]).size === 3,
  );
  const { check } = await proofAdapter(pin);
  for (const archive of [paymentArchive, missionArchive]) {
    const result = await checkArchive(archive, { pin, proof: check });
    requireMatch(result.source === "pinned" && result.proof === "valid" && result.economics === "valid");
  }
  const {
    receipt: repair,
    history: [partial],
  } = parseArchive(paymentArchive);
  const { receipt: mission } = parseArchive(missionArchive);
  requireMatch(
    partial?.confirmed &&
      repair.confirmed &&
      mission.confirmed &&
      partial.agreement.source === "contract" &&
      partial.revision === 1 &&
      repair.revision === 2 &&
      BigInt(partial.delta) === 3n * XLM &&
      BigInt(repair.delta) === XLM &&
      BigInt(repair.fees.paid) === 4n * XLM &&
      BigInt(repair.principal!.paid) === 40n * XLM &&
      mission.agreement.source === "simulator" &&
      mission.outcome === 1 &&
      BigInt(mission.delta) === 100n * XLM,
  );
  requireMatch(
    history.changes.map((c) => c.intent).join() ===
      "propose-v2-1,cancel-v2-1,propose-v2-2,execute-v2-2" &&
      order(
        first.ledger,
        partial.confirmed.ledger,
        cancel.ledger,
        proposal.ledger,
        activation.ledger,
        repair.confirmed.ledger,
        mission.confirmed.ledger,
      ) &&
      order(
        partial.agreement.openedAt,
        first.at,
        partial.settledAt,
        cancel.at,
        proposal.at,
        activation.at,
        repair.settledAt,
        mission.agreement.openedAt,
        mission.settledAt,
      ) &&
      activation.at >= proposal.at + 60 &&
      activation.at < proposal.at + 86_400 &&
      activation.at - proposal.at === 80,
  );
  return { partial, repair, mission };
}

function network(): LedgerReader {
  const server = new rpc.Server("https://soroban-testnet.stellar.org", {
    allowHttp: false,
    timeout: 12_000,
  });
  return {
    getNetwork: () => server.getNetwork(),
    getLedgerEntries: (...keys) => server.getLedgerEntries(...keys),
    getTransaction: (id) => server.getTransaction(id),
  };
}

async function read<T>(fn: () => Promise<T>) {
  try {
    return await fn();
  } catch {
    throw new LedgerError("RPC_UNAVAILABLE");
  }
}

const gatewayAt = (policy: "v1" | "v2") => ({
  address: gateway.address,
  wasmHash: gateway.hashes.gateway,
  policyHash: gateway.hashes[policy],
});

// Check the fixed gateway and the child's reference. Its current resolution is deliberately
// not used to select historical policy hashes.
async function checkGateway(reader: LedgerReader) {
  const [gatewayKey, codeKey] = gatewayFundingKeys(pin, gatewayAt("v2"));
  const childKey = new Contract(history.policy).getFootprint();
  const { entries, latestLedger } = await read(() =>
    reader.getLedgerEntries(gatewayKey, codeKey, childKey),
  );
  const lookup = (key: xdr.LedgerKey) => {
    const entry = entries.find((e) => e.key.equals(key));
    if (!entry || (entry.liveUntilLedgerSeq ?? Infinity) < latestLedger)
      throw new LedgerError("HISTORY_UNAVAILABLE");
    return entry.val;
  };
  const executable = (key: xdr.LedgerKey) => {
    const val = lookup(key);
    requireMatch(
      val.type === "contractData" &&
        key.type === "contractData" &&
        val.contractData.contract.equals(key.contractData.contract) &&
        val.contractData.key.equals(key.contractData.key) &&
        val.contractData.val.type === "scvContractInstance",
    );
    return val.contractData.val.instance.executable;
  };
  const code = lookup(codeKey);
  const fixed = executable(gatewayKey);
  const child = executable(childKey);
  requireMatch(
    entries.length === 3 &&
      latestLedger >= activation.ledger &&
      code.type === "contractCode" &&
      asHex(hash(code.contractCode.code)) === gateway.hashes.gateway &&
      fixed.type === "contractExecutableWasm" &&
      fixed.wasmHash.equals(code.contractCode.hash) &&
      fixed.wasmHash.toXdr("hex") === gateway.hashes.gateway &&
      child.type === "contractExecutableExternalRef" &&
      child.externalRef.tag.toString() === "admission" &&
      child.externalRef.executableOwner.equals(new Address(gateway.address).toScAddress()),
  );
}

async function ledgerChecks(
  reader: LedgerReader,
  { partial, repair, mission }: Awaited<ReturnType<typeof localChecks>>,
) {
  const identity = await read(() => reader.getNetwork());
  if (identity.passphrase !== TESTNET) throw new LedgerError("WRONG_NETWORK");
  const transactions = new Map<string, Success>();
  async function lookup(id: string) {
    const known = transactions.get(id);
    if (known) return known;
    const tx = await read(() => reader.getTransaction(id));
    if (tx.status === rpc.Api.GetTransactionStatus.NOT_FOUND)
      throw new LedgerError("HISTORY_UNAVAILABLE");
    requireMatch(tx.status === rpc.Api.GetTransactionStatus.SUCCESS && tx.txHash === id);
    transactions.set(id, tx);
    return tx;
  }
  const sdk = testnetRpc(
    {
      getNetwork: async () => identity,
      getTransaction: lookup,
      getLedgerEntries: (...keys) => reader.getLedgerEntries(...keys),
    },
    pin,
  );

  for (const change of history.changes)
    checkChange(await lookup(change.hash), change, gateway, history.policy);
  await checkGateway(reader);

  async function funding(r: Receipt, id: string, policy: "v1" | "v2") {
    const job = await sdk.readJob(r.agreement.id);
    const plan = planFor(pin, r.agreement.id, job);
    const record = gatewayFundingEffects(
      await lookup(id),
      pin,
      { method: "fund", plan },
      gatewayAt(policy),
    );
    const admitted = record.events.find((e) =>
      e.body.value.topics[0]?.equals(xdr.ScVal.scvSymbol("admitted")),
    );
    const data = admitted?.body.value.data;
    requireMatch(data?.type === "scvMap");
    const version = data.map?.find((e) => e.key.equals(xdr.ScVal.scvSymbol("version")))?.val;
    requireMatch(
      version?.equals(xdr.ScVal.scvU32(policy === "v1" ? 1 : 2)) &&
        record.closedAt === r.agreement.openedAt &&
        plan.source === r.agreement.source &&
        asHex(job.terms) === r.agreement.termsHash,
    );
    return record.ledger;
  }
  const oldLedger = await funding(partial, history.payment, "v1");
  const newLedger = await funding(mission, history.mission, "v2");
  requireMatch(
    oldLedger < first.ledger && order(repair.confirmed!.ledger, newLedger, mission.confirmed!.ledger),
  );
  for (const r of [partial, repair, mission]) {
    await lookup(r.confirmed!.hash);
    const result = await sdk.settlement(r, pin);
    if (result.result === "unavailable") throw new LedgerError("HISTORY_UNAVAILABLE");
    requireMatch(result.result === "confirmed" && result.latest === (r === mission ? 1 : 2));
  }
  const steps = new Map(history.changes.map((change) => [change.hash, change.intent]));
  steps.set(history.payment, "fund-v1");
  steps.set(partial.confirmed!.hash, "pay-three");
  steps.set(repair.confirmed!.hash, "pay-one-more");
  steps.set(history.mission, "fund-v2");
  steps.set(mission.confirmed!.hash, "pay-mission");
  requireMatch(steps.size === 9 && transactions.size === steps.size);
  return [...transactions.values()]
    .sort((a, b) => a.ledger - b.ledger)
    .map((tx) => ({
      step: steps.get(tx.txHash),
      ledger: tx.ledger,
      hash: tx.txHash,
      at: ledgerTimestamp(tx.createdAt),
      chargedStroops: transactionCost(tx).chargedStroops,
    }));
}

export async function run(args: string[], connect: () => LedgerReader = network) {
  const online = args.length === 1 && args[0] === "--network";
  if (args.length && !online)
    return {
      code: 64,
      output: {
        error: "Usage: bun --no-env-file --no-install examples/policy-change/index.ts [--network]",
      },
    };
  const local = await localChecks();
  const xlm = (amount: string) => String(BigInt(amount) / XLM);
  const summary = {
    network: pin.network,
    setup: pin.setup,
    releasePin: gateway.releasePin,
    proofs: "3 valid",
    economics: "valid",
    timeline: "pinned public records",
    gateway: gateway.address,
    policy: history.policy,
    proposer: gateway.owners.proposer,
    approver: gateway.owners.approver,
    cancelledRevision: 1,
    revision: 2,
    proposedAt: proposal.at,
    readyAt: proposal.at + 60,
    activatedAt: activation.at,
    waitSeconds: activation.at - proposal.at,
    payment: {
      funding: "v1",
      beforeXlm: xlm(local.partial.delta),
      additionalXlm: xlm(local.repair.delta),
      totalXlm: xlm(local.repair.fees.paid),
      principalXlm: xlm(local.repair.principal!.paid),
    },
    mission: { funding: "v2", earnedXlm: xlm(local.mission.delta), simulated: true },
  };
  if (!online) return { code: 0, output: { ...summary, ledger: "unchecked" } };
  try {
    const transactions = await ledgerChecks(connect(), local);
    return { code: 0, output: { ...summary, ledger: "confirmed", transactions } };
  } catch (error) {
    const reason = error instanceof LedgerError ? error.code : "SETTLEMENT_MISMATCH";
    const absent = reason === "RPC_UNAVAILABLE" || reason === "HISTORY_UNAVAILABLE";
    return {
      code: absent ? 2 : 1,
      output: { ...summary, ledger: absent ? "unavailable" : "mismatch", reason },
    };
  }
}

if (import.meta.main) {
  try {
    const { code, output } = await run(Bun.argv.slice(2));
    await Bun.write(Bun.stdout, `${JSON.stringify(output, null, 2)}\n`);
    process.exit(code); // snarkjs keeps a worker pool alive after verification.
  } catch {
    await Bun.write(
      Bun.stderr,
      "Local verification failed. Check the public fixtures and proof release.\n",
    );
    process.exit(1);
  }
}
