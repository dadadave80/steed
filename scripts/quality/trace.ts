// SPDX-License-Identifier: GPL-3.0-only
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { sha256 } from "@steed/prover/artifacts";
import { digestLimbs } from "@steed/prover/signals";
import { claimContext, deployment, type ProofBundle, type Receipt, receipt } from "@steed/schema";
import { checkArchive, type ProofCheck, parseArchive, ReceiptError } from "@steed/sdk/check";
import { LedgerError, testnetPin } from "@steed/sdk/rpc";
import { proofAdapter } from "../../examples/verify-receipt/proof";
import { type TraceReader, testnetReader, traceLedger } from "./trace-ledger";

const usage = "bun scripts/quality/trace.ts --pin <deployment.json> --receipt <export.json> [--network]";
class UsageError extends Error {}

function parse(args: string[]) {
  let network = false;
  const files = new Map<string, string>();
  for (let i = 0; i < args.length; i++) {
    const k = args[i]!;
    if (k === "--network" && !network) {
      network = true;
      continue;
    }
    const path = args[++i];
    if (
      (k !== "--pin" && k !== "--receipt") ||
      files.has(k) ||
      !path ||
      path.startsWith("-") ||
      !path.endsWith(".json") ||
      /^[a-z][\w+.-]*:/i.test(path)
    )
      throw new UsageError();
    files.set(k, path);
  }
  if (files.size !== 2) throw new UsageError();
  return { network, pin: files.get("--pin")!, receipt: files.get("--receipt")! };
}

// A public JSON file only. No stdin, URL, process environment, secret directory scan or wallet.
function read(path: string, limit: number): unknown {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const file = fstatSync(fd);
    if (!file.isFile() || !file.size || file.size > limit) throw new Error();
    return JSON.parse(readFileSync(fd, "utf8"));
  } finally {
    closeSync(fd);
  }
}

const otherPrior = (revision: number) => (revision > 1 ? revision - 2 : 1);

async function control(r: Receipt, check: ProofCheck): Promise<ProofBundle | null> {
  // Change one stroop in a copy. This local schema check also covers a proof-free refund.
  const altered = { ...r.fees, paid: String(BigInt(r.fees.paid) + 1n) };
  if (receipt.safeParse({ ...r, fees: altered }).success) throw new ReceiptError("INVALID_RECEIPT");
  if (!r.proof || !r.evidence) return null;
  // Bind the same proof to a different revision of this exact agreement. A correction
  // uses the stale prior number. For a first claim use the next number instead.
  const context = claimContext(r.agreement, otherPrior(r.revision), r.evidence);
  if (context === r.context || receipt.safeParse({ ...r, context }).success)
    throw new ReceiptError("INVALID_RECEIPT");
  const signals = r.proof.publicSignals.slice();
  [signals[4], signals[5]] = digestLimbs(context);
  const changed = { ...r.proof, publicSignals: signals };
  if (await check(r.agreement.kind, changed, r.keyHash)) throw new ReceiptError("INVALID_RECEIPT");
  return changed;
}

export async function runTrace(args: string[], connect: () => TraceReader = testnetReader) {
  const flags = parse(args);
  const pin = testnetPin(deployment.parse(read(flags.pin, 16_384)));
  const archive = read(flags.receipt, 320 * 1024);
  const { receipt: head, history } = parseArchive(archive);
  const { check } = await proofAdapter(pin);
  const local = await checkArchive(archive, { pin, proof: check });
  if (local.source !== "pinned" || local.proof === "invalid" || local.economics === "invalid")
    throw new ReceiptError("INVALID_RECEIPT");
  const base = {
    mode: flags.network ? "testnet-rpc" : "offline",
    deploymentSha256: await sha256(new TextEncoder().encode(JSON.stringify(pin))),
    setup: pin.setup,
    policy: head.agreement.kind,
    source: head.agreement.source,
    revision: head.revision,
    local: { proof: local.proof, economics: local.economics, source: local.source },
  };
  if (local.economics !== "valid" || local.proof === "unavailable")
    return { code: 2, output: { ...base, ledger: "unchecked" } };
  const comparisons = [];
  for (const r of [...history].reverse().concat(head))
    comparisons.push({ receipt: r, other: await control(r, check) });
  const trace = {
    ...base,
    revisions: comparisons.map(({ receipt: r, other }) => ({
      revision: r.revision,
      action: r.action,
      feesStroops: r.fees,
      principalStroops: r.principal,
      earnedDeltaStroops: r.delta,
      sponsorRefundStroops: String(BigInt(r.fees.refunded) + BigInt(r.principal?.refunded ?? 0)),
      claimEnd: r.agreement.claimEnd,
      settledAt: r.settledAt,
      localAlteredAmount: "rejected",
      localAlternateContext: other ? "rejected" : "not-required",
      alternatePrior: other ? otherPrior(r.revision) : null,
    })),
  };
  if (!flags.network) return { code: 0, output: { ...trace, ledger: "unchecked" } };
  try {
    const { code, result } = await traceLedger(pin, comparisons, connect());
    return { code, output: { ...trace, ledger: result } };
  } catch (error) {
    if (!(error instanceof LedgerError)) throw error;
    const unavailable = error.code === "HISTORY_UNAVAILABLE" || error.code === "RPC_UNAVAILABLE";
    return {
      code: unavailable ? 2 : 1,
      output: { ...trace, ledger: unavailable ? "unavailable" : "mismatch", error: error.code },
    };
  }
}

if (import.meta.main) {
  try {
    const { output, code } = await runTrace(Bun.argv.slice(2));
    await Bun.write(Bun.stdout, `${JSON.stringify(output, null, 2)}\n`);
    process.exit(code);
  } catch (error) {
    const badFlags = error instanceof UsageError;
    const reason =
      error instanceof ReceiptError || error instanceof LedgerError
        ? error.code
        : "INVALID_INPUT_OR_RELEASE";
    await Bun.write(Bun.stderr, `${badFlags ? usage : JSON.stringify({ error: reason })}\n`);
    process.exit(badFlags ? 64 : 1);
  }
}
