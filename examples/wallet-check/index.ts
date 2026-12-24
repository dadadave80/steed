// Prepare one isolated synthetic address first, fund it separately, then run the check.
// Repeating the same invocation recovers the same approved mission and its closing receipt.
import { ClientError } from "@steed/api/client";
import { errors } from "@steed/db";
import type { DeskState, NetworkStatus } from "@steed/engine/desk";
import { deployment, TERMS } from "@steed/schema";
import { ReceiptError } from "@steed/sdk";
import { LedgerError, ledgerTimestamp, testnetRpc } from "@steed/sdk/rpc";
import type { rpc } from "@stellar/stellar-sdk";
import { AccountError } from "../../packages/accounts/src";
import {
  defaultDirectory,
  deploymentPin,
  ProvisionError,
  testnetServer,
} from "../../packages/provision/src";
import { requireNetwork } from "../../packages/provision/src/health";
import {
  approvedMission,
  refund,
  type Server,
  verifyRefund,
  verifyRevocation,
} from "../account-check/mission";
import { API, CheckFailure, check, ORIGIN } from "../account-check/state";
import { profile, type Transport } from "./profile";
import { type Wallet, withWallet } from "./state";

type Options = {
  directory: string;
  server: Server & Pick<rpc.Server, "getAccount">;
  send: Transport;
  wait: (ms: number) => Promise<void>;
  log: (message: string) => void;
};
async function checkMission(wallet: Wallet, options: Options) {
  const { server, send, wait, log } = options;
  const { deployment: d, key } = wallet;
  const owner = key.publicKey();
  const mission = { owner, deployment: d, progress: wallet.progress, save: wallet.save };
  const connect = () => profile(wallet, send, async () => (await server.getLatestLedger()).sequence);
  const first = connect();
  const network = await first.api.network<NetworkStatus>();
  check(
    network.network === "testnet" &&
      network.epoch === d.epoch &&
      network.core === d.core &&
      !network.paused &&
      network.wallet === true,
    "TESTNET_DISABLED",
  );
  const live = await send(`${API}/public/deployments/current`, {
    method: "GET",
    headers: { Origin: ORIGIN },
    redirect: "error",
    signal: AbortSignal.timeout(15000),
  });
  check(
    live.ok && !live.redirected && deploymentPin(deployment.parse(await live.json())) === wallet.pin,
    "PIN",
  );
  await requireNetwork(server);
  const rpc = testnetRpc(server, d);
  await rpc.verifyDeployment();
  const account = await server.getAccount(owner).catch(() => null);
  check(account?.accountId() === owner, "OWNER_ACCOUNT_UNAVAILABLE");
  let state: DeskState;
  try {
    await first.login();
    state = await approvedMission(first, mission, options);
  } finally {
    await first.logout();
  }
  const transactions = await verifyRevocation(mission, state, server);
  const deadline = state.agreement.claimEnd;
  log(
    `Owner disconnected. Revocation confirmed and grant consumed. Refund due ${new Date(deadline * 1_000).toISOString()}`,
  );
  // The mission simulator and the wallet are disconnected. Only a closed ledger can authorize the refund.
  let closed = ledgerTimestamp((await server.getLatestLedger()).closeTime);
  check(deadline - closed <= TERMS.workSeconds + TERMS.filingSeconds + 60, "CLOCK");
  if (closed < deadline) await wait((deadline - closed + 1) * 1000);
  for (let i = 0; i < 30 && closed < deadline; i++) {
    closed = ledgerTimestamp((await server.getLatestLedger()).closeTime);
    if (closed < deadline) await wait(2000);
  }
  check(closed >= deadline, "LEDGER_BEHIND");
  const second = connect();
  let id: string;
  try {
    await second.login();
    id = await refund(second, mission, options);
  } finally {
    await second.logout();
  }
  return verifyRefund(second.api, mission, state, id, transactions, server);
}

export async function run(args: string[], options?: Options) {
  const prepare = args[0] === "--prepare-synthetic-wallet";
  check(args.length === 1 && (prepare || args[0] === "--confirm-testnet-writes"), "CONFIRM");
  return withWallet(options?.directory ?? defaultDirectory(), prepare, async (wallet) => {
    if (prepare) return wallet.key.publicKey();
    return checkMission(
      wallet,
      options ?? {
        directory: defaultDirectory(),
        server: testnetServer(),
        send: (url, init) => fetch(url, { ...init, proxy: false, verbose: false }),
        wait: (ms) => Bun.sleep(ms),
        log: (line) => process.stderr.write(`${line}\n`),
      },
    );
  });
}

function reason(error: unknown) {
  if (error instanceof CheckFailure) return error.message;
  if (error instanceof ClientError && Object.hasOwn(errors, error.detail.code)) return error.detail.code;
  if (
    error instanceof AccountError ||
    error instanceof ProvisionError ||
    error instanceof ReceiptError ||
    error instanceof LedgerError
  )
    return error.code;
  return "UNAVAILABLE";
}
if (import.meta.main) {
  try {
    const result = await run(Bun.argv.slice(2));
    process.stdout.write(`${typeof result === "string" ? result : JSON.stringify(result, null, 2)}\n`);
  } catch (error) {
    const code = reason(error);
    process.stderr.write(
      code === "CONFIRM"
        ? "Choose --prepare-synthetic-wallet or --confirm-testnet-writes.\n"
        : `Synthetic wallet check stopped (${code}).\n`,
    );
    process.exitCode = 1;
  }
}
