// SPDX-License-Identifier: GPL-3.0-only
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { digest, root } from "@steed/engine";
import { testnetServer } from "@steed/provision";
import { requestFunding } from "../../../packages/provision/src/cli";
import { check, safeError } from "../../../packages/provision/src/errors";
import { readPrivateFile, withDirectory, writePrivateFile } from "../../../packages/provision/src/files";
import { provision } from "../../../packages/provision/src/provision";
import { consent, hash } from "../restart/state";
import { flight, Refunded } from "./flight";
import { pinnedRelease, readCode } from "./release";

const usage = `Steed · fresh synthetic delivery on Stellar Testnet
  bun --no-env-file --no-install scripts/quality/fresh/index.ts --confirm-testnet-writes [--name delivery]

Run from the checkout root after bun install --frozen-lockfile. This uses one public Friendbot
grant, deploys isolated contract instances and pays 100 valueless Testnet XLM for a simulated
delivery. No personal wallet, existing deployment credentials or hosted service is used.

Repeat the same command to resume or verify the original receipt. A different lowercase name
starts a separate deployment. If the grant is still missing after two minutes, the original
command accepts --retry-friendbot once. Keep the private state under ~/.config/steed/full-orbit.
Only distribute the three files in the indicated public directory.`;

export function options(args: string[], env: NodeJS.ProcessEnv) {
  let name: string | undefined;
  let confirm = false;
  let retryFriendbot = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === consent && !confirm) confirm = true;
    else if (arg === "--retry-friendbot" && !retryFriendbot) retryFriendbot = true;
    else {
      check(arg === "--name" && !name, "CONFIG");
      name = args[++i];
      check(name && /^[a-z][a-z0-9-]{0,35}$/.test(name), "CONFIG");
    }
  }
  check(confirm, "CONFIRM");
  check(!env.STEED_NETWORK || env.STEED_NETWORK === "testnet", "WRONG_NETWORK");
  check(
    !env.STEED_HOSTED &&
      !env.STEED_TESTNET_CONFIG &&
      !env.STEED_TESTNET_DIR &&
      !env.STEED_TESTNET_PIN &&
      !env.STEED_FUNDING_GATEWAY,
    "CONFIG",
  );
  return { name: name ?? "delivery", confirm, retryFriendbot };
}

export function identify(dir: string, name: string) {
  const marker = join(dir, "fresh.name");
  if (existsSync(marker)) check(readPrivateFile(marker) === name, "CONFIG");
  else {
    check(
      readdirSync(dir).every((p) => p === "provision.lock" || p === "provision.lock-journal"),
      "PRIVATE_PATH",
    );
    writePrivateFile(dir, "fresh.name", name);
  }
}

const seconds = () => Math.round(performance.now() / 100) / 10;
const log = (stage: string) => console.error(`${seconds()}s`, stage);
const explorer = (id: string) => `https://stellar.expert/explorer/testnet/tx/${id}`;

async function run(args: string[]) {
  const { name, confirm, retryFriendbot } = options(args, process.env);
  const directory = join(homedir(), ".config", "steed", "full-orbit", digest(root).slice(0, 20), name);
  const server = testnetServer();
  return withDirectory(directory, async (store, dir) => {
    identify(dir, name);
    const saved = store.get();
    check(saved || (!existsSync(join(dir, "journey.pin")) && !retryFriendbot), "CONFIG");
    log("Checking the local proof artifacts and both Wasm hashes on Stellar Testnet.");
    const artifacts = await readCode(server, pinnedRelease());
    log(
      saved
        ? "Reconciling the saved Testnet deployment."
        : "Creating a disposable sponsor, 11 roles and three contract instances.",
    );
    const release = await provision({
      confirm,
      server,
      store,
      artifacts,
      retryFriendbot,
      createSeed: () => randomBytes(32),
      friendbot: requestFunding,
    });
    const result = await flight({
      release,
      name,
      dir,
      server,
      log,
      clock: () => Math.floor(Date.now() / 1000),
      tick: () => Bun.sleep(1500),
    });
    return {
      network: "testnet",
      name,
      simulation: "synthetic flight",
      ...result,
      explorer: explorer(result.transactions.claim),
      fundingExplorer: explorer(result.transactions.funding),
      handoffExplorer: explorer(result.transactions.handoff),
      seconds: seconds(),
    };
  });
}

if (import.meta.main) {
  process.umask(0o077);
  const args = Bun.argv.slice(2);
  try {
    if (args.length === 1 && args[0] === "--help") console.log(usage);
    else console.log(JSON.stringify(await run(args), null, 2));
  } catch (error) {
    const safe = safeError(error, "CONFIG");
    console.error(safe instanceof Refunded ? "REFUNDED" : safe.code, safe.message);
    if (safe.transactionHash && hash.test(safe.transactionHash))
      console.error("Transaction", explorer(safe.transactionHash));
    if (safe instanceof Refunded) console.error("Use a new --name to start another delivery.");
    else if (safe.code === "CONFIG" || safe.code === "CONFIRM") console.error(usage);
    else if (safe.code === "FRIEND_PENDING")
      console.error(
        "Retry the same name. Only add --retry-friendbot if still unfunded after two minutes.",
      );
    else
      console.error(
        "Keep the private journal. Retry the same command and name to reconcile any pending transaction.",
      );
    process.exitCode = 1;
  }
  // Terminate snarkjs's verification pool after synchronously flushing CLI output.
  process.exit(process.exitCode ?? 0);
}
