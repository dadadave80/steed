// SPDX-License-Identifier: GPL-3.0-only
import assert from "node:assert/strict";
import { join } from "node:path";
import { allocation, type Receipt, receipt, XLM, xlm } from "@steed/schema";
import { LedgerError } from "@steed/sdk/rpc";
import { withFee } from "../../../apps/web/lib/copied-fee";
import { type SavedTransfers, savedTransfers } from "../../../apps/web/lib/sample-transfers";
import { example, sampleDigest, samplePin } from "../../../apps/web/lib/samples";
import { runTrace } from "../trace";
import { type TraceReader, testnetReader } from "../trace-ledger";
import { checkReferences, verifyTransfers } from "./transfers";

const usage = "bun --no-env-file --no-install scripts/quality/judge/index.ts [--network]";
const directory = join(import.meta.dir, "../../../apps/web/lib/samples");
const explorer = "https://stellar.expert/explorer/testnet/";
const money = (n: bigint | string) => `${xlm(n)} XLM (${n} stroops)`;
const link = (tx: { hash: string; ledger: number }) => `ledger ${tx.ledger}  ${explorer}tx/${tx.hash}`;

// Independent expected outcomes, in whole XLM. Refunds include any unspent principal.
const expected = (fees: number, principal = 0, refund = 0) => ({ fees, principal, refund });
const cases = {
  delivery: [expected(75), expected(75, 0, 25)],
  clean: [expected(100)],
  payments: [expected(3, 30), expected(4, 40)],
  "missing-handoff": [expected(0, 0, 100)],
  "partial-refund": [expected(3, 30), expected(3, 30, 11)],
  "unfiled-correction": [expected(3, 30), expected(3, 40, 1)],
};

function refund(row: Receipt) {
  return BigInt(row.fees.refunded) + BigInt(row.principal?.refunded ?? 0);
}

export function checkCase(name: keyof typeof cases, rows: Receipt[], refs: SavedTransfers) {
  checkReferences(rows, refs);
  assert.equal(rows.length, cases[name].length);
  let previous = 0n;
  for (const [i, row] of rows.entries()) {
    const target = cases[name][i]!;
    const paid = BigInt(target.fees) * XLM;
    const close = target.refund > 0;
    assert.equal(row.revision, i + 1);
    assert.equal(row.action, close ? "close" : "claim");
    assert.equal(row.agreement.source, target.principal ? "contract" : "simulator");
    assert.equal(row.delta, String(paid - previous));
    assert.deepEqual(row.fees, allocation((target.principal ? 4n : 100n) * XLM, paid, close));
    assert.deepEqual(
      row.principal,
      target.principal ? allocation(40n * XLM, BigInt(target.principal) * XLM, close) : null,
    );
    assert.equal(refund(row), BigInt(target.refund) * XLM);
    previous = paid;
  }
  if (name === "delivery") {
    const original = rows[0]!;
    assert.deepEqual(receipt.parse(withFee(original, 75)), original);
    const copy = withFee(original, 100);
    // Unlike a one-stroop arithmetic error, the 100/0 copy still balances. The proof
    // is unchanged, and its outcome only entitles this operator to 75 XLM.
    assert.equal(copy.proof, original.proof);
    assert.deepEqual(copy.fees, allocation(100n * XLM, 100n * XLM));
    assert(!receipt.safeParse(copy).success);
  }
}

type Print = (line: string) => void;
function describe(name: string, rows: Receipt[], refs: SavedTransfers, print: Print) {
  print(`\n${name}  ${rows[0]!.agreement.id}`);
  print(`  Fund ${money(refs.funding.stroops)}  ${link(refs.funding)}`);
  if (refs.seal) print(`  Flight handoff (seal)  ${money(refs.seal.stroops)}  ${link(refs.seal)}`);
  let paid = 0;
  for (const row of rows) {
    const tx = row.confirmed!;
    while (paid < refs.principal.length && refs.principal[paid]!.ledger < tx.ledger) {
      const transfer = refs.principal[paid++]!;
      print(`  Payment ${paid}  ${money(transfer.stroops)}  ${link(transfer)}`);
    }
    print(`  r${row.revision} ${row.action}  ${link(tx)}`);
    print(
      row.proof
        ? "    Proof valid · altered context rejected · altered fee rejected"
        : "    No proof required for close · altered fee rejected",
    );
    print(
      `    Fee released now ${money(row.delta)} · cumulative ${money(row.fees.paid)} · held ${money(row.fees.held)}`,
    );
    const p = row.principal;
    if (p) print(`    Principal paid ${money(p.paid)} · held ${money(p.held)}`);
    if (row.action === "close") {
      print(
        `    Sponsor refund ${money(refund(row))} · fees ${money(row.fees.refunded)} · principal ${money(p?.refunded ?? "0")}`,
      );
    }
  }
  if (name === "delivery")
    print(
      "  Local fee policy accepted 75/25 and rejected a balanced 100/0 copy with the original proof.",
    );
  if (name === "partial-refund")
    print("  No fourth transfer. The sponsor recovered its principal and the unearned fee.");
  if (name === "unfiled-correction")
    print("  The fourth transfer settled. No fourth fee was claimed, so only the fee returned.");
}

export async function runJudge(
  args: string[],
  connect: () => TraceReader = testnetReader,
  print: Print = console.log,
) {
  if (args.length > 1 || (args.length === 1 && args[0] !== "--network")) {
    print(usage);
    return args.length === 1 && args[0] === "--help" ? 0 : 64;
  }
  const reader = args.length ? connect() : null;
  print("Steed · Stellar Testnet · test-only setup · archived agreements");
  print("Amounts track escrow only. Network fees and separate tool purchases are excluded.");
  print(
    reader
      ? "Read-only RPC checks and unsigned verifier simulations. No transactions will be submitted."
      : "Offline checks cover proofs, receipt history, amounts and reference consistency. Ledger effects are unchecked. Use --network to check them.",
  );
  print(`Core ${samplePin.core}  ${explorer}contract/${samplePin.core}`);
  print(`Core Wasm SHA-256 ${samplePin.coreHash}`);
  print(`Mission verifier ${samplePin.mission.verifier}`);
  print(`Payments verifier ${samplePin.payments.verifier}`);
  print(`Verifier Wasm SHA-256 ${samplePin.verifierHash}`);
  print(`Deployment SHA-256 ${sampleDigest}`);

  let code = 0;
  const hashes = new Set<string>();
  let agreements = 0,
    revisions = 0,
    proofs = 0,
    unchecked = 0,
    undated = 0;
  for (const name of Object.keys(cases) as Array<keyof typeof cases>) {
    try {
      const { archive, head } = example(name)!;
      const rows = [...archive.history].reverse().concat(head);
      const refs = savedTransfers(head.agreement.id);
      assert(refs);
      checkCase(name, rows, refs);
      for (const tx of [
        refs.funding,
        ...(refs.seal ? [refs.seal] : refs.principal),
        ...rows.map((r) => r.confirmed!),
      ]) {
        assert(!hashes.has(tx.hash));
        hashes.add(tx.hash);
      }
      const { code: status, output } = await runTrace(
        [
          "--pin",
          join(directory, "deployment.json"),
          "--receipt",
          join(directory, `${name}.json`),
          ...args,
        ],
        () => reader!,
      );
      assert.equal(output.deploymentSha256, sampleDigest);
      if (!("revisions" in output)) {
        print(`INCONCLUSIVE ${name} · local verification unavailable`);
        if (!code) code = 2;
        continue;
      }
      const claims = rows.filter((row) => row.proof).length;
      assert.equal(output.local.proof, claims ? "valid" : "not-required");
      assert.equal(output.revisions.length, rows.length);
      for (const [i, check] of output.revisions.entries()) {
        const row = rows[i]!;
        assert.equal(check.localAlteredAmount, "rejected");
        assert.equal(check.localAlternateContext, row.proof ? "rejected" : "not-required");
        assert.deepEqual(check.feesStroops, row.fees);
        assert.deepEqual(check.principalStroops, row.principal);
        assert.equal(check.earnedDeltaStroops, row.delta);
      }
      describe(name, rows, refs, print);
      if ("error" in output) throw new LedgerError(output.error);
      if (status === 2) {
        print(`  INCONCLUSIVE ${name} · verifier simulation unavailable`);
        if (!code) code = 2;
        continue;
      }
      assert.equal(status, 0);
      if (reader) {
        const { ledger } = output;
        assert(typeof ledger === "object" && ledger.freshness === "latest");
        assert.equal(ledger.transactions.length, rows.length);
        for (const [i, tx] of ledger.transactions.entries()) {
          const row = rows[i]!;
          assert.equal(tx.hash, tx.settlement === "confirmed" ? row.confirmed!.hash : null);
          assert.equal(tx.ledger, row.confirmed!.ledger);
          assert.equal(tx.verifierSimulation?.status, row.proof ? "passed" : "not-required");
        }
        const dropped = await verifyTransfers(reader, samplePin, rows, refs);
        const missing = dropped.length + ledger.transactions.filter((tx) => !tx.hash).length;
        if (missing) {
          const moves = 1 + (refs.seal ? 1 : 0) + refs.principal.length;
          print(
            "  PASS · contract record matches these receipts · amounts, outcomes, receipt ledgers and final state.",
          );
          print(
            `  NOT CHECKED · ${missing} of ${moves + rows.length} transaction hashes · ${dropped.length} of ${moves} funding, handoff and stipend ledgers. Testnet's public history no longer holds them.`,
          );
          unchecked += missing;
          undated += dropped.length;
        } else print("  PASS · deployment, invocations, events and XLM balance changes match.");
        if (refs.seal && !dropped.includes(refs.seal))
          print("  Sensor and dock signatures match the simulated flight evidence.");
        if (claims)
          print("  Verifier simulations accepted original proofs and rejected altered contexts.");
      } else {
        print("  PASS · offline checks only");
      }
      agreements++;
      revisions += rows.length;
      proofs += claims;
    } catch (error) {
      if (
        error instanceof LedgerError &&
        ["RPC_UNAVAILABLE", "HISTORY_UNAVAILABLE"].includes(error.code)
      ) {
        print(`  INCONCLUSIVE ${name} · ${error.code}`);
        if (!code) code = 2;
      } else {
        print(
          `  FAIL ${name} · ${error instanceof LedgerError ? error.code : "archive or ledger mismatch"}`,
        );
        code = 1;
      }
    }
  }
  if (!code) {
    const counts = `${agreements} agreements · ${revisions} revisions · ${proofs} proofs`;
    if (unchecked) {
      print(
        `\nPASS · contract record · ${counts} · ${hashes.size - unchecked} of ${hashes.size} transactions confirmed`,
      );
      print(
        `Testnet's public history keeps about seven days. ${unchecked} transaction hashes, ${undated} funding, handoff and stipend ledgers, and the token movements in those transactions, were not checked.`,
      );
    } else
      print(
        `\nPASS · ${counts} · ${hashes.size} ${reader ? "transactions confirmed" : "transaction references (offline)"}`,
      );
  }
  return code;
}

if (import.meta.main) process.exit(await runJudge(Bun.argv.slice(2)));
