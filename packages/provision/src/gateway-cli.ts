// SPDX-License-Identifier: GPL-3.0-only
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { check, safeError } from "./errors";
import { defaultDirectory, loadTestnet, readPrivateFile, withDirectory } from "./files";
import { builds, type Hashes } from "./gateway/artifacts";
import { administer, type Command, probe } from "./gateway/commands";
import { checkManifest, operator, publicFile } from "./gateway/operator";
import { gatewaySnapshot } from "./gateway/state";
import { testnetHealth, testnetServer } from "./health";

const usage = `Steed · optional Testnet sponsor admission
Build the pinned release with bun run contracts:build. Use a local, provisioned Testnet directory.

  bun run testnet:gateway inspect
  bun run testnet:gateway deploy --confirm-testnet-writes
  bun run testnet:gateway status
  bun run testnet:gateway probe
  bun run testnet:gateway propose --hash <policy-sha256> --revision <next-number> --confirm-testnet-writes
  bun run testnet:gateway cancel --hash <policy-sha256> --revision <pending-number> --confirm-testnet-writes
  bun run testnet:gateway execute --hash <policy-sha256> --revision <pending-number> --confirm-testnet-writes

Use --directory <private-path> or STEED_TESTNET_DIR. Inspect reads local build outputs only.
Status and probe also accept --public <funding-gateway.json> without any keys. Compare the public
manifest with an independent trusted release. Probe uses unsigned simulations and sends no funds.
Deploy creates two separate disposable Testnet identities, funds each with 5 Testnet XLM from the
project sponsor, uploads the reviewed builds and deploys the funding gateway with v1. Network
fees are additional. The operator must explicitly pin a gateway before using it for new funding.
The proposer may cancel. The approver may activate an exact pending hash after 60 seconds and
before 24 hours. Approval does not change the running sponsor's pin. New agreements will fail
closed on a stale pin. Existing work and receipt checks do not use this gateway.
Use the same directory and exact original command after an interruption.`;

export function parseGatewayArgs(args: string[], hashes: Hashes) {
  const { values, positionals } = parseArgs({
    args,
    strict: true,
    allowPositionals: true,
    options: {
      directory: { type: "string" },
      public: { type: "string" },
      hash: { type: "string" },
      revision: { type: "string" },
      "confirm-testnet-writes": { type: "boolean" },
    },
  });
  const command = positionals[0];
  const writes = values["confirm-testnet-writes"] === true;
  check(
    positionals.length === 1 &&
      command &&
      !(values.public !== undefined && values.directory !== undefined),
    "CONFIG",
  );
  const paths = { directory: values.directory, publicPath: values.public };
  if (command === "inspect" || command === "status" || command === "probe") {
    check(!writes && values.hash === undefined && values.revision === undefined, "CONFIG");
    if (command === "inspect")
      check(values.public === undefined && values.directory === undefined, "CONFIG");
    return { ...paths, read: command } as const;
  }
  check(
    command === "deploy" || command === "propose" || command === "cancel" || command === "execute",
    "CONFIG",
  );
  check(writes, "CONFIRM");
  check(values.public === undefined, "CONFIG");
  let change: Command;
  if (command === "deploy") {
    check(values.hash === undefined && values.revision === undefined, "CONFIG");
    change = { step: command };
  } else {
    check(values.hash === hashes.v1 || values.hash === hashes.v2, "PIN");
    const revision = Number(values.revision);
    check(
      Number.isInteger(revision) &&
        revision > 0 &&
        revision <= 0xffffffff &&
        String(revision) === values.revision,
      "PROPOSAL",
    );
    change = { step: command, target: values.hash === hashes.v1 ? "v1" : "v2", revision };
  }
  return { ...paths, change } as const;
}

export async function gatewayCli(args: string[]) {
  if (!args.length || args[0] === "--help" || args[0] === "help") return usage;
  const { files, hashes } = builds();
  const options = parseGatewayArgs(args, hashes);
  if ("read" in options && options.read === "inspect") return { network: "testnet", hashes };
  const directory = options.directory ?? process.env.STEED_TESTNET_DIR ?? defaultDirectory();
  const server = testnetServer();
  if ("read" in options) {
    const json =
      options.publicPath === undefined
        ? readPrivateFile(join(directory, publicFile))
        : readFileSync(options.publicPath, "utf8");
    const { m, spec } = checkManifest(JSON.parse(json), hashes);
    const s = await gatewaySnapshot(server, spec, m.coreHash, 1);
    check(s.live, "MISSING");
    const g = s.live;
    return {
      network: "testnet",
      releasePin: m.releasePin,
      ledger: s.ledger,
      nearestExpiryLedger: s.nearestExpiryLedger,
      core: m.owners.core,
      gateway: g,
      fundingPin: [g.address, g.wasmHash, g.policyHash].join(":"),
      results: options.read === "probe" ? await probe(server, spec, s) : undefined,
    };
  }
  check(!process.env.STEED_TESTNET_CONFIG && !process.env.STEED_HOSTED, "CONFIG");
  const release = loadTestnet({ directory, pin: process.env.STEED_TESTNET_PIN });
  return await withDirectory(directory, async (_, dir) => {
    await testnetHealth(release, server);
    const op = operator(dir, release, hashes, options.change.step === "deploy");
    return administer(server, op, files, options.change, true);
  });
}

if (import.meta.main) {
  process.umask(0o077);
  try {
    const result = await gatewayCli(Bun.argv.slice(2));
    console.log(typeof result === "string" ? result : JSON.stringify(result, null, 2));
  } catch (error) {
    const safe = safeError(error, "CONFIG");
    console.error(safe.code, safe.message);
    if (safe.transactionHash) console.error("Transaction", safe.transactionHash);
    process.exitCode = 1;
  }
}
