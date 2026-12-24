// SPDX-License-Identifier: GPL-3.0-only
import { closeSync, existsSync, mkdirSync, openSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { openStore } from "@steed/db";
import { derive } from "@steed/engine";
import { validBundle } from "@steed/prover";
import { verifyProof } from "@steed/prover/engine";
import { ProvisionError, type TestnetRelease } from "@steed/provision";
import { assemble } from "@steed/runtime";
import { checkArchive, parseArchive } from "@steed/sdk/check";
import {
  confirmedInvocation,
  invocationEffects,
  planFor,
  testnetRpc,
  transferEffect,
} from "@steed/sdk/rpc";
import { createTestnetLedger, type TestnetServer } from "@steed/testnet";
import { Address } from "@stellar/stellar-sdk";
import { check, safeError } from "../../../packages/provision/src/errors";
import { readPrivateFile, writePrivateFile } from "../../../packages/provision/src/files";
import { testnetJourney } from "../../testnet-journey";
import { claimJournal, consent, privatePath, snapshot } from "../restart/state";

type Flight = {
  release: TestnetRelease;
  dir: string;
  name: string;
  server: TestnetServer;
  clock: () => number;
  tick: () => Promise<unknown>;
  log: (stage: string) => void;
};

export class Refunded extends ProvisionError {
  constructor(hash: string) {
    super("FAILED", hash);
    this.message = "The filing window expired and the sponsor received a full refund.";
  }
}

function receiptPath(dir: string) {
  const receipts = readdirSync(dir).filter((path) => /^receipt-[a-f0-9]{38}\.json$/.test(path));
  check(receipts.length <= 1, "MISMATCH");
  if (receipts[0]) {
    const path = join(dir, receipts[0]);
    privatePath(path);
    return path;
  }
}

async function execute({ dir, name, release, clock, tick, server, log }: Flight, file: string) {
  const { deployment, accounts, authorities, keys } = release;
  const ledger = createTestnetLedger({
    deployment,
    authorities,
    keys,
    server,
    clock,
    sponsor: accounts.sponsor,
    worker: accounts.worker,
    relayer: accounts.relayPayer,
  });
  const store = await openStore({
    network: "testnet",
    epoch: deployment.epoch,
    sqlitePath: file,
    clock,
    leaseSeconds: 10,
    encryptionKey: Buffer.from(derive(authorities.secret, "fresh", release.pin, name), "hex"),
    limits: { globalStartsPerHour: 1 },
  });
  try {
    // Client progress, the outbox and the service journal survive in the same private database.
    const before = snapshot(file);
    writePrivateFile(dir, "journey.pin", release.pin);
    const { app } = assemble({ ledger, store, origins: ["http://localhost:4320"] });
    await testnetJourney(
      ["clean", name, consent],
      { NODE_ENV: "production", STEED_TESTNET_DIR: dir },
      {
        reader: server,
        tick,
        log(stage) {
          if (stage === "funding") log("Funding confirmed. Following the simulated delivery.");
          if (stage === "provable") log("Handoff confirmed. Generating the flight proof locally.");
          if (stage === "verified proof") log("Proof verified locally. Submitting the claim.");
        },
        async send(url, init) {
          const { origin, pathname } = new URL(url);
          check(origin === "http://127.0.0.1:4321", "CONFIG");
          // A run already persisted locally may only be recovered, never replaced.
          if (before.runs && init.method === "POST")
            check(!["/api/v1/guest-sessions", "/api/v1/runs"].includes(pathname), "MISMATCH");
          return app.request(url, init);
        },
      },
    );
  } finally {
    await store.close();
  }
}

/** A completed run can be rechecked without a guest session or another signing operation. */
export async function flight(options: Flight) {
  const { release, dir, name, server, log } = options;
  const { deployment: pin, keys } = release;
  const file = join(dir, `journey-clean-${name}.sqlite`);
  const marker = join(dir, "journey.pin");
  if (existsSync(marker)) {
    check(readPrivateFile(marker) === release.pin && existsSync(file), "MISMATCH");
    snapshot(file);
  } else {
    if (existsSync(file)) privatePath(file);
    else closeSync(openSync(file, "wx", 0o600));
    for (const suffix of ["-wal", "-shm", "-journal"])
      if (existsSync(file + suffix)) privatePath(file + suffix);
  }
  const previous = receiptPath(dir);
  if (!previous) {
    log("Running the funded delivery through the local Steed worker.");
    try {
      await execute(options, file);
    } catch (error) {
      // The journey also saves an independently verified close if the filing deadline passes.
      if (!receiptPath(dir)) throw safeError(error, "PENDING");
    }
  }
  log("Checking the proof, transfers, handoff and final contract state against Testnet.");
  const path = previous ?? receiptPath(dir);
  check(path, "PENDING");
  const { receipt: r, history } = parseArchive(await Bun.file(path).json());
  const rpc = testnetRpc(server, pin);
  const archive = { format: "steed-receipt-v1", receipt: r, history };
  if (r.action === "close") {
    const closed = await checkArchive(archive, { pin, settlement: rpc.settlement });
    check(closed.ledger === "confirmed" && closed.freshness === "latest", "UNAVAILABLE");
    check(
      r.confirmed &&
        r.agreement.kind === "mission" &&
        r.revision === 1 &&
        closed.source === "pinned" &&
        closed.economics === "valid" &&
        r.fees.refunded === "1000000000",
      "MISMATCH",
    );
    throw new Refunded(r.confirmed.hash);
  }
  check(
    r.confirmed &&
      r.agreement.kind === "mission" &&
      r.agreement.source === "simulator" &&
      r.action === "claim" &&
      r.revision === 1 &&
      !history.length &&
      r.fees.paid === "1000000000" &&
      r.fees.held === "0" &&
      r.fees.refunded === "0",
    "MISMATCH",
  );
  const transactions = claimJournal(file, r.confirmed.hash, false);
  const [result, current, funding, handoff] = await Promise.all([
    checkArchive(archive, {
      pin,
      proof: async (kind, bundle) => validBundle(bundle) && verifyProof(bundle, keys[kind]),
      settlement: rpc.settlement,
    }),
    rpc.readJob(r.agreement.id, r.confirmed.ledger),
    server.getTransaction(transactions.funding),
    server.getTransaction(transactions.handoff),
  ]).catch((error) => {
    throw safeError(error);
  });
  check(
    result.source === "pinned" && result.proof === "valid" && result.economics === "valid",
    "MISMATCH",
  );
  check(result.ledger === "confirmed" && result.freshness === "latest", "UNAVAILABLE");
  check(
    current.closed && current.revision === 1 && current.paid === 1_000_000_000n && !current.returned,
    "MISMATCH",
  );
  const fund = invocationEffects(funding, pin, {
    method: "fund",
    plan: planFor(pin, r.agreement.id, current),
  });
  transferEffect(fund, pin, pin.sponsor, pin.core, current.paid);
  check(
    fund.hash === transactions.funding &&
      handoff.status === "SUCCESS" &&
      handoff.txHash === transactions.handoff,
    "MISMATCH",
  );
  const { call } = confirmedInvocation(handoff);
  const id = call.args[0];
  check(
    Address.fromScAddress(call.contractAddress).toString() === pin.core &&
      call.functionName.toString() === "seal" &&
      id?.type === "scvBytes" &&
      Buffer.from(id.bytes.toBytes()).toString("hex") === r.agreement.id &&
      fund.ledger <= handoff.ledger &&
      handoff.ledger <= r.confirmed.ledger,
    "MISMATCH",
  );
  const out = join(dir, "public");
  if (!existsSync(out)) mkdirSync(out, { mode: 0o700 });
  privatePath(out, true);
  const files = { receipt: "receipt.json", deployment: "deployment.json", digest: "deployment.sha256" };
  check(
    readdirSync(out).every((item) => Object.values(files).includes(item)),
    "PRIVATE_PATH",
  );
  writePrivateFile(out, files.deployment, JSON.stringify(pin, null, 2));
  writePrivateFile(out, files.digest, release.pin);
  writePrivateFile(out, files.receipt, JSON.stringify(archive, null, 2));
  return {
    rechecked: !!previous,
    agreement: r.agreement.id,
    core: pin.core,
    paidXlm: "100",
    feesStroops: r.fees,
    proof: result.proof,
    ledger: r.confirmed.ledger,
    settlement: result.ledger,
    transactions,
    deploymentSha256: release.pin,
    receipt: join(out, files.receipt),
    deployment: join(out, files.deployment),
    digest: join(out, files.digest),
  };
}
