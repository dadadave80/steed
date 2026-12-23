// SPDX-License-Identifier: GPL-3.0-only
import { parseArgs } from "node:util";
import { ServiceError } from "@steed/db";
import { defaultDirectory, loadTestnet, ProvisionError, testnetServer } from "@steed/provision";
import { ActionError, ReceiptError } from "@steed/sdk";
import { LedgerError } from "@steed/sdk/rpc";
import { runObserver } from "./run";
import { withJournal } from "./storage";

const help = `Steed · classic payment observer · Stellar Testnet only
  bun examples/observer-run/index.ts initial --confirm-testnet-writes
  bun examples/observer-run/index.ts repair  --confirm-testnet-writes
  bun examples/observer-run/index.ts status
  bun examples/observer-run/index.ts close   --confirm-testnet-writes

Use the same optional --run <name> and --directory <private packet directory> throughout.
The run name defaults to demo. A new name authorizes a new agreement on initial.
Initial reserves 4 Testnet XLM and sends three 10 XLM provider payments, plus network fees.
Repair authorizes only the missing fourth payment and claims only the outstanding fee.
Optional --mixed requires an explicit --run NAME on every command. Initial then also sends
one separate 0.1 XLM provider payment to the synthetic report buyer, plus its network fee.
Four initial records earn 3 XLM. The unrelated payment earns nothing. Repair adds only 1 XLM.
Close returns unearned fees after filing ends. Status rechecks saved proofs offline.
A restart uses the original encrypted intent. Keep the journal until settlement is final.
Archive files are under <private packet directory>/observer/<pin>/.
The operator signs as the provisioned synthetic accounts. No custom recipients or RPC URLs.
This command never creates accounts, requests faucet funds or deploys contracts.`;

function options(args: string[]) {
  const { values, positionals, tokens } = parseArgs({
    args,
    strict: true,
    allowPositionals: true,
    tokens: true,
    options: {
      run: { type: "string" },
      mixed: { type: "boolean" },
      directory: { type: "string" },
      "confirm-testnet-writes": { type: "boolean" },
    },
  });
  const command = positionals[0];
  const names = tokens.filter((t) => t.kind === "option").map((t) => t.name);
  const run = values.run ?? "demo";
  if (
    positionals.length !== 1 ||
    names.length !== new Set(names).size ||
    (values.mixed && !values.run) ||
    (command !== "initial" && command !== "repair" && command !== "close" && command !== "status") ||
    !/^[a-z0-9][a-z0-9_-]{0,39}$/.test(run)
  )
    throw new ServiceError("BAD_REQUEST");
  if (command !== "status" && !values["confirm-testnet-writes"]) throw new ProvisionError("CONFIRM");
  if (command === "status" && values["confirm-testnet-writes"]) throw new ServiceError("BAD_REQUEST");
  return { command, run, mixed: values.mixed === true, directory: values.directory } as const;
}

export async function cli(args: string[]) {
  if (!args.length || (args.length === 1 && (args[0] === "--help" || args[0] === "help"))) return help;
  const { command, run, mixed, directory } = options(args);
  const release = loadTestnet(
    directory === undefined ? {} : { directory, pin: process.env.STEED_TESTNET_PIN },
  );
  const path = directory ?? process.env.STEED_TESTNET_DIR ?? defaultDirectory();
  return withJournal(path, release, command === "initial", (store, base) =>
    runObserver({ store, release, directory: base, command, run, mixed, server: testnetServer() }),
  );
}

export function failure(error: unknown) {
  if (
    error instanceof ServiceError ||
    error instanceof ProvisionError ||
    error instanceof LedgerError ||
    error instanceof ReceiptError ||
    error instanceof ActionError
  )
    return { code: error.code, message: error.message };
  // SDK transports, parsers and OS errors can expose private XDR, paths or arguments.
  return {
    code: "OBSERVER_FAILED",
    message:
      "Check the command, private journal and Testnet availability. Keep the same run name when retrying.",
  };
}
if (import.meta.main) {
  try {
    const result = await cli(Bun.argv.slice(2));
    // snarkjs maintains a worker pool. The journal is already closed, so flush before exit.
    await Bun.write(
      Bun.stdout,
      `${typeof result === "string" ? result : JSON.stringify(result, null, 2)}\n`,
    );
    process.exit(0);
  } catch (error) {
    await Bun.write(Bun.stderr, `${JSON.stringify(failure(error))}\n`);
    process.exit(1);
  }
}
