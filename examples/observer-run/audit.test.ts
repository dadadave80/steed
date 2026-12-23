// SPDX-License-Identifier: GPL-3.0-only
import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { asHex } from "@steed/chain";
import type { Observation } from "@steed/observer";
import { type rpc, xdr } from "@stellar/stellar-sdk";
import { auditCli } from "./audit";
import { paymentMeta, scenario } from "./fixture";
import type { Slot } from "./journal";
import { withJournal } from "./storage";

test("audit requires explicit consent to read Testnet and only accepts local run selection", async () => {
  const noReader = () => {
    throw Error("no network allowed");
  };
  for (const args of [
    [],
    ["--directory", "packet", "--run", "demo"],
    ...[
      ["--run", "demo"],
      ["--run", "../bad"],
      ["--confirm-testnet-writes"],
      ["--endpoint", "private"],
      ["--network"],
    ].map((extra) => ["--directory", "packet", "--run", "demo", "--network", ...extra]),
    ["--run", "../bad", "--directory", "packet", "--network"],
  ]) {
    const result = await auditCli(args, noReader);
    expect(result.code).toBe(64);
    expect(JSON.stringify(result)).not.toContain("private");
  }
});

test(
  "completed mixed audit verifies signed transfers, fees, balance changes and receipts without disclosing or modifying the run",
  async () =>
    scenario(async (f) => {
      const run = "mixed-01";
      const args = ["--directory", f.dir, "--run", run, "--mixed", "--network"];
      const { getNetwork, getLatestLedger, getLedgerEntries, getTransaction } = f.server;
      const reader = { getNetwork, getLatestLedger, getLedgerEntries, getTransaction };
      const check = () => auditCli(args, () => reader);
      const failed = { code: 1, output: { ledger: "unverified", stage: "journal" } };
      const unavailable = { code: 2, output: { ledger: "unavailable", stage: "payments" } };
      await f.invoke("initial", { run, mixed: true });
      expect(await check()).toEqual(failed);
      await f.invoke("repair", { run, mixed: true });
      const files = () =>
        readdirSync(f.base)
          .sort()
          .map((name) => [name, Bun.SHA256.hash(readFileSync(join(f.base, name)), "hex")]);
      // Finalize statements from the fixture writer before hashing its SQLite sidecars.
      Bun.gc(true);
      const before = files();
      const first = await check();
      expect(first).toEqual({
        code: 0,
        output: {
          network: "testnet",
          source: "observer",
          mode: "mixed",
          ledger: "confirmed",
          proofs: "valid",
          balanceChanges: "verified",
          provider: {
            payments: 5,
            stipendsXlm: "40",
            unrelatedXlm: "0.1",
            paymentFeesStroops: "500",
            paymentFeesXlm: "0.00005",
            totalDebitXlm: "40.10005",
          },
          claims: [
            { observed: 4, matched: 3, stipendsXlm: "30", deltaXlm: "3", earnedXlm: "3" },
            { observed: 5, matched: 4, stipendsXlm: "40", deltaXlm: "1", earnedXlm: "4" },
          ],
        },
      });
      expect(files()).toEqual(before);
      expect(
        await auditCli(
          args.filter((n) => n !== "--mixed"),
          () => reader,
        ),
      ).toEqual(failed);
      expect(
        await auditCli([...args.slice(0, 3), "missing", "--mixed", "--network"], () => reader),
      ).toEqual(failed);
      const original = f.payments[2]!;
      const hash = asHex(original.hash());
      const tx = f.transactions.get(hash)!;
      const wrong = f.transactions.get(asHex(f.payments[1]!.hash()))!;
      for (const patch of [
        { txHash: wrong.txHash },
        { envelopeXdr: wrong.envelopeXdr },
        { feeBump: true },
        { applicationOrder: 999 },
        { ledger: wrong.ledger },
        { createdAt: Number(tx.createdAt) + 601 },
        {
          resultMetaXdr: paymentMeta(
            original.source,
            f.release.accounts.reportBuyer.publicKey(),
            1_000_000n,
            999_999n,
          ),
        },
        {
          resultMetaXdr: paymentMeta(original.source, f.release.authorities.recipients[2]!, 1_000_000n),
        },
        {
          resultMetaXdr: paymentMeta(
            original.source,
            f.release.accounts.reportBuyer.publicKey(),
            999_999n,
            1_000_000n,
          ),
        },
        { resultMetaXdr: xdr.TransactionMeta.operations([]) },
        {
          resultXdr: new xdr.TransactionResult({
            result: tx.resultXdr.result,
            ext: xdr.TransactionResultExt.v0(),
            feeCharged: 101n,
          }),
        },
        {
          resultXdr: new xdr.TransactionResult({
            result: xdr.TransactionResultResult.txFailed([]),
            ext: xdr.TransactionResultExt.v0(),
            feeCharged: 100n,
          }),
        },
      ] satisfies Partial<rpc.Api.GetSuccessfulTransactionResponse>[]) {
        f.transactions.set(hash, { ...tx, ...patch });
        expect(await check()).toEqual({ code: 1, output: { ledger: "unverified", stage: "payments" } });
      }
      f.transactions.set(hash, tx);
      f.faults.hold = hash;
      expect(await check()).toEqual(unavailable);
      f.faults.hold = "";
      f.faults.offline = true;
      expect(await check()).toEqual(unavailable);
      f.faults.offline = false;
      const leaking = await auditCli(args, () => ({
        ...reader,
        getTransaction: async () => {
          throw Error(JSON.stringify([run, hash, original.source, f.dir]));
        },
      }));
      expect(leaking).toEqual(unavailable);
      expect(files()).toEqual(before);
      await withJournal(f.dir, f.release, false, async () => {
        expect(await check()).toEqual(failed);
      });
      expect(await check()).toEqual(first);
      expect(f.order).toEqual([
        "fund",
        "pay-1",
        "pay-2",
        "pay-unrelated",
        "pay-3",
        "observe",
        "claim",
        "pay-4",
        "observe",
        "claim",
      ]);
    }),
  30000,
);

test(
  "ordinary run has four confirmed native payments and no unrelated charge",
  async () =>
    scenario(async (f) => {
      await f.invoke("initial");
      const result = await f.invoke("repair");
      const go = () => auditCli(["--directory", f.dir, "--run", "demo", "--network"], () => f.server);
      expect(await go()).toMatchObject({
        code: 0,
        output: {
          mode: "standard",
          provider: {
            payments: 4,
            stipendsXlm: "40",
            unrelatedXlm: "0",
            paymentFeesStroops: "400",
            totalDebitXlm: "40.00004",
          },
        },
      });
      f.faults.hold = result.settlementHash!;
      expect(await go()).toEqual({ code: 2, output: { ledger: "unavailable", stage: "claims" } });
      f.faults.hold = "";
      // Distinguish validly encrypted data from a valid observer statement.
      await withJournal(f.dir, f.release, false, async (store) => {
        const plan = (await store.cas<Slot>("observer.cli.slots.v1").get("demo"))!.plan;
        const checkpoints = store.cas<Omit<Observation, "witness">>("observer.statement.v1");
        const signed = (await checkpoints.get(plan.id))!;
        signed.records[1] = signed.records[0]!;
        await checkpoints.put(plan.id, signed);
      });
      expect(await go()).toEqual({ code: 1, output: { ledger: "unverified", stage: "journal" } });
    }),
  30000,
);
