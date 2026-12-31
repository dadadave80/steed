// SPDX-License-Identifier: GPL-3.0-only
import { deployment } from "@steed/schema";
import { type CheckedReceipt, checkArchive, parseArchive, ReceiptError, reader } from "@steed/sdk";
import { LedgerError, testnetPin, testnetRpc } from "@steed/sdk/rpc";
import { proofAdapter } from "./proof";

const usage = `Steed · read-only receipt verification
  bun examples/verify-receipt/index.ts export --origin <origin> --id <public-id>
  bun examples/verify-receipt/index.ts check --file <json> --pin <deployment.json> [--rpc <https-url>]
  bun examples/verify-receipt/index.ts check --origin <origin> --id <public-id> --pin <deployment.json> [--rpc <https-url>]

The file check is offline unless --rpc is set. Supply a deployment pin from an independent channel.
The export command prints the complete public archive. It does not verify a settlement.`;

class UsageError extends Error {}
function parse(args: string[]) {
  const [command, ...flags] = args;
  if ((command !== "check" && command !== "export") || flags.length % 2) throw new UsageError();
  const params = new Map<string, string>();
  for (let i = 0; i < flags.length; i += 2) {
    const k = flags[i]!;
    const value = flags[i + 1]!;
    if (
      !["--origin", "--id", "--file", "--pin", "--rpc"].includes(k) ||
      params.has(k) ||
      !value ||
      value.startsWith("--")
    )
      throw new UsageError();
    params.set(k, value);
  }
  const file = params.get("--file");
  const origin = params.get("--origin");
  const id = params.get("--id");
  const pin = params.get("--pin");
  const rpc = params.get("--rpc");
  if (file ? origin || id : !origin || !id) throw new UsageError();
  if (command === "export" ? file || pin || rpc : !pin) throw new UsageError();
  return { command, file, origin, id, pin, rpc };
}

async function read(path: string): Promise<unknown> {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(path)) throw new UsageError();
  const f = Bun.file(path);
  if (!(await f.exists()) || f.size > 320 * 1024) throw new ReceiptError("INVALID_RECEIPT");
  return f.json();
}

const recordNote =
  "A transaction has left this RPC's history, so its hash and event were not checked. The contract's stored record matches the receipt.";

export function exitCode(result: CheckedReceipt, online: boolean) {
  if (
    result.source !== "pinned" ||
    result.proof === "invalid" ||
    result.economics === "invalid" ||
    result.ledger === "mismatch"
  )
    return 1;
  if (
    result.economics !== "valid" ||
    result.proof === "unavailable" ||
    (online &&
      ((result.ledger !== "confirmed" && result.ledger !== "recorded") ||
        result.freshness === "unknown"))
  )
    return 2;
  return 0;
}

export async function run(args: string[]) {
  const opts = parse(args);
  if (opts.command === "export") {
    const archive = await reader(opts.origin!).archive(opts.id!);
    return { output: archive, code: 0 };
  }
  const pin = deployment.parse(await read(opts.pin!));
  if (pin.network === "testnet") testnetPin(pin);
  const settlement = opts.rpc ? testnetRpc(opts.rpc, pin).settlement : undefined;
  const archive = opts.file ? await read(opts.file) : await reader(opts.origin!).archive(opts.id!);
  const { receipt, history } = parseArchive(archive);
  const { check } = await proofAdapter(pin);
  const result = await checkArchive(archive, { pin, proof: check, settlement });
  return {
    output: {
      mode: opts.rpc ? "testnet-rpc" : "proof-only",
      network: receipt.agreement.network,
      setup: pin.setup,
      source: receipt.agreement.source,
      revision: receipt.revision,
      predecessors: history.length,
      action: receipt.action,
      feeStroops: receipt.fees,
      deltaStroops: receipt.delta,
      checks: result,
      ...(result.ledger === "recorded" ? { note: recordNote } : {}),
    },
    code: exitCode(result, !!opts.rpc),
  };
}

if (import.meta.main) {
  const args = Bun.argv.slice(2);
  if (args.length === 1 && args[0] === "--help") {
    console.log(usage);
  } else {
    try {
      const { output, code } = await run(args);
      // snarkjs keeps its worker pool alive. Flush output before closing this CLI process.
      await Bun.write(Bun.stdout, `${JSON.stringify(output, null, 2)}\n`);
      process.exit(code);
    } catch (error) {
      if (error instanceof UsageError) {
        console.error(usage);
        process.exitCode = 64;
      } else {
        // Avoid exposing filesystem paths, private HTTP configuration or malformed bundle contents.
        const code =
          error instanceof ReceiptError || error instanceof LedgerError
            ? error.code
            : "INVALID_INPUT_OR_RELEASE";
        await Bun.write(Bun.stderr, `${JSON.stringify({ error: code })}\n`);
        process.exit(code === "NETWORK_UNAVAILABLE" ? 2 : 1);
      }
    }
  }
}
