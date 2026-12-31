// SPDX-License-Identifier: GPL-3.0-only
import { beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { asHex, toInvocation } from "@steed/chain";
import {
  missionEvidenceRoot,
  missionPolicyRoot,
  paymentEvidenceRoot,
  paymentPolicyRoot,
} from "@steed/prover";
import { exampleMission, examplePayments } from "@steed/prover/fixtures";
import { TESTNET } from "@steed/schema";
import { archiveReceipt } from "@steed/sdk/check";
import { confirmedInvocation } from "@steed/sdk/rpc";
import {
  Account,
  Address,
  type rpc,
  SorobanDataBuilder,
  Transaction,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import { proofAdapter } from "../../examples/verify-receipt/proof";
import { event, type FixtureOptions, fixture, forget, pin } from "../../packages/sdk/test/fixture";
import { runTrace } from "./trace";
import { type TraceReader, transactionCost } from "./trace-ledger";

type Case = ReturnType<typeof fixture>;
let flight: Case, partial: Case, repaired: Case, refunded: Case;
beforeAll(async () => {
  const { prove } = await proofAdapter(pin);
  const mission = exampleMission();
  const opts: FixtureOptions = {
    policyRoot: missionPolicyRoot(mission.reference, mission.policySalt),
    evidenceRoot: missionEvidenceRoot(mission.samples, mission.evidenceSalt),
  };
  flight = fixture({
    ...opts,
    feeBump: true,
    claimProof: await prove(mission, fixture(opts).bundle.context),
  });
  async function payment(prior: boolean) {
    const w = examplePayments(prior);
    const opts: FixtureOptions = {
      source: "contract",
      prior,
      tickets: [...w.tickets],
      policyRoot: paymentPolicyRoot(w.tickets, w.policySalt),
      evidenceRoot: paymentEvidenceRoot(w.records),
    };
    return fixture({ ...opts, claimProof: await prove(w, fixture(opts).bundle.context) });
  }
  partial = await payment(false);
  repaired = await payment(true);
  refunded = fixture({
    source: "contract",
    prior: true,
    close: true,
    policyRoot: partial.plan.policyRoot,
    tickets: partial.plan.tickets,
    evidenceRoot: partial.bundle.evidence!.root,
  });
}, 30_000);

async function withFiles<T>(
  input: unknown,
  run: (args: string[]) => Promise<T>,
  deployment: unknown = pin,
) {
  const dir = await mkdtemp(join(tmpdir(), "steed-public-trace-"));
  const pinPath = join(dir, "deployment.json");
  const receiptPath = join(dir, "export.json");
  try {
    await Bun.write(pinPath, JSON.stringify(deployment));
    await Bun.write(receiptPath, JSON.stringify(input));
    return await run(["--pin", pinPath, "--receipt", receiptPath]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// SDK 17 RPC wire fixtures. A single snapshot serves all revisions and the newest job.
// Simulate only the two documented public verifier arguments, with no submission API.
function mock(
  rows: Case[],
  mode: "normal" | "always-true" | "restore" | "error" | "missing" | "forgotten" = "normal",
) {
  const seen = { hashes: [] as string[], simulations: [] as boolean[] };
  const reader: TraceReader = {
    getNetwork: rows[0]!.reader.getNetwork,
    async getLedgerEntries(...keys) {
      const slots = new Map<string, rpc.Api.LedgerEntryResult>();
      for (const row of rows)
        for (const item of (await row.reader.getLedgerEntries(...keys)).entries)
          slots.set(item.key.toXdr("hex"), item);
      return { latestLedger: 55, entries: [...slots.values()] };
    },
    async getTransaction(hash) {
      seen.hashes.push(hash);
      const found = rows.find((f) => f.confirmed.hash === hash);
      // A gap in retained history, or history that now starts after the settlement.
      if (!found || mode === "missing") return forget(1)(hash);
      if (mode === "forgotten") return forget()(hash);
      return found.transaction;
    },
    async getAccount(address) {
      if (address !== pin.worker) throw Error();
      return new Account(address, "9");
    },
    async simulateTransaction(tx, extra, auth) {
      if (
        !(tx instanceof Transaction) ||
        tx.source !== pin.worker ||
        tx.networkPassphrase !== TESTNET ||
        tx.signatures.length ||
        tx.operations.length !== 1 ||
        extra ||
        auth !== "enforce"
      )
        throw Error();
      const op = tx.operations[0]!;
      if (
        op.type !== "invokeHostFunction" ||
        op.source ||
        op.auth?.length ||
        op.func.type !== "hostFunctionTypeInvokeContract"
      )
        throw Error();
      const call = op.func.invokeContract;
      if (call.functionName.toString() !== "verify" || call.args.length !== 2) throw Error();
      const found = rows.find(
        (f) =>
          f.action.method === "claim" && toInvocation(f.action).args[2] === call.args[0]!.toXdr("hex"),
      );
      if (
        !found ||
        Address.fromScAddress(call.contractAddress).toString() !== found.bundle.agreement.verifier
      )
        throw Error();
      const expected = toInvocation(found.action).args[3];
      const original = call.args[1]!.toXdr("hex") === expected;
      seen.simulations.push(original);
      const base = { _parsed: true, id: "synthetic", latestLedger: 56, events: [] };
      if (!original && mode === "error") return { ...base, error: "fixture unavailable" };
      const estimated = {
        transactionData: new SorobanDataBuilder().setResources(1234, 567, 8),
        minResourceFee: "12",
      };
      const result = { auth: [], retval: xdr.ScVal.scvBool(original || mode === "always-true") };
      if (!original && mode === "restore")
        return { ...base, ...estimated, result, restorePreamble: estimated };
      return { ...base, ...estimated, result };
    },
  };
  return { seen, connect: () => reader };
}

test("T26 · local proof checks never request RPC and never serialize a proof, opening or envelope", async () => {
  const checked = await withFiles(flight.bundle, (args) =>
    runTrace(args, () => {
      throw Error("unexpected network");
    }),
  );
  expect(checked).toMatchObject({
    code: 0,
    output: {
      mode: "offline",
      ledger: "unchecked",
      policy: "mission",
      local: { proof: "valid", economics: "valid", source: "pinned" },
      revisions: [{ localAlternateContext: "rejected", earnedDeltaStroops: "750000000" }],
    },
  });
  expect(JSON.stringify(checked)).not.toMatch(/publicSignals|pi_a|envelope|witness|policySalt/);
});

test("T26 · a real synthetic mission proof matches the fee-bumped invocation and two unsigned simulations", async () => {
  const { seen, connect } = mock([flight]);
  const checked = await withFiles(flight.bundle, (args) => runTrace([...args, "--network"], connect));
  expect(checked).toMatchObject({
    code: 0,
    output: {
      ledger: {
        deployment: "verified",
        freshness: "latest",
        settlement: "confirmed",
        transactions: [
          {
            hash: flight.confirmed.hash,
            cost: {
              feeBump: true,
              chargedStroops: "100",
              declaredInstructionLimit: null,
              diagnosticCpuInstructions: null,
              componentsStroops: null,
            },
            verifierSimulation: {
              status: "passed",
              original: { returned: true, estimatedInstructionLimit: 1234 },
              changed: { returned: false },
            },
          },
        ],
      },
    },
  });
  expect(seen).toEqual({ hashes: [flight.confirmed.hash], simulations: [true, false] });
});

test("T26 · corrected payment and deadline refund both reconcile every historical revision", async () => {
  for (const last of [repaired, refunded]) {
    const archive = await archiveReceipt(last.bundle, async () => partial.bundle);
    const { seen, connect } = mock([partial, last]);
    const checked = await withFiles(archive, (args) => runTrace([...args, "--network"], connect));
    const close = last === refunded;
    expect(checked).toMatchObject({
      code: 0,
      output: {
        policy: "payments",
        revisions: [
          { earnedDeltaStroops: "30000000" },
          {
            earnedDeltaStroops: close ? "0" : "10000000",
            sponsorRefundStroops: close ? "110000000" : "0",
            localAlteredAmount: "rejected",
            alternatePrior: close ? null : 0,
          },
        ],
        ledger: {
          freshness: "latest",
          transactions: [
            { freshness: "historical", latest: 2 },
            { freshness: "latest", verifierSimulation: { status: close ? "not-required" : "passed" } },
          ],
        },
      },
    });
    expect(seen.hashes).toEqual([partial.confirmed.hash, last.confirmed.hash]);
    expect(seen.simulations).toEqual(close ? [true, false] : [true, false, true, false]);
  }
});

test("T26 · standalone close has no proof and a valid older claim stays historical", async () => {
  const single = fixture({ close: true });
  const server = mock([single]);
  const closed = await withFiles(single.bundle, (args) =>
    runTrace([...args, "--network"], server.connect),
  );
  expect(closed).toMatchObject({
    code: 0,
    output: { local: { proof: "not-required" }, revisions: [{ sponsorRefundStroops: "1000000000" }] },
  });
  expect(server.seen.simulations).toBeEmpty();
  const { connect } = mock([partial, refunded]);
  const prior = await withFiles(partial.bundle, (args) => runTrace([...args, "--network"], connect));
  expect(prior).toMatchObject({ code: 0, output: { ledger: { freshness: "historical" } } });
});

test("T26 · altered public context, stale proof, unrelated history and extra private fields fail before RPC", async () => {
  let opened = false;
  const run = (args: string[]) =>
    runTrace([...args, "--network"], () => {
      opened = true;
      throw Error();
    });
  for (const input of [
    { ...flight.bundle, context: "a".repeat(64) },
    { ...flight.bundle, fees: { ...flight.bundle.fees, paid: "750000001" } },
    { ...repaired.bundle, proof: partial.bundle.proof },
    { ...flight.bundle, proof: { ...flight.bundle.proof!, proof: partial.bundle.proof!.proof } },
    { ...flight.bundle, privateData: "private-fixture" },
    { format: "steed-receipt-v1", receipt: repaired.bundle, history: [flight.bundle] },
  ])
    await expect(withFiles(input, run)).rejects.toThrow();
  await expect(
    withFiles(flight.bundle, run, { ...pin, credentials: "private-fixture" }),
  ).rejects.toThrow();
  await expect(withFiles(flight.bundle, run, { ...pin, network: "local" })).rejects.toThrow();
  expect((await withFiles(repaired.bundle, run)).code).toBe(2);
  expect(opened).toBeFalse();
});

test("T27 · lost RPC history, wrong network and incorrect settlement never lead to simulation", async () => {
  for (const mutation of ["network", "code", "credit", "missing"] as const) {
    const f = fixture({
      policyRoot: flight.plan.policyRoot,
      evidenceRoot: flight.bundle.evidence!.root,
      claimProof: flight.bundle.proof!,
      mutation: mutation === "missing" ? undefined : mutation,
    });
    const { connect, seen } = mock([f], mutation === "missing" ? "missing" : "normal");
    const out = await withFiles(f.bundle, (args) => runTrace([...args, "--network"], connect));
    expect(out).toMatchObject({
      code: mutation === "missing" ? 2 : 1,
      output: { ledger: mutation === "missing" ? "unavailable" : "mismatch" },
    });
    expect(seen.simulations).toBeEmpty();
  }
});

test("T27 · dropped transactions leave the contract record, without a hash, cost or confirmed label", async () => {
  const archive = await archiveReceipt(repaired.bundle, async () => partial.bundle);
  const { connect, seen } = mock([partial, repaired], "forgotten");
  const out = await withFiles(archive, (args) => runTrace([...args, "--network"], connect));
  const row = { settlement: "recorded", hash: null, ledger: 50, cost: null };
  expect(out).toMatchObject({
    code: 0,
    output: {
      ledger: {
        settlement: "recorded",
        freshness: "latest",
        transactions: [
          { ...row, freshness: "historical", verifierSimulation: { status: "passed" } },
          { ...row, freshness: "latest", verifierSimulation: { status: "passed" } },
        ],
      },
    },
  });
  expect(seen.simulations).toEqual([true, false, true, false]);
});

test("T27 · simulation failure or restore requests cannot masquerade as rejection", async () => {
  for (const mode of ["always-true", "restore", "error"] as const) {
    const { connect } = mock([flight], mode);
    const out = await withFiles(flight.bundle, (args) => runTrace([...args, "--network"], connect));
    expect(out).toMatchObject({
      code: mode === "always-true" ? 1 : 2,
      output: {
        ledger: {
          settlement: "confirmed",
          transactions: [
            { verifierSimulation: { status: mode === "always-true" ? "mismatch" : "unavailable" } },
          ],
        },
      },
    });
  }
});

test("CLI rejects ambient options, duplicate switches and remote paths", async () => {
  const files = ["--pin", "deployment.json", "--receipt", "export.json"];
  for (const args of [
    [],
    ["--pin", "pin.json"],
    [...files, "--network", "--network"],
    [...files, "--pin", "k.json"],
    [...files, "--rpc", "https://example.org"],
    ["--pin", "https://example.org/bundle.json", ...files.slice(2)],
  ]) {
    await expect(
      runTrace(args, () => {
        throw Error("attempted a connection");
      }),
    ).rejects.toThrow();
  }
});

test("T26 · separate committed charges, CPU budget and unambiguous host counters", () => {
  const { transaction } = fixture();
  const meta = transaction.resultMetaXdr;
  if (meta.type !== "v4" || !meta.value.sorobanMeta) throw Error();
  const inner = TransactionBuilder.cloneFrom(confirmedInvocation(transaction).inner, { fee: "100" })
    .setSorobanData(new SorobanDataBuilder().setResources(92000, 10, 11).setResourceFee("80").build())
    .build();
  const topics = [xdr.ScVal.scvSymbol("core_metrics"), xdr.ScVal.scvSymbol("cpu_insn")];
  const metric = (n: bigint, fromContract = false) => {
    const base = event(pin.core, topics, xdr.ScVal.scvU64(n));
    return new xdr.DiagnosticEvent({
      inSuccessfulContractCall: true,
      event: new xdr.ContractEvent({
        ...base,
        contractId: fromContract ? base.contractId : null,
        type: xdr.ContractEventType.diagnostic,
      }),
    });
  };
  const measure = (diagnosticEvents: xdr.DiagnosticEvent[], rent = 7n) => {
    const ext = xdr.SorobanTransactionMetaExt.v1(
      new xdr.SorobanTransactionMetaExtV1({
        ext: xdr.ExtensionPoint.v0(),
        totalNonRefundableResourceFeeCharged: 45n,
        totalRefundableResourceFeeCharged: 15n,
        rentFeeCharged: rent,
      }),
    );
    const changed = xdr.TransactionMeta.v4(
      new xdr.TransactionMetaV4({
        ...meta.value,
        diagnosticEvents,
        sorobanMeta: new xdr.SorobanTransactionMetaV2({
          ext,
          returnValue: meta.value.sorobanMeta!.returnValue,
        }),
      }),
    );
    return transactionCost({
      ...transaction,
      txHash: asHex(inner.hash()),
      envelopeXdr: inner.toEnvelope(),
      resultMetaXdr: xdr.TransactionMeta.fromXdr(changed.toXdr()),
    });
  };
  expect(measure([metric(888n)])).toEqual({
    feeBump: false,
    chargedStroops: "100",
    componentsStroops: { inclusion: "40", resource: "60", rentWithinResource: "7" },
    declaredInstructionLimit: 92000,
    diagnosticCpuInstructions: 888,
  });
  expect(measure([]).diagnosticCpuInstructions).toBeNull();
  expect(measure([metric(1n, true)]).diagnosticCpuInstructions).toBeNull();
  expect(measure([metric(1n), metric(2n)]).diagnosticCpuInstructions).toBeNull();
  expect(measure([metric(92001n)]).diagnosticCpuInstructions).toBeNull();
  expect(() => measure([], 16n)).toThrow();
});

test("CLI suppresses local paths, raw receipt contents and unrecognized fields on failure", async () => {
  await withFiles({ ...flight.bundle, privateData: "private-fixture" }, async (args) => {
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "trace.ts"), ...args], {
      env: {},
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(code).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).not.toContain(args[3]!);
    expect(stderr).not.toMatch(/private-fixture|privateData|pi_a|publicSignals/);
    expect(JSON.parse(stderr)).toHaveProperty("error");
  });
});
