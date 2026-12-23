// SPDX-License-Identifier: GPL-3.0-only
import { isDeepStrictEqual } from "node:util";
import type { Effect, EffectJournal, EffectState, Store } from "@steed/db";
import { digest, type SavedState } from "@steed/engine";
import type { TestnetRelease } from "@steed/provision";
import { type Confirmation, type Receipt, XLM } from "@steed/schema";
import { confirmedInvocation, ledgerTimestamp, testnetRpc } from "@steed/sdk/rpc";
import { createTestnetLedger, type TestnetServer } from "@steed/testnet";
import { assertJob, opening } from "../../../packages/engine/src/jobs";
import { accountKey } from "../../../packages/provision/src/health";
import { verifyOperation } from "../../../packages/testnet/src/confirmation";
import { check, windows } from "./case";
import type { Unlanded } from "./claim";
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
  unlanded?: Unlanded;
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

type Expired = { state: SavedState; unlanded: Unlanded };
const paidWork = (s: SavedState) =>
  fingerprint({
    agreement: s.agreement,
    history: s.history.filter((e) => e.method !== "close"),
    transfers: s.payment?.transfers,
    report: s.payment?.report,
  });

// No receipt exists for an expired attempt. Verify the original job and all three
// booked transfers instead of constructing a substitute claim or proof.
async function checkUnclaimed(
  store: Store,
  release: TestnetRelease,
  server: TestnetServer,
  ledger: ReturnType<typeof createTestnetLedger>,
  prior: Expired,
) {
  const { state: s, unlanded } = prior;
  const { agreement: a, payment: p } = s;
  const reader = testnetRpc(server, release.deployment);
  const job = await reader.readJob(a.id);
  assertJob(a.id, s.internal.plan, job);
  const absent = await server.getTransaction(unlanded.hash);
  check(
    absent.status === "NOT_FOUND" &&
      absent.txHash === unlanded.hash &&
      absent.latestLedger >= unlanded.ledger &&
      p?.transfers.length === 3 &&
      p.rail === "x402" &&
      p.report?.status === "confirmed" &&
      p.report.rail === "x402" &&
      p.report.hash &&
      p.report.chargedStroops === "100000" &&
      s.stage === "provable" &&
      s.revision === 0 &&
      s.receipts.length === 0 &&
      s.fees.paid === "0" &&
      s.fees.held === String(4n * XLM) &&
      s.principal?.paid === String(30n * XLM) &&
      s.principal.held === String(10n * XLM) &&
      a.core === release.deployment.core &&
      a.epoch === release.deployment.epoch &&
      a.sponsor === release.deployment.sponsor &&
      a.payee === release.deployment.payee &&
      Number(job.opened) === a.openedAt &&
      Number(job.claim_end) === a.claimEnd &&
      Number(job.work_end) === a.workEnd &&
      job.paid === 0n &&
      job.count === 3 &&
      job.mask === 7 &&
      (job.closed
        ? job.revision === 1 && job.returned === 4n * XLM
        : job.revision === 0 && job.returned === 0n),
    "Expected three paid transfers and no settled claim",
  );
  const logs = await visits(store).get("http");
  check(
    logs?.filter((v) => v.authorized).length === 1 &&
      logs.some((v) => v.dropped && v.hash === p.report?.hash) &&
      logs.every((v) => !v.hash || v.hash === p.report?.hash),
    "Original x402 charge unavailable",
  );
  const paid = s.history.filter((e) => e.method === "pay_once");
  check(
    paid.length === 3 && !s.history.some((e) => e.method === "claim" || e.method === "close"),
    "Unexpected prior settlement",
  );
  for (const [index, t] of p.transfers.entries()) {
    const tx = t.confirmed && (await server.getTransaction(t.confirmed.hash));
    check(
      t.index === index &&
        t.recipient === release.authorities.recipients[index] &&
        t.ticket === s.internal.plan.tickets[index] &&
        tx?.status === "SUCCESS" &&
        isDeepStrictEqual(paid[index]?.confirmed, t.confirmed),
      "Missing original payment",
    );
    const verified = await verifyOperation(
      tx,
      release.deployment,
      a.id,
      { method: "pay_once", id: a.id, index, to: t.recipient, salt: opening(ledger, a.id, index) },
      reader,
    );
    check(isDeepStrictEqual(verified.effect.confirmed, t.confirmed), "Payment changed");
  }
  return !job.closed;
}

export async function closeSeparately(
  store: Store,
  release: TestnetRelease,
  server: TestnetServer,
  runId: string,
  basis: Receipt | Expired,
) {
  const expired = "state" in basis;
  const a = expired ? basis.state.agreement : basis.agreement;
  const anchor = expired ? paidWork(basis.state) : fingerprint(basis);
  const feeRefund = expired ? 4n * XLM : XLM;
  const { id } = a;
  const { deployment, authorities, keys, accounts: actors } = release;
  const payer = actors.mppPayer;
  check(
    a.source === "contract" &&
      a.kind === "payments" &&
      (expired ||
        (basis.action === "claim" &&
          basis.revision === 1 &&
          basis.confirmed &&
          basis.outcome === 3 &&
          basis.fees.held === String(XLM) &&
          basis.principal?.held === String(10n * XLM))) &&
      a.workEnd - a.openedAt === windows.work &&
      a.claimEnd - a.workEnd === windows.filing &&
      payer.publicKey() !== actors.relayPayer.publicKey(),
    "Expected a three-stipend agreement and an independent fee payer",
  );
  if (store.now() < a.claimEnd) return null;
  const head = await server.getLatestLedger();
  if (ledgerTimestamp(head.closeTime) < a.claimEnd) return null;
  if (expired)
    check(
      basis.unlanded.reason === "EXPIRED_UNUSED_SEQUENCE" &&
        head.sequence >= basis.unlanded.ledger &&
        basis.unlanded.createdAt >= a.claimEnd &&
        basis.unlanded.createdAt <= ledgerTimestamp(head.closeTime),
      "Claim expiry is not on this ledger",
    );
  const saved = await externalRecord(store).get("only");
  if (saved) {
    check(
      saved.id === id &&
        saved.runId === runId &&
        saved.claim === anchor &&
        isDeepStrictEqual(saved.unlanded, expired ? basis.unlanded : undefined),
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
  let open: boolean;
  if (expired) open = await checkUnclaimed(store, release, server, ledger, basis);
  else {
    const prior = await testnetRpc(server, deployment).settlement(basis, deployment);
    check(
      prior.result === "confirmed" && (prior.latest === 1 || prior.latest === 2),
      "Original claim unavailable",
    );
    open = prior.latest === 1;
  }
  const baseline = store.cas<{ runId: string; claim: string; balances: Accounts }>(
    "window.external.accounts",
  );
  let original = await baseline.get("only");
  if (!original) {
    check(open, "Case was already closed");
    original = {
      runId,
      claim: anchor,
      balances: await accounts(server, release, head.sequence),
    };
    await baseline.put("only", original);
  }
  check(original.runId === runId && original.claim === anchor, "Different original claim");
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
      result.row?.revision === (expired ? 1 : 2) &&
      result.row.refunded === feeRefund &&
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
  expected.sponsor!.balance = String(BigInt(expected.sponsor!.balance) + 10n * XLM + feeRefund);
  check(
    isDeepStrictEqual(expected, await accounts(server, release, confirmed.ledger)),
    "Unexpected project balance or sequence change",
  );
  const record: Independent = {
    runId,
    id,
    claim: anchor,
    reportVisits: fingerprint(await visits(store).get("http")),
    confirmed,
    feeStroops: String(fee),
    ...(expired ? { unlanded: basis.unlanded } : {}),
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
      (record.unlanded
        ? !claim &&
          receipt.previous === null &&
          receipt.revision === 1 &&
          receipt.proof === null &&
          receipt.evidence === null &&
          receipt.fees.paid === "0" &&
          receipt.fees.refunded === String(4n * XLM) &&
          paidWork(state) === record.claim
        : claim &&
          fingerprint(claim) === record.claim &&
          receipt.previous === claim.publicId &&
          receipt.revision === 2 &&
          state.receipts[0]?.publicId === claim.publicId) &&
        receipt.agreement.id === record.id &&
        receipt.action === "close" &&
        receipt.delta === "0" &&
        isDeepStrictEqual(receipt.confirmed, record.confirmed) &&
        history.length === 1 &&
        isDeepStrictEqual(history[0]?.confirmed, record.confirmed) &&
        state.receipts.length === receipt.revision &&
        state.receipts.at(-1)?.publicId === receipt.publicId,
      "Adopted receipt differs from the independent refund",
    );
    check(
      fingerprint(await visits(store).get("http")) === record.reportVisits &&
        isDeepStrictEqual(before, await accounts(server, release, record.confirmed.ledger)),
      "Additional service activity during adoption",
    );
    return {
      payer: "mppPayer",
      unlandedClaim: record.unlanded,
      confirmed: record.confirmed,
      feeStroops: record.feeStroops,
      unchangedProjectAccounts: true,
      unchangedReportVisits: true,
    };
  };
}
