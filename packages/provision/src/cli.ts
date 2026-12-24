import { randomBytes } from "node:crypto";
import { parseArgs } from "node:util";
import { digest } from "@steed/engine";
import { check, safeError } from "./errors";
import { defaultDirectory, exportHosted, loadTestnet, withDirectory } from "./files";
import { testnetHealth, testnetServer } from "./health";
import { provision } from "./provision";
import { artifacts, FRIEND_URL, NETWORK_ID, PASSPHRASE } from "./release";

const usage = `Steed Testnet • Bun 1.5.0 • SDK 17.5.0
From the repository root, build both Wasm files with stellar contract build and use
  bun packages/provision/src/cli.ts inspect
  bun packages/provision/src/cli.ts provision --confirm-testnet-writes
  bun packages/provision/src/cli.ts check
  bun packages/provision/src/cli.ts export

Inspect validates local constructor ABIs and reports hashes without generating identities.
Provision creates disposable Testnet keys, requests one Friendbot grant, creates 11
accounts together and installs two verifiers and a settlement contract. Only this
command writes to Testnet. Repeat it with the same directory after interruption.
For an unconfirmed faucet request, wait at least two minutes and check the account.
One explicit --retry-friendbot is available if it still has no funding.

Use --directory <private path outside Git> or STEED_TESTNET_DIR to select the
release. The default is project-specific under ~/.config/steed/testnet. A reset,
expired contract or changed build requires investigation. To start a fresh epoch,
choose a new empty directory. Keep earlier credentials separate.

Check reads the Testnet network identifier and all required ledger entries.
Export creates an owner-only server.env in the release directory. Copy its values
into the server secret manager and verify STEED_TESTNET_PIN separately against
deployment.sha256. STEED_TESTNET_CONFIG contains signing credentials. Never put it
in a browser, NEXT_PUBLIC_* variable, repo, build artifact, command line or log.
Only deployment.json and deployment.sha256 can be distributed to clients.
The pin is lowercase SHA-256 of UTF-8 JSON.stringify(deployment.parse(value))
using @steed/schema in schema order, without a newline.`;

export async function requestFunding(sponsor: string) {
  const url = new URL(FRIEND_URL);
  url.searchParams.set("addr", sponsor);
  const result = await fetch(url, {
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.timeout(25_000),
  });
  await result.body?.cancel();
  check(result.ok, "FRIEND_PENDING");
}

export async function cli(args: string[]) {
  if (!args.length || args[0] === "--help" || args[0] === "help") return usage;
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    strict: true,
    options: {
      directory: { type: "string" },
      "confirm-testnet-writes": { type: "boolean" },
      "retry-friendbot": { type: "boolean" },
    },
  });
  const command = positionals[0];
  check(
    positionals.length === 1 &&
      (command === "provision" || (!values["confirm-testnet-writes"] && !values["retry-friendbot"])),
    "CONFIG",
  );
  if (command === "inspect") {
    const wasm = artifacts();
    return {
      passphrase: PASSPHRASE,
      networkId: NETWORK_ID,
      coreHash: digest(wasm.core),
      verifierHash: digest(wasm.verifier),
    };
  }
  const directory = values.directory ?? process.env.STEED_TESTNET_DIR ?? defaultDirectory();
  if (command === "check")
    return testnetHealth(loadTestnet(values.directory === undefined ? {} : { directory }));
  if (command === "export") return exportHosted(directory);
  check(command === "provision", "CONFIG");
  check(values["confirm-testnet-writes"] === true, "CONFIRM");
  const wasm = artifacts();
  const release = await withDirectory(directory, (store) =>
    provision({
      confirm: true,
      server: testnetServer(),
      artifacts: wasm,
      store,
      friendbot: requestFunding,
      createSeed: () => randomBytes(32),
      retryFriendbot: values["retry-friendbot"] === true,
    }),
  );
  return { directory, epoch: release.deployment.epoch, pin: release.pin, ledger: release.checkpoint };
}

if (import.meta.main) {
  try {
    const result = await cli(process.argv.slice(2));
    console.log(typeof result === "string" ? result : JSON.stringify(result, null, 2));
  } catch (error) {
    const safe = safeError(error, "CONFIG");
    console.error(safe.code, safe.message);
    if (safe.transactionHash) console.error("Transaction", safe.transactionHash);
    process.exitCode = 1;
  }
}
