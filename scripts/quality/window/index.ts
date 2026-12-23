// SPDX-License-Identifier: GPL-3.0-only
import { closeSync, constants, fstatSync, openSync } from "node:fs";
import { join } from "node:path";
import { openStore, ServiceError } from "@steed/db";
import { derive } from "@steed/engine";
import { defaultDirectory, loadTestnet, ProvisionError } from "@steed/provision";
import { fundingGateway } from "../../../apps/runtime/src/config";
import { withDirectory, writePrivateFile } from "../../../packages/provision/src/files";
import { CheckFailure, type Scenario, separateClose } from "./case";
import { claimReader } from "./claim";
import { flightCase } from "./flight";
import { exercise } from "./run";

const usage = `Steed · short-window agreement checks · separate local Testnet journal
bun --no-env-file scripts/quality/window/index.ts partial --confirm-testnet-writes [--stop-after-submit]
bun --no-env-file scripts/quality/window/index.ts unfiled --confirm-testnet-writes
bun --no-env-file scripts/quality/window/index.ts external-close --confirm-testnet-writes
bun --no-env-file scripts/quality/window/index.ts external-after-claim --confirm-testnet-writes

bun --no-env-file scripts/quality/window/index.ts late-dock --confirm-testnet-writes
bun --no-env-file scripts/quality/window/index.ts missing-dock --confirm-testnet-writes

Synthetic actors only. Each flight reserves 100 Testnet XLM for 50 seconds of work and 90 of filing.
Late-dock files a timely record after revocation. Missing-dock leaves the job without a handoff.
Each payment case funds one 44 Testnet XLM agreement, a 0.01 XLM report and network fees.
Partial sends three stipends and drops one successful x402 response. Unfiled sends four and omits the final proof.
External-close can also recover an expired, definitively rejected first claim on its original case.
External-after-claim uses a separate journal and requires a confirmed 3 XLM claim before refunding 11 XLM.
Both external cases permit one replacement close only after a verified expiry with an unused payer sequence.
Payment work lasts 120 seconds. Filing lasts 60 seconds. Resume an interrupted case in the original directory.
Stop-after-submit intentionally exits 75 after sending funding. Run the same case again without that flag.
No custom destination, credential input, claim amount, clock, host or short-window option in the public API.`;

export function options(args: string[]) {
  const [scenario, ...rest] = args;
  if (
    (scenario !== "partial" &&
      scenario !== "unfiled" &&
      scenario !== "external-close" &&
      scenario !== "external-after-claim" &&
      scenario !== "late-dock" &&
      scenario !== "missing-dock") ||
    (scenario !== "partial" && rest.includes("--stop-after-submit")) ||
    rest.filter((v) => v === "--confirm-testnet-writes").length !== 1 ||
    rest.filter((v) => v === "--stop-after-submit").length > 1 ||
    rest.some((v) => v !== "--stop-after-submit" && v !== "--confirm-testnet-writes")
  )
    throw new CheckFailure(usage);
  return { scenario: scenario as Scenario, stopAfterSubmit: rest.includes("--stop-after-submit") };
}

async function run(args: string[]) {
  if (!args.length || args[0] === "--help") return console.log(usage);
  const flags = options(args);
  if (
    process.env.STEED_HOSTED ||
    process.env.STEED_TESTNET_CONFIG ||
    (process.env.STEED_NETWORK && process.env.STEED_NETWORK !== "testnet")
  )
    throw new CheckFailure("Requires local Testnet profile");
  const directory = process.env.STEED_TESTNET_DIR ?? defaultDirectory();
  const gateway = fundingGateway(process.env.STEED_FUNDING_GATEWAY);
  const release = loadTestnet({ directory, pin: process.env.STEED_TESTNET_PIN });
  const epoch = release.deployment.epoch;
  const flight = flags.scenario === "late-dock" || flags.scenario === "missing-dock";
  const name = (flight ? "flight-window-" : "payment-window-") + flags.scenario;
  const failure = await withDirectory(directory, async (_, dir) => {
    try {
      const sqlitePath = join(dir, name + ".sqlite");
      const fd = openSync(
        sqlitePath,
        constants.O_CREAT | constants.O_NOFOLLOW | constants.O_WRONLY | constants.O_NONBLOCK,
        0o600,
      );
      try {
        const st = fstatSync(fd);
        if (!st.isFile() || st.nlink !== 1 || st.uid !== process.getuid?.() || st.mode & 0o077)
          throw new CheckFailure("Private journal required");
      } finally {
        closeSync(fd);
      }
      const encryptionKey = Buffer.from(
        derive(release.authorities.secret, "window", name, epoch),
        "hex",
      );
      const original = claimReader(sqlitePath, encryptionKey, release.accounts.relayPayer.publicKey());
      // A confirmed independent close must survive a real database and worker restart.
      for (let pass = 0; pass < 2; pass++) {
        const store = await openStore({
          sqlitePath,
          network: "testnet",
          epoch,
          sessionSeconds: 86400,
          leaseSeconds: 10,
          encryptionKey,
        });
        try {
          const config = {
            ...flags,
            gateway,
            apple: process.env.STEED_APPLE_PLANNER === "1",
          };
          const result = flight
            ? await flightCase(store, release, config)
            : await exercise(store, release, config, original);
          if ("reopen" in result) {
            if (pass !== 0 || !separateClose(flags.scenario))
              throw new CheckFailure("Unexpected restart");
            continue;
          }
          writePrivateFile(dir, name + ".json", JSON.stringify(result.archive, null, 2));
          writePrivateFile(dir, name + "-summary.json", JSON.stringify(result.summary, null, 2));
          console.info(JSON.stringify(result.summary, null, 2));
          return;
        } finally {
          await store.close();
        }
      }
    } catch (error) {
      // Carry only trusted diagnostics out of the provisioner's directory lock.
      if (error instanceof CheckFailure || error instanceof ServiceError) return error;
      throw error;
    }
  });
  if (failure) throw failure;
}
if (import.meta.main) {
  process.umask(0o077);
  try {
    await run(Bun.argv.slice(2));
  } catch (error) {
    console.error(
      error instanceof CheckFailure
        ? error.message
        : error instanceof ServiceError || error instanceof ProvisionError
          ? error.code
          : "Testnet drill stopped. Check the original private journal, pin, service and network.",
    );
    process.exitCode = 1;
  } finally {
    process.exit(process.exitCode ?? 0);
  }
}
