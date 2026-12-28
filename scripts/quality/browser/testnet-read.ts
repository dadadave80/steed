import assert from "node:assert/strict";
import { directClose } from "@steed/sdk/direct-close";
import { dispatchBudget, NoActiveBudget } from "@steed/sdk/dispatch";
import { Contract, rpc } from "@stellar/stellar-sdk";
import { example, samplePin } from "../../../apps/web/lib/samples";
import report from "../../../examples/dispatch-budget/report.json";
import saved from "./testnet-read.json";

export const snapshotLedger = saved.head.sequence;
export const refunds = [
  ["delivery", 25, 0],
  ["partial-refund", 1, 10],
  ["missing-handoff", 100, 0],
  ["unfiled-correction", 1, 0],
] as const;
const rows = Object.values(saved.cases);
const forgotten = {
  status: "NOT_FOUND",
  latestLedger: snapshotLedger,
  latestLedgerCloseTime: saved.head.closeTime,
  oldestLedger: snapshotLedger - 1,
  oldestLedgerCloseTime: String(Number(saved.head.closeTime) - 5),
};

type ReadRequest = {
  jsonrpc: string;
  method: string;
  params: { keys?: string[]; startLedger?: number; hash?: string } | null;
};

// The browser and the pre-build check use the same SDK wire responses. This is
// an explicit allowlist. A missing entry or a new method can never fall through.
// "forgotten" is the same ledger after the RPC dropped every saved transaction.
export function testnetRead(
  { jsonrpc, method, params }: ReadRequest,
  change?: "mismatch" | "forgotten",
) {
  assert.equal(jsonrpc, "2.0");
  switch (method) {
    case "getNetwork":
    case "getLatestLedger":
      assert.equal(params, null);
      return method === "getNetwork" ? saved.network : saved.head;
    case "getLedgerEntries": {
      const keys = params?.keys;
      assert(Array.isArray(keys) && keys.length > 0);
      const entries = saved.entries.filter((e) => keys.includes(e.key));
      assert.equal(entries.length, keys.length, "Unknown or repeated ledger key");
      return { entries, latestLedger: snapshotLedger };
    }
    case "getEvents": {
      const row = rows.find(({ tx }) => tx.ledger === params?.startLedger);
      assert(row, "Unknown refund ledger");
      assert.deepEqual(params, {
        startLedger: row.tx.ledger,
        endLedger: row.tx.ledger + 1,
        filters: [
          { type: "contract", contractIds: [samplePin.core], topics: [row.events.events[0]!.topic] },
        ],
        pagination: { limit: 2 },
      });
      return row.events;
    }
    case "getTransaction": {
      if (change === "forgotten") return forgotten;
      const row = rows.find(({ tx }) => tx.txHash === params?.hash);
      assert(row, "Unknown refund transaction");
      // The SDK populates txHash from the request. Swap real signed envelopes
      // to exercise the ledger verifier while leaving the index intact.
      if (change) return { ...row.tx, envelopeXdr: rows.find((r) => r !== row)!.tx.envelopeXdr };
      return row.tx;
    }
    default:
      throw Error(`Unexpected RPC method: ${method}`);
  }
}

export async function checkPublicReads() {
  const server = new rpc.Server("https://offline.invalid");
  let change: "mismatch" | undefined;
  const omitted = new Set<string>();
  Object.assign(server.httpClient, {
    post: async (_url: string, payload: ReadRequest) => {
      const result = testnetRead(payload, change);
      if ("entries" in result) result.entries = result.entries.filter((e) => !omitted.has(e.key));
      return { data: { result } };
    },
  });
  const budget = await dispatchBudget(samplePin, report.budget, server).read();
  assert.equal(budget.ledger, snapshotLedger);
  assert.deepEqual(
    { ...budget, ledger: report.final.ledger, ledgerTime: report.final.ledgerTime },
    report.final,
  );
  // Only an absent instance on an otherwise complete, verified ledger can offer deployment.
  omitted.add(new Contract(report.budget.address).getFootprint().toXdr("base64"));
  await assert.rejects(dispatchBudget(samplePin, report.budget, server).read(), NoActiveBudget);
  omitted.add(new Contract(samplePin.core).getFootprint().toXdr("base64"));
  await assert.rejects(dispatchBudget(samplePin, report.budget, server).read(), {
    code: "HISTORY_UNAVAILABLE",
  });
  omitted.clear();
  const recovery = directClose(samplePin, server);
  for (const [name, fees, principal] of refunds) {
    const receipt = example(name)!.archive.receipt;
    const { id } = receipt.agreement;
    const state = await recovery.read(id);
    assert(state.closed && !state.ready);
    assert.equal(state.ledger, snapshotLedger);
    assert.equal(state.feeRefund, String(fees * 10_000_000));
    assert.equal(state.principalRefund, String(principal * 10_000_000));
    if (name === "delivery") {
      change = "mismatch";
      await assert.rejects(() => recovery.confirm(id));
      change = undefined;
    }
    assert.deepEqual((await recovery.confirm(id)).confirmed, receipt.confirmed);
  }
  assert.throws(() => testnetRead({ jsonrpc: "2.0", method: "sendTransaction", params: null }));
}
