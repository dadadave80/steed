import { digest } from "@steed/engine";
import { rpc } from "@stellar/stellar-sdk";
import { check, ProvisionError, safeError } from "./errors";
import type { JournalStore } from "./files";
import { type ReadRpc, requireNetwork, rpcInteger, STEPS, snapshot } from "./health";
import { type Artifacts, buildRelease, NETWORK_ID, type TestnetRelease } from "./release";
import { prepare } from "./transaction";

export type ProvisionRpc = ReadRpc &
  Pick<rpc.Server, "getLatestLedger" | "simulateTransaction" | "sendTransaction" | "getTransaction">;
type Options = {
  confirm: boolean;
  server: ProvisionRpc;
  artifacts: Artifacts;
  store: JournalStore;
  createSeed: () => Uint8Array;
  friendbot: (sponsor: string) => Promise<void>;
  retryFriendbot?: boolean;
  sleep?: () => Promise<void>;
};
const delay = () => Bun.sleep(1200);
const maxPolls = 15;

async function clock(server: ProvisionRpc, ledger: number) {
  const latest = await server.getLatestLedger();
  check(latest.sequence >= ledger, "ROLLBACK");
  return rpcInteger(latest.closeTime);
}

/**
 * A durable intent precedes every request. State on the ledger is authoritative,
 * even after an interrupted response. Never reissue a potentially live envelope.
 */
async function reconcile(options: Options): Promise<TestnetRelease> {
  const { server, store, artifacts, createSeed, friendbot, sleep = delay } = options;
  check(options.confirm === true, "CONFIRM");
  await requireNetwork(server);
  const coreHash = digest(artifacts.core);
  const verifierHash = digest(artifacts.verifier);
  check(
    coreHash !== verifierHash && artifacts.core.length > 0 && artifacts.verifier.length > 0,
    "ARTIFACTS",
  );
  let journal = store.get();
  if (!journal) {
    const credentials = {
      version: 1 as const,
      networkId: NETWORK_ID,
      seed: Buffer.from(createSeed()).toString("hex"),
      coreHash,
      verifierHash,
    };
    journal = { credentials, checkpoint: 0, confirmed: [], pin: buildRelease(credentials, 0).pin };
    store.save(journal);
  }
  check(
    journal.credentials.coreHash === coreHash && journal.credentials.verifierHash === verifierHash,
    "PIN",
  );
  const release = buildRelease(journal.credentials, journal.checkpoint);
  check(release.pin === journal.pin, "PIN");
  let polls = 0;
  let requested = false;
  let submitted = false;
  while (true) {
    const state = await snapshot(release, server);
    check(
      journal.confirmed.every((step) => state.live.has(step)),
      "MISSING",
    );
    if (journal.pending && state.live.has(journal.pending.step)) {
      delete journal.pending;
      submitted = false;
      polls = 0;
    }
    journal.confirmed = STEPS.filter((step) => state.live.has(step));
    release.checkpoint = journal.checkpoint = state.ledger;
    store.save(journal);
    const step = STEPS.find((step) => !state.live.has(step));
    if (!step) {
      store.publish(release);
      return release;
    }
    if (journal.pending) {
      check(journal.pending.step === step, "CONFIG");
      const status = await server.getTransaction(journal.pending.hash);
      if (status.txHash) check(status.txHash === journal.pending.hash, "MISMATCH");
      if (status.status === rpc.Api.GetTransactionStatus.FAILED) {
        const failedHash = journal.pending.hash;
        delete journal.pending;
        store.save(journal);
        throw new ProvisionError("FAILED", failedHash);
      }
      if (status.status === rpc.Api.GetTransactionStatus.SUCCESS)
        check(state.ledger < status.ledger, "MISMATCH");
      if (
        status.status === rpc.Api.GetTransactionStatus.NOT_FOUND &&
        rpcInteger(status.latestLedgerCloseTime) > journal.pending.deadline &&
        state.ledger >= status.latestLedger
      ) {
        // This snapshot is at least as fresh as the expiry proof.
        check(!submitted, "PENDING");
        delete journal.pending;
        store.save(journal);
      } else {
        check(++polls <= maxPolls, "PENDING");
        await sleep();
        continue;
      }
    }
    const time = await clock(server, state.ledger);
    if (step === "friendbot") {
      if (requested) {
        check(++polls <= maxPolls, "FRIEND_PENDING");
        await sleep();
        continue;
      }
      check(
        !journal.faucet ||
          (options.retryFriendbot && journal.faucet.count === 1 && time >= journal.faucet.at + 120),
        "FRIEND_PENDING",
      );
      requested = true;
      journal.faucet = { at: time, count: (journal.faucet?.count ?? 0) + 1 };
      store.save(journal);
      try {
        await friendbot(release.deployment.sponsor);
      } catch {
        throw new ProvisionError("FRIEND_PENDING");
      }
      continue;
    }
    check(!submitted, "PENDING");
    const deadline = time + 90;
    const tx = await prepare(step, release, artifacts, state, deadline, server);
    const hash = Buffer.from(tx.hash()).toString("hex");
    journal.pending = { step, hash, deadline };
    store.save(journal);
    submitted = true;
    polls = 0;
    const response = await server.sendTransaction(tx).catch(() => {
      throw new ProvisionError("PENDING", hash);
    });
    check(
      response.hash === hash && (response.status === "PENDING" || response.status === "DUPLICATE"),
      "PENDING",
    );
  }
}

export async function provision(options: Options) {
  try {
    return await reconcile(options);
  } catch (error) {
    throw safeError(error);
  }
}
