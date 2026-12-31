// SPDX-License-Identifier: GPL-3.0-only
import { expect, spyOn, test } from "bun:test";
import { mkdtemp, rmdir, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  missionEvidenceRoot,
  missionPolicyRoot,
  paymentEvidenceRoot,
  paymentPolicyRoot,
} from "@steed/prover";
import { exampleMission, examplePayments } from "@steed/prover/fixtures";
import { agreementActions } from "@steed/sdk";
import { archiveReceipt, checkArchive } from "@steed/sdk/check";
import { testnetRpc } from "@steed/sdk/rpc";
import { rpc } from "@stellar/stellar-sdk";
import { fixture, forget, pin } from "../../packages/sdk/test/fixture";
import { exitCode, run } from "./index";
import { proofAdapter } from "./proof";

test("a fresh process verifies a real mission proof offline and refuses a changed amount or proof", async () => {
  const w = exampleMission();
  const roots = {
    policyRoot: missionPolicyRoot(w.reference, w.policySalt),
    evidenceRoot: missionEvidenceRoot(w.samples, w.evidenceSalt),
  };
  const adapter = await proofAdapter(pin);
  const initial = fixture(roots);
  const state = agreementActions(pin, initial.plan).at(initial.before, 300);
  const { bundle: claimProof } = await state.proveClaim(adapter.policy(state.registration), w);
  const f = fixture({ ...roots, claimProof });
  const r = f.bundle;
  expect(
    await checkArchive(r, {
      pin,
      proof: adapter.check,
      settlement: testnetRpc(f.reader, pin).settlement,
    }),
  ).toEqual({
    source: "pinned",
    proof: "valid",
    economics: "valid",
    ledger: "confirmed",
    freshness: "latest",
  });
  expect(await adapter.verify(r)).toBe(true);
  expect(await adapter.check("mission", claimProof, pin.payments.keyHash)).toBe(false);
  const dir = await mkdtemp(join(tmpdir(), "steed-receipt-"));
  const json = join(dir, "bundle.json");
  const deployment = join(dir, "pin.json");
  const verify = async (input: unknown) => {
    await Bun.write(json, JSON.stringify(input));
    const child = Bun.spawn({
      cmd: [
        process.execPath,
        join(import.meta.dir, "index.ts"),
        "check",
        "--file",
        json,
        "--pin",
        deployment,
      ],
      cwd: dir,
      env: {},
      stdout: "pipe",
      stderr: "pipe",
      timeout: 12_000,
    });
    const [code, out, error] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    return { code, out, error };
  };
  try {
    await Bun.write(deployment, JSON.stringify(pin));
    const good = await verify(r);
    expect(good.error).toBe("");
    expect(good.code).toBe(0);
    expect(JSON.parse(good.out)).toMatchObject({
      mode: "proof-only",
      checks: { proof: "valid", economics: "valid", ledger: "unavailable", freshness: "unknown" },
    });
    expect(good.out).not.toContain(w.policySalt);
    const changed = structuredClone(r);
    changed.proof!.publicSignals[3] = "0";
    const wrong = await verify(changed);
    expect(wrong.code).toBe(1);
    expect(JSON.parse(wrong.out).checks.proof).toBe("invalid");
    const amount = await verify({ ...r, delta: "1" });
    expect(amount.code).toBe(1);
    expect(JSON.parse(amount.error)).toEqual({ error: "INVALID_RECEIPT" });
    await Bun.write(deployment, JSON.stringify({ ...pin, network: "local" }));
    await expect(
      run(["check", "--pin", deployment, "--file", json, "--rpc", "https://example.test"]),
    ).rejects.toMatchObject({ code: "WRONG_NETWORK" });
  } finally {
    await unlink(deployment);
    await unlink(json);
    await rmdir(dir);
  }
}, 30_000);

test("an unrelated observer payment changes the private record root, earns no fee and survives repair", async () => {
  const adapter = await proofAdapter(pin);
  const reconcile = async (repaired: boolean, extra: boolean) => {
    const w = examplePayments(repaired);
    const firstThree = w.records.slice(0, 3);
    const records = [
      ...firstThree,
      ...(extra ? ["99".repeat(32)] : []),
      ...(repaired ? [w.records[3]!] : []),
    ];
    const { bundle } = fixture({
      source: "observer",
      prior: repaired,
      unrelated: extra ? 1 : 0,
      policyRoot: paymentPolicyRoot(w.tickets, w.policySalt),
      tickets: [...w.tickets],
      evidenceRoot: paymentEvidenceRoot(records),
    });
    bundle.proof = await adapter.prove({ ...w, records }, bundle.context);
    expect(await adapter.verify(bundle)).toBe(true);
    expect(bundle.proof.publicSignals[0]).toBe(repaired ? "4" : "3");
    return bundle;
  };
  const plain = await reconcile(false, false);
  const extra = await reconcile(false, true);
  const complete = await reconcile(true, true);
  expect(plain.evidence?.root).not.toBe(extra.evidence?.root);
  expect(plain.fees).toEqual(extra.fees);
  expect(extra.evidence?.count).toBe(4);
  expect(complete.evidence?.count).toBe(5);
  expect(complete.delta).toBe("10000000");
  const archive = await archiveReceipt(complete, async () => extra);
  expect(await checkArchive(archive, { pin, proof: adapter.check })).toMatchObject({
    source: "pinned",
    proof: "valid",
    economics: "valid",
    ledger: "unavailable",
  });
  expect(JSON.stringify(archive)).not.toContain("99".repeat(32));
  expect(JSON.stringify(archive)).not.toContain(examplePayments().policySalt);
}, 30_000);

test("a contract record passes on its own terms, and every weaker result keeps its exit code", () => {
  const passed = {
    source: "pinned",
    proof: "valid",
    economics: "valid",
    ledger: "confirmed",
    freshness: "latest",
  } as const;
  expect(exitCode(passed, true)).toBe(0);
  expect(exitCode({ ...passed, ledger: "recorded" }, true)).toBe(0);
  expect(exitCode({ ...passed, ledger: "recorded", freshness: "historical" }, true)).toBe(0);
  expect(exitCode({ ...passed, ledger: "recorded", freshness: "unknown" }, true)).toBe(2);
  expect(exitCode({ ...passed, ledger: "recorded", proof: "unavailable" }, true)).toBe(2);
  expect(exitCode({ ...passed, ledger: "unavailable", freshness: "unknown" }, true)).toBe(2);
  expect(exitCode({ ...passed, ledger: "mismatch", freshness: "unknown" }, true)).toBe(1);
  expect(exitCode({ ...passed, ledger: "recorded", proof: "invalid" }, true)).toBe(1);
});

test("a passing contract record prints that the hash was not checked", async () => {
  const f = fixture({ close: true });
  const dir = await mkdtemp(join(tmpdir(), "steed-record-"));
  const json = join(dir, "bundle.json");
  const deployment = join(dir, "pin.json");
  let forgotten = false;
  const spies = [
    spyOn(rpc.Server.prototype, "getNetwork").mockImplementation(f.reader.getNetwork),
    spyOn(rpc.Server.prototype, "getLedgerEntries").mockImplementation(f.reader.getLedgerEntries),
    spyOn(rpc.Server.prototype, "getTransaction").mockImplementation(async (hash) =>
      forgotten ? forget()(hash) : f.transaction,
    ),
  ];
  const check = () =>
    run(["check", "--file", json, "--pin", deployment, "--rpc", "https://offline.invalid"]);
  try {
    await Bun.write(json, JSON.stringify(f.bundle));
    await Bun.write(deployment, JSON.stringify(pin));
    const confirmed = await check();
    expect(confirmed).toMatchObject({ code: 0, output: { checks: { ledger: "confirmed" } } });
    expect(confirmed.output).not.toHaveProperty("note");
    forgotten = true;
    expect(await check()).toMatchObject({
      code: 0,
      output: {
        checks: { ledger: "recorded", freshness: "latest" },
        note: expect.stringContaining("its hash and event were not checked"),
      },
    });
  } finally {
    for (const spy of spies) spy.mockRestore();
    await unlink(deployment);
    await unlink(json);
    await rmdir(dir);
  }
});

test("CLI rejects ambiguous modes, remote file paths and a receipt-provided trust root", async () => {
  for (const args of [
    [],
    ["check", "--file", "r.json"],
    ["check", "--file", "r.json", "--pin", "a", "--pin", "b"],
    ["export", "--origin", "https://example.test", "--id", "id", "--rpc", "https://example.test"],
    ["check", "--file", "r.json", "--pin", "https://example.test/deployment.json"],
    ["check", "--file", "r.json", "--pin", "pin.json", "--origin", "https://example.test"],
  ])
    await expect(run(args)).rejects.toThrow();
});
