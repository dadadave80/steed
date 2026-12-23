// SPDX-License-Identifier: GPL-3.0-only
import { isDeepStrictEqual } from "node:util";
import type { Effect, EffectJournal, EffectState, Store } from "@steed/db";
import { digest, type SavedState } from "@steed/engine";
import type { TestnetRelease } from "@steed/provision";
import { type Confirmation, type Receipt, XLM } from "@steed/schema";
import { confirmedInvocation, ledgerTimestamp, testnetRpc } from "@steed/sdk/rpc";
import { createTestnetLedger, type TestnetServer } from "@steed/testnet";
import { accountKey } from "../../../packages/provision/src/health";
import { check, windows } from "./case";
import { visits } from "./payments";

type Entry = { effect: Effect; state: EffectState };
type Accounts = Record<string, { balance: string; seq: string }>;
type Independent = {
  runId: string;
  id: string;
  claim: string;
  reportVisits: string;
  confirmed: Confirmation;
  feeStroops: string;
};

export const externalRecord = (store: Store) => store.cas<Independent>("window.external.receipt");
const fingerprint = (value: unknown) => digest(JSON.stringify(value));

// Separate from the application's close operation. The directory lock serializes
// command invocations. The encrypted slot commits its send marker before I/O.
// No progress() hook: this payer must establish its own original transaction.
function independentJournal(store: Store, id: string, source: string): EffectJournal {
  const box = store.cas<Entry>("window.external.attempt");
  return {
    async reserve(effect) {
      check(effect.source === source && effect.name === `core.${id}.close`, "Unexpected close intent");
      return box.update("only", (saved) => {
        if (saved) {
          check(isDeepStrictEqual(saved.effect, effect), "Independent close changed");
          return { op: "noop", result: saved.state };
        }
        const state: EffectState = { operationId: id, phase: "reserved" };
        return { op: "set", value: { effect, state }, result: state };
      });
    },
    async prepare(effect, attempt) {
      return box.update("only", (saved) => {
        check(
          saved?.state.phase === "reserved" && isDeepStrictEqual(saved.effect, effect),
          "Second signature blocked",
        );
        const state: EffectState = { operationId: id, phase: "prepared", attempt };
        return { op: "set", value: { effect, state }, result: state };
      });
    },
    async beginBroadcast(effect) {
      return box.update("only", (saved) => {
        check(
          saved?.state.phase === "prepared" &&
            isDeepStrictEqual(saved.effect, effect) &&
            saved.state.attempt &&
            saved.state.attempt.validUntil > store.now(),
          "Second send blocked",
        );
        return {
          op: "set",
          value: { effect, state: { ...saved.state, phase: "broadcast" } },
          result: true,
        };
      });
    },
    async settle(effect, phase, result) {
      await box.update("only", (saved) => {
        check(
          saved?.state.phase === "broadcast" && isDeepStrictEqual(saved.effect, effect),
          "Unknown close",
        );
        return {
          op: "set",
          value: { effect, state: { operationId: id, phase, result } },
          result: undefined,
        };
      });
    },
  };
}

async function accounts(
  server: TestnetServer,
  release: TestnetRelease,
  minimum: number,
): Promise<Accounts> {
  const roles = Object.entries(release.accounts).map(([role, key]) => ({
    role,
    key: accountKey(key.publicKey()),
  }));
  const { entries, latestLedger } = await server.getLedgerEntries(...roles.map((r) => r.key));
  check(
    latestLedger >= minimum && entries.length === roles.length,
    "Incomplete project account snapshot",
  );
  return Object.fromEntries(
    roles.map(({ role, key }) => {
      const entry = entries.find((e) => e.key.equals(key));
      check(
        key.type === "account" &&
          entry?.val.type === "account" &&
          entry.val.account.accountId.equals(key.account.accountId),
        "Wrong project account",
      );
      return [
        role,
        { balance: String(entry.val.account.balance), seq: String(entry.val.account.seqNum) },
      ];
    }),
  );
}

export async function closeSeparately(
  store: Store,
  release: TestnetRelease,
  server: TestnetServer,
  runId: string,
  claim: Receipt,
) {
  const a = claim.agreement;
  const { id } = a;
  const { deployment, authorities, keys, accounts: actors } = release;
  const payer = actors.mppPayer;
  check(
    a.source === "contract" &&
      a.kind === "payments" &&
      claim.action === "claim" &&
      claim.revision === 1 &&
      claim.confirmed &&
      claim.outcome === 3 &&
      claim.fees.held === String(XLM) &&
      claim.principal?.held === String(10n * XLM) &&
      a.workEnd - a.openedAt === windows.work &&
      a.claimEnd - a.workEnd === windows.filing &&
      payer.publicKey() !== actors.relayPayer.publicKey(),
    "Expected a three-stipend claim and an independent fee payer",
  );
  if (store.now() < a.claimEnd) return null;
  const head = await server.getLatestLedger();
  if (ledgerTimestamp(head.closeTime) < a.claimEnd) return null;
  const reader = testnetRpc(server, deployment);
  const prior = await reader.settlement(claim, deployment);
  check(
    prior.result === "confirmed" && (prior.latest === 1 || prior.latest === 2),
    "Original claim unavailable",
  );
  const saved = await externalRecord(store).get("only");
  if (saved) {
    check(
      saved.id === id && saved.runId === runId && saved.claim === fingerprint(claim),
      "Wrong saved agreement",
    );
    return saved;
  }
  const ledger = createTestnetLedger({
    deployment,
    authorities,
    keys,
    server,
    sponsor: actors.sponsor,
    worker: actors.worker,
    relayer: payer,
    clock: store.now,
  });
  await ledger.verifyDeployment();
  const baseline = store.cas<{ runId: string; claim: string; balances: Accounts }>(
    "window.external.accounts",
  );
  let original = await baseline.get("only");
  if (!original) {
    check(prior.latest === 1, "Case was already closed");
    original = {
      runId,
      claim: fingerprint(claim),
      balances: await accounts(server, release, head.sequence),
    };
    await baseline.put("only", original);
  }
  check(original.runId === runId && original.claim === fingerprint(claim), "Different original claim");
  const before = original.balances;
  const result = await ledger.perform({
    id,
    history: [],
    calls: [{ action: { method: "close", id } }],
    context: {
      runId,
      operationId: id,
      now: store.now(),
      effects: independentJournal(store, id, payer.publicKey()),
    },
  });
  const confirmed = result.effects[0]?.confirmed;
  check(
    confirmed &&
      result.row?.revision === 2 &&
      result.row.refunded === XLM &&
      result.row.principal_back === 10n * XLM &&
      result.row.delta === 0n &&
      result.job.closed,
    "Wrong independent refund",
  );
  const tx = await server.getTransaction(confirmed.hash);
  check(
    tx.status === "SUCCESS" &&
      tx.txHash === confirmed.hash &&
      tx.ledger === confirmed.ledger &&
      !tx.feeBump,
    "Missing independent transaction",
  );
  const { inner } = confirmedInvocation(tx);
  const fee = tx.resultXdr.feeCharged;
  const feeAccount = before.mppPayer!;
  check(
    inner.source === payer.publicKey() &&
      inner.signatures.length === 1 &&
      payer.verify(inner.hash(), inner.signatures[0]!.signature) &&
      BigInt(inner.sequence) === BigInt(feeAccount.seq) + 1n &&
      fee > 0n &&
      fee <= BigInt(inner.fee),
    "Wrong independent fee payer",
  );
  const expected = structuredClone(before);
  expected.mppPayer = { seq: inner.sequence, balance: String(BigInt(feeAccount.balance) - fee) };
  expected.sponsor!.balance = String(BigInt(expected.sponsor!.balance) + 11n * XLM);
  check(
    isDeepStrictEqual(expected, await accounts(server, release, confirmed.ledger)),
    "Unexpected project balance or sequence change",
  );
  const record: Independent = {
    runId,
    id,
    claim: fingerprint(claim),
    reportVisits: fingerprint(await visits(store).get("http")),
    confirmed,
    feeStroops: String(fee),
  };
  await externalRecord(store).put("only", record);
  return record;
}

// Keep account observations private. Compare a fresh pair on each later replay so
// unrelated activity between completed rehearsals does not invalidate a receipt.
export async function watchAdoption(
  store: Store,
  release: TestnetRelease,
  server: TestnetServer,
  runId: string,
  record: Independent,
) {
  check(record.runId === runId, "Unexpected run on restart");
  const before = await accounts(server, release, record.confirmed.ledger);
  return async (state: SavedState, claim: Receipt | undefined, receipt: Receipt) => {
    const history = state.history.filter((e) => e.method === "close");
    check(
      claim &&
        fingerprint(claim) === record.claim &&
        receipt.agreement.id === record.id &&
        receipt.previous === claim.publicId &&
        receipt.revision === 2 &&
        receipt.action === "close" &&
        receipt.delta === "0" &&
        isDeepStrictEqual(receipt.confirmed, record.confirmed) &&
        history.length === 1 &&
        isDeepStrictEqual(history[0]?.confirmed, record.confirmed) &&
        state.receipts.length === 2 &&
        state.receipts[0]?.publicId === claim.publicId &&
        state.receipts[1]?.publicId === receipt.publicId,
      "Adopted receipt differs from the independent refund",
    );
    check(
      fingerprint(await visits(store).get("http")) === record.reportVisits &&
        isDeepStrictEqual(before, await accounts(server, release, record.confirmed.ledger)),
      "Additional service activity during adoption",
    );
    return {
      payer: "mppPayer",
      confirmed: record.confirmed,
      feeStroops: record.feeStroops,
      unchangedProjectAccounts: true,
      unchangedReportVisits: true,
    };
  };
}
