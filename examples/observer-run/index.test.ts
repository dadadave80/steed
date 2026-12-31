// SPDX-License-Identifier: GPL-3.0-only
import { expect, test } from "bun:test";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { asHex } from "@steed/chain";
import { verifyObservation } from "@steed/observer";
import { parseArchive } from "@steed/sdk";
import { testnetRpc } from "@steed/sdk/rpc";
import { fixture, forget, pin } from "../../packages/sdk/test/fixture";
import { scenario } from "./fixture";
import { cli, failure } from "./index";
import { journal } from "./journal";
import { checkedArchive } from "./receipt";
import { withJournal } from "./storage";

async function child(cwd: string, file: string, ...args: string[]) {
  const task = Bun.spawn({
    cmd: [process.execPath, join(import.meta.dir, file), ...args],
    cwd,
    env: {},
    stdout: "pipe",
    stderr: "pipe",
    timeout: 15000,
  });
  const [code, stdout, stderr] = await Promise.all([
    task.exited,
    new Response(task.stdout).text(),
    new Response(task.stderr).text(),
  ]);
  expect(stderr).toBe("");
  expect(code).toBe(0);
  return JSON.parse(stdout);
}

test("an aged-out settlement asks for more history instead of accusing the evidence", async () => {
  const f = fixture({ source: "observer", close: true });
  const { settlement } = testnetRpc(f.reader, pin);
  expect((await checkedArchive([f.bundle], { pin, settlement })).checks.ledger).toBe("confirmed");
  f.reader.getTransaction = forget();
  await expect(checkedArchive([f.bundle], { pin, settlement })).rejects.toMatchObject({
    code: "HISTORY_UNAVAILABLE",
  });
});

test("CLI requires explicit Testnet consent on each write and rejects user-selected targets", async () => {
  expect(await cli([])).toContain("Testnet only");
  for (const command of ["initial", "repair", "close"]) {
    await expect(cli([command])).rejects.toMatchObject({ code: "CONFIRM" });
    await expect(
      cli([command, "--confirm-testnet-writes", "--run", "../invalid"]),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  }
  for (const flag of ["--recipient", "--secret", "--endpoint", "--network"]) {
    await expect(cli(["initial", "--confirm-testnet-writes", flag, "private"])).rejects.toBeDefined();
  }
  expect(JSON.stringify(failure(Error("forbidden-value")))).not.toContain("forbidden-value");
});

test(
  "signed classic payments, attestation, linked 3 + 1 claims and clean-process verification",
  async () =>
    scenario(async (f) => {
      const first = await f.invoke("initial");
      expect(first).toMatchObject({
        network: "testnet",
        source: "observer",
        providerPayments: 3,
        providerPaidXlm: "30",
        revision: 1,
        latestDeltaXlm: "3",
        feeReserveXlm: { released: "3", held: "1", returned: "0" },
        checks: {
          source: "pinned",
          proof: "valid",
          economics: "valid",
          ledger: "confirmed",
          freshness: "latest",
        },
      });
      expect(await f.invoke("initial")).toEqual(first);
      await expect(f.invoke("close")).rejects.toMatchObject({ code: "NOT_READY" });
      const final = await f.invoke("repair");
      expect(final).toMatchObject({
        providerPayments: 4,
        providerPaidXlm: "40",
        revision: 2,
        latestDeltaXlm: "1",
        feeReserveXlm: { released: "4", held: "0", returned: "0" },
        checks: { proof: "valid", economics: "valid", ledger: "confirmed", freshness: "latest" },
      });
      expect(await f.invoke("repair")).toEqual(final);
      expect(await f.invoke("initial")).toEqual(final);
      expect(f.order).toEqual([
        "fund",
        "pay-1",
        "pay-2",
        "pay-3",
        "observe",
        "claim",
        "pay-4",
        "observe",
        "claim",
      ]);
      expect(new Set(f.payments.map((tx) => asHex(tx.hash()))).size).toBe(4);
      expect(f.signed.map((tx) => tx.source)).toEqual([
        f.release.deployment.sponsor,
        ...Array(4).fill(f.release.accounts.relayPayer.publicKey()),
      ]);
      const path = join(f.base, final.archive!);
      const text = readFileSync(path, "utf8");
      expect(statSync(path).mode & 0o077).toBe(0);
      const archive = parseArchive(JSON.parse(text));
      expect(archive.receipt.principal).toBeNull();
      expect(archive.receipt.previous).toBe(archive.history[0]!.publicId);
      expect(archive.history[0]?.confirmed?.hash).toBe(first.settlementHash!);
      expect(archive.receipt.confirmed?.hash).toBe(final.settlementHash!);
      const { plan } = await withJournal(f.dir, f.release, false, (store) =>
        journal(store, f.release, "demo", "status"),
      );
      const db = readFileSync(join(f.base, "journal.sqlite"));
      for (const value of [
        plan.policySalt,
        ...plan.salts,
        ...plan.recipients,
        ...f.payments.map((tx) => asHex(tx.hash())),
        f.release.accounts.worker.secret(),
      ]) {
        expect(text).not.toContain(value);
        expect(JSON.stringify(final)).not.toContain(value);
        if (plan.salts.includes(value) || value === plan.policySalt)
          expect(db.includes(value)).toBe(false);
      }
      f.faults.offline = true;
      expect((await f.invoke("status")).checks).toMatchObject({
        proof: "valid",
        ledger: "unavailable",
        freshness: "unknown",
      });
      const status = await child(f.dir, "index.ts", "status", "--directory", f.dir);
      expect(status.archive).toBe(final.archive);
      expect(status.checks).toMatchObject({ proof: "valid", ledger: "unavailable" });
      // Only the public pin and the receipt archive are passed to the verifier.
      const independent = await child(
        f.dir,
        "../verify-receipt/index.ts",
        "check",
        "--file",
        path,
        "--pin",
        join(f.dir, "deployment.json"),
      );
      expect(independent.checks).toMatchObject({
        proof: "valid",
        economics: "valid",
        ledger: "unavailable",
      });
    }),
  30000,
);

test(
  "encrypted claim and both observer signatures survive a lost response and filing expiry",
  async () =>
    scenario(async (f) => {
      f.faults.interrupt = "claim";
      await expect(f.invoke("initial")).rejects.toMatchObject({ code: "PENDING_CHAIN" });
      const saved = await withJournal(f.dir, f.release, false, async (store) => {
        const pending = await journal(store, f.release, "demo", "status");
        return pending.current();
      });
      const proof = saved.pending?.step;
      if (proof?.kind !== "claim" || !saved.state?.observation) throw Error("Missing sealed claim");
      const snapshot = saved.state.observation;
      expect(verifyObservation(snapshot, f.release.deployment)).toBe(true);
      const changed = structuredClone(snapshot);
      changed.records[0]!.hash = "a".repeat(64);
      expect(verifyObservation(changed, f.release.deployment)).toBe(false);
      expect(readFileSync(join(f.base, "journal.sqlite")).includes(snapshot.auditSignature)).toBe(false);
      expect((await f.invoke("status")).pending).toBe("claim");
      f.retry();
      f.controls.now = saved.state.agreement.claimEnd + 1;
      const recovered = await f.invoke("initial");
      const archive = parseArchive(await Bun.file(join(f.base, recovered.archive!)).json());
      expect(archive.receipt.proof).toEqual(proof.bundle);
      await expect(f.invoke("repair")).rejects.toMatchObject({ code: "EXPIRED" });
      const closed = await f.invoke("close");
      expect(closed.feeReserveXlm).toEqual({ released: "3", held: "0", returned: "1" });
      expect(closed.latestAction).toBe("close");
      expect(await f.invoke("close")).toEqual(closed);
      expect(f.order.filter((m) => m === "claim")).toHaveLength(1);
      expect(f.order.filter((m) => m === "close")).toHaveLength(1);
      expect(f.payments).toHaveLength(3);
    }),
  15000,
);

test(
  "after work expiry reconcile only timely payments and file their actual count",
  async () =>
    scenario(async (f) => {
      f.faults.interrupt = "pay-2";
      await expect(f.invoke("initial")).rejects.toMatchObject({ code: "PENDING_CHAIN" });
      const status = await f.invoke("status");
      f.retry();
      f.controls.now = status.workEnd;
      const partial = await f.invoke("initial");
      expect(partial.providerPayments).toBe(2);
      expect(partial.feeReserveXlm).toEqual({ released: "2", held: "2", returned: "0" });
      expect(f.order).toEqual(["fund", "pay-1", "pay-2", "observe", "claim"]);
      f.controls.now = status.claimEnd;
      const closed = await f.invoke("close");
      expect(closed.feeReserveXlm).toEqual({ released: "2", held: "0", returned: "2" });
    }),
  15000,
);

test(
  "an ambiguous fourth transfer blocks replacement and release until its exact hash resolves",
  async () =>
    scenario(async (f) => {
      const first = await f.invoke("initial");
      f.faults.interrupt = "pay-4";
      await expect(f.invoke("repair")).rejects.toMatchObject({ code: "PENDING_CHAIN" });
      f.controls.now = first.claimEnd + 1;
      await expect(f.invoke("close")).rejects.toMatchObject({ code: "PENDING_CHAIN" });
      expect(f.order.at(-1)).toBe("pay-4");
      f.retry();
      const closed = await f.invoke("close");
      expect(closed.providerPayments).toBe(4);
      expect(closed.feeReserveXlm).toEqual({ released: "3", held: "0", returned: "1" });
      expect(f.order).toEqual(["fund", "pay-1", "pay-2", "pay-3", "observe", "claim", "pay-4", "close"]);
    }),
  15000,
);

test(
  "the funded source, payment hash, network and provision epoch must match",
  async () =>
    scenario(async (f) => {
      const correct = f.controls.network;
      f.controls.network = "other";
      await expect(f.invoke("initial")).rejects.toMatchObject({ code: "WRONG_NETWORK" });
      f.controls.network = correct;
      f.controls.ledger--;
      await expect(f.invoke("initial")).rejects.toMatchObject({ code: "ROLLBACK" });
      f.controls.ledger++;
      expect(f.order).toHaveLength(0);
      f.faults.wrongSource = true;
      await expect(f.invoke("initial")).rejects.toMatchObject({ code: "SOURCE_MISMATCH" });
      expect(f.order).toEqual(["fund"]);
      f.faults.wrongSource = false;
      f.faults.duplicate = true;
      await expect(f.invoke("initial")).rejects.toMatchObject({ code: "UNTRUSTED_EVIDENCE" });
      expect(f.order).toEqual(["fund", "pay-1", "pay-2", "pay-3"]);
      f.faults.duplicate = false;
      f.retry();
      const recovered = await f.invoke("initial");
      expect(recovered.providerPayments).toBe(3);
      expect(f.payments).toHaveLength(3);
    }),
  15000,
);

test(
  "lost funding, then lost refund, recover from the same encrypted journal without an extra debit",
  async () =>
    scenario(async (f) => {
      f.faults.interrupt = "fund";
      await expect(f.invoke("initial")).rejects.toMatchObject({ code: "PENDING_CHAIN" });
      expect(f.order).toEqual(["fund"]);
      f.retry();
      f.controls.now += 901;
      await expect(f.invoke("initial")).rejects.toMatchObject({ code: "EXPIRED" });
      f.faults.interrupt = "close";
      await expect(f.invoke("close")).rejects.toMatchObject({ code: "PENDING_CHAIN" });
      f.retry();
      const closed = await f.invoke("close");
      expect(closed.feeReserveXlm).toEqual({ released: "0", held: "0", returned: "4" });
      expect(closed.checks).toMatchObject({
        proof: "not-required",
        ledger: "confirmed",
        economics: "valid",
      });
      expect(f.order).toEqual(["fund", "close"]);
    }),
  15000,
);

test(
  "a preflight failure preserves a proof and an expired unsent claim yields to the refund",
  async () =>
    scenario(async (f) => {
      f.faults.failedSimulation = "fund";
      await expect(f.invoke("initial")).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
      expect(f.order).toHaveLength(0);
      f.faults.failedSimulation = "claim";
      await expect(f.invoke("initial")).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
      const status = await f.invoke("status");
      expect(status.pending).toBe("claim");
      expect(status.revision).toBe(0);
      expect(f.order).toEqual(["fund", "pay-1", "pay-2", "pay-3", "observe"]);
      f.controls.now = status.claimEnd + 1;
      f.faults.failedSimulation = "";
      const closed = await f.invoke("close");
      expect(closed.providerPayments).toBe(3);
      expect(closed.feeReserveXlm).toEqual({ released: "0", held: "0", returned: "4" });
      expect(f.order.filter((m) => m === "claim")).toHaveLength(0);
    }),
  15000,
);

test(
  "attestation resumes after a lost response and the original claim proof survives a brief outage",
  async () =>
    scenario(async (f) => {
      f.faults.interrupt = "observe";
      await expect(f.invoke("initial")).rejects.toMatchObject({ code: "PENDING_CHAIN" });
      f.retry();
      f.faults.failedSimulation = "claim";
      await expect(f.invoke("initial")).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
      const pending = await withJournal(f.dir, f.release, false, async (store) => {
        const j = await journal(store, f.release, "demo", "status");
        return (await j.current()).pending?.step;
      });
      if (pending?.kind !== "claim") throw Error("Expected an encrypted claim");
      f.faults.failedSimulation = "";
      const current = await f.invoke("initial");
      const a = parseArchive(await Bun.file(join(f.base, current.archive!)).json());
      expect(a.receipt.proof).toEqual(pending.bundle);
      expect(f.order).toEqual(["fund", "pay-1", "pay-2", "pay-3", "observe", "claim"]);
    }),
  15000,
);

test(
  "a private journal has a single writer and cannot replace the signed recipient list",
  async () =>
    scenario(async (f) => {
      f.faults.failedSimulation = "fund";
      await expect(f.invoke("initial")).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
      f.faults.failedSimulation = "";
      await withJournal(f.dir, f.release, false, async (store) => {
        const busy = Bun.spawn({
          cmd: [process.execPath, join(import.meta.dir, "index.ts"), "status", "--directory", f.dir],
          cwd: f.dir,
          env: {},
          stdout: "pipe",
          stderr: "pipe",
          timeout: 10000,
        });
        expect(await busy.exited).toBe(1);
        expect(await new Response(busy.stdout).text()).toBe("");
        expect(await new Response(busy.stderr).json()).toMatchObject({ code: "OPERATION_PENDING" });
        const active = await journal(store, f.release, "demo", "status");
        const original = f.release.authorities.recipients;
        const mutated = {
          ...f.release,
          authorities: {
            ...f.release.authorities,
            recipients: [original[1]!, original[0]!, original[2]!, original[3]!],
          },
        };
        expect(active.plan.recipients).toEqual(original);
        await expect(journal(store, mutated, "demo", "initial")).rejects.toMatchObject({
          code: "SOURCE_MISMATCH",
        });
      });
      expect(f.order).toHaveLength(0);
    }),
  15000,
);

const mixed = { run: "mixed-01", mixed: true };

test("mixed mode needs an explicit name and fresh write authorization", async () => {
  expect(await cli(["--help"])).toContain("0.1 XLM");
  for (const command of ["initial", "repair", "close"]) {
    await expect(cli([command, "--mixed", "--confirm-testnet-writes"])).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    await expect(cli([command, "--mixed", "--run", mixed.run])).rejects.toMatchObject({
      code: "CONFIRM",
    });
  }
  await expect(cli(["status", "--run", mixed.run, "--mixed", "--mixed"])).rejects.toMatchObject({
    code: "BAD_REQUEST",
  });
});

test(
  "mixed provider ledger proves 3 of 4 and 4 of 5 with one separate 0.1 XLM payment",
  async () =>
    scenario(async (f) => {
      const first = await f.invoke("initial", mixed);
      expect(first).toMatchObject({
        mode: "mixed",
        providerPayments: 4,
        providerPaidXlm: "30.1",
        stipendPayments: 3,
        stipendPaidXlm: "30",
        unrelatedPayments: 1,
        unrelatedPaidXlm: "0.1",
        unrelatedFeeXlm: "0",
        claimedRecords: 4,
        matchedRecords: 3,
        latestDeltaXlm: "3",
        revision: 1,
        feeReserveXlm: { released: "3", held: "1", returned: "0" },
        checks: { ledger: "confirmed", proof: "valid", economics: "valid", freshness: "latest" },
      });
      expect(await f.invoke("initial", mixed)).toEqual(first);
      await expect(f.invoke("initial", { run: mixed.run })).rejects.toMatchObject({
        code: "SOURCE_MISMATCH",
      });
      await expect(f.invoke("repair", { run: mixed.run })).rejects.toMatchObject({
        code: "SOURCE_MISMATCH",
      });
      const last = await f.invoke("repair", mixed);
      expect(last).toMatchObject({
        mode: "mixed",
        providerPayments: 5,
        providerPaidXlm: "40.1",
        stipendPayments: 4,
        stipendPaidXlm: "40",
        unrelatedPayments: 1,
        unrelatedPaidXlm: "0.1",
        unrelatedFeeXlm: "0",
        claimedRecords: 5,
        matchedRecords: 4,
        latestDeltaXlm: "1",
        revision: 2,
        feeReserveXlm: { released: "4", held: "0", returned: "0" },
        checks: { ledger: "confirmed", proof: "valid", economics: "valid", freshness: "latest" },
      });
      expect(await f.invoke("repair", mixed)).toEqual(last);
      expect(await f.invoke("initial", mixed)).toEqual(last);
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
      const targets = [...f.release.authorities.recipients];
      targets.splice(2, 0, f.release.accounts.reportBuyer.publicKey());
      expect(f.payments).toHaveLength(5);
      for (const [index, tx] of f.payments.entries()) {
        expect(tx.source).toBe(f.release.deployment.worker);
        expect(tx.operations).toHaveLength(1);
        expect(tx.operations[0]).toMatchObject({
          type: "payment",
          destination: targets[index],
          amount: index === 2 ? "0.1000000" : "10.0000000",
        });
        expect(tx.fee).toBe("100");
        expect(tx.memo.type).toBe("hash");
      }
      const { plan } = await withJournal(f.dir, f.release, false, (store) =>
        journal(store, f.release, mixed.run, "status", true),
      );
      const tickets = f.payments.map((tx) => asHex(tx.memo.value as Uint8Array));
      expect(new Set(tickets).size).toBe(5);
      expect(plan.funding.plan.tickets).toHaveLength(4);
      expect(plan.funding.plan.tickets).not.toContain(tickets[2]);
      const path = join(f.base, last.archive!);
      const text = readFileSync(path, "utf8");
      const archive = parseArchive(JSON.parse(text));
      expect(archive.history[0]).toMatchObject({
        principal: null,
        outcome: 3,
        evidence: { count: 4 },
        delta: "30000000",
      });
      expect(archive.receipt).toMatchObject({
        principal: null,
        outcome: 4,
        evidence: { count: 5 },
        delta: "10000000",
      });
      for (const item of [
        ...targets,
        ...tickets,
        ...f.payments.map((tx) => asHex(tx.hash())),
        plan.policySalt,
      ]) {
        expect(text).not.toContain(item);
        expect(JSON.stringify(last)).not.toContain(item);
      }
      f.faults.offline = true;
      const status = await child(
        f.dir,
        "index.ts",
        "status",
        "--run",
        mixed.run,
        "--mixed",
        "--directory",
        f.dir,
      );
      expect(status).toMatchObject({
        archive: last.archive,
        providerPaidXlm: "40.1",
        matchedRecords: 4,
        checks: { proof: "valid", ledger: "unavailable" },
      });
      const independent = await child(
        f.dir,
        "../verify-receipt/index.ts",
        "check",
        "--file",
        path,
        "--pin",
        join(f.dir, "deployment.json"),
      );
      expect(independent.checks).toMatchObject({
        proof: "valid",
        economics: "valid",
        ledger: "unavailable",
      });
    }),
  30000,
);

test(
  "an ambiguous unrelated transfer cannot be replaced, dropped or resubmitted on close",
  async () =>
    scenario(async (f) => {
      f.faults.interrupt = "pay-unrelated";
      await expect(f.invoke("initial", mixed)).rejects.toMatchObject({ code: "PENDING_CHAIN" });
      const pending = await f.invoke("status", mixed);
      expect(pending).toMatchObject({
        pending: "unrelated",
        providerPaidXlm: "20",
        unrelatedPayments: 0,
      });
      await expect(f.invoke("initial", { run: mixed.run })).rejects.toMatchObject({
        code: "SOURCE_MISMATCH",
      });
      f.controls.now = pending.claimEnd + 1;
      await expect(f.invoke("close", mixed)).rejects.toMatchObject({ code: "PENDING_CHAIN" });
      f.retry();
      const closed = await f.invoke("close", mixed);
      expect(closed).toMatchObject({
        providerPaidXlm: "20.1",
        unrelatedPaidXlm: "0.1",
        feeReserveXlm: { released: "0", held: "0", returned: "4" },
      });
      expect(f.order).toEqual(["fund", "pay-1", "pay-2", "pay-unrelated", "close"]);
    }),
  15000,
);

test(
  "a late filing after the extra payment earns only the two confirmed stipends",
  async () =>
    scenario(async (f) => {
      f.faults.interrupt = "pay-unrelated";
      await expect(f.invoke("initial", mixed)).rejects.toMatchObject({ code: "PENDING_CHAIN" });
      const pending = await f.invoke("status", mixed);
      f.retry();
      f.controls.now = pending.workEnd;
      const partial = await f.invoke("initial", mixed);
      expect(partial).toMatchObject({
        claimedRecords: 3,
        matchedRecords: 2,
        providerPaidXlm: "20.1",
        unrelatedFeeXlm: "0",
        latestDeltaXlm: "2",
      });
      await expect(f.invoke("repair", mixed)).rejects.toMatchObject({ code: "EVIDENCE_INCOMPLETE" });
      f.controls.now = pending.claimEnd;
      const closed = await f.invoke("close", mixed);
      expect(closed.feeReserveXlm).toEqual({ released: "2", held: "0", returned: "2" });
      expect(f.order).toEqual(["fund", "pay-1", "pay-2", "pay-unrelated", "observe", "claim", "close"]);
    }),
  15000,
);

test(
  "standard and mixed journals stay isolated in one provisioned release",
  async () =>
    scenario(async (f) => {
      const plain = await f.invoke("initial");
      await expect(f.invoke("initial", { mixed: true })).rejects.toMatchObject({
        code: "SOURCE_MISMATCH",
      });
      expect(f.payments).toHaveLength(3);
      const other = await f.invoke("initial", mixed);
      expect(other.agreementId).not.toBe(plain.agreementId);
      expect(other.archive).not.toBe(plain.archive);
      expect(f.payments).toHaveLength(7);
      expect(new Set(f.payments.map((tx) => asHex(tx.hash()))).size).toBe(7);
      expect(await f.invoke("initial")).toEqual(plain);
      expect(await f.invoke("initial", mixed)).toEqual(other);
      expect(f.payments).toHaveLength(7);
    }),
  20000,
);
