import assert from "node:assert/strict";
import { readdirSync, writeSync } from "node:fs";
import { join } from "node:path";
import { type TestnetRelease, testnetHealth, testnetServer } from "@steed/provision";
import { assemble } from "@steed/runtime";
import { parseArchive } from "@steed/sdk/check";
import { testnetRpc } from "@steed/sdk/rpc";
import { createTestnetLedger, type TestnetServer } from "@steed/testnet";
import { Address, Networks, Transaction } from "@stellar/stellar-sdk";
import { readPrivateFile, withDirectory } from "../../../packages/provision/src/files";
import { testnetJourney } from "../../testnet-journey";
import { consent, journal, settings, snapshot } from "./state";

type Transport = {
  server: TestnetServer;
  clock: () => number;
  tick: () => Promise<unknown>;
};

async function live(release: TestnetRelease): Promise<Transport> {
  const server = testnetServer();
  await testnetHealth(release, server);
  return { server, clock: () => Math.floor(Date.now() / 1000), tick: () => Bun.sleep(1500) };
}

async function processJourney(setup: ReturnType<typeof settings>, { server, clock, tick }: Transport) {
  const { release, dir, file, name } = setup;
  const { deployment, accounts, authorities, keys } = release;
  const before = snapshot(file);
  const original = before.claim;
  const recovering = original && ["broadcast", "confirmed"].includes(original.phase);
  let checked = false;
  const guarded: TestnetServer = {
    getNetwork: () => server.getNetwork(),
    getAccount: (id) => server.getAccount(id),
    getLatestLedger: () => server.getLatestLedger(),
    getLedgerEntries: (...entries) => server.getLedgerEntries(...entries),
    getFeeStats: server.getFeeStats?.bind(server),
    getTransaction: (hash) => {
      if (original?.reference === hash) checked = true;
      return server.getTransaction(hash);
    },
    pollTransaction: server.pollTransaction
      ? (hash, options) => {
          if (original?.reference === hash) checked = true;
          return server.pollTransaction!(hash, options);
        }
      : undefined,
    simulateTransaction: (...args) => {
      if (recovering) process.exit(66);
      return server.simulateTransaction(...args);
    },
    async sendTransaction(tx) {
      if (recovering) process.exit(66);
      const op = tx.operations[0];
      assert(tx instanceof Transaction && tx.networkPassphrase === Networks.TESTNET);
      assert(tx.operations.length === 1 && op?.type === "invokeHostFunction");
      assert(op.func.type === "hostFunctionTypeInvokeContract");
      const fn = op.func.invokeContract;
      const method = fn.functionName.toString();
      const hash = Buffer.from(tx.hash()).toString("hex");
      assert(Address.fromScAddress(fn.contractAddress).toString() === deployment.core);
      assert(["fund", "seal", "claim"].includes(method));
      const journal = snapshot(file);
      assert(
        journal.runs === 1 &&
          journal.effects.some((e) => e.reference === hash && e.phase === "broadcast"),
      );
      if (method === "claim") assert(journal.claim?.reference === hash && !journal.claim.result);
      const submitted = await server.sendTransaction(tx);
      if (method === "claim" && submitted.status === "PENDING" && submitted.hash === hash) {
        // No await, return, graceful shutdown or result write after RPC acceptance.
        writeSync(1, hash);
        process.kill(process.pid, "SIGKILL");
        process.exit(67);
      }
      return submitted;
    },
  };
  const ledger = createTestnetLedger({
    deployment,
    authorities,
    keys,
    server: guarded,
    clock,
    sponsor: accounts.sponsor,
    worker: accounts.worker,
    relayer: accounts.relayPayer,
  });
  const store = await journal(setup, clock);
  try {
    const { app } = assemble({ ledger, store, origins: ["http://localhost:4320"] });
    // Only the original direct, clean journey. Both the client checkpoint and
    // service journal live in the same isolated SQLite file across processes.
    await testnetJourney(
      ["clean", name, consent],
      { NODE_ENV: "production", STEED_TESTNET_DIR: dir },
      {
        reader: server,
        tick,
        log: () => {},
        send: async (url, init) => {
          const { origin, pathname } = new URL(url);
          assert(origin === "http://127.0.0.1:4321");
          if (init.method === "POST") {
            if (before.runs) assert(!["/api/v1/guest-sessions", "/api/v1/runs"].includes(pathname));
            if (recovering) assert(pathname === "/api/v1/runs/lookup" || pathname.endsWith("/resume"));
          }
          return app.request(url, init);
        },
      },
    );
    assert(recovering && original && (checked || original.phase === "confirmed"));
    const files = readdirSync(dir).filter((p) => /^receipt-[a-f0-9]{38}\.json$/.test(p));
    assert(files.length === 1);
    // The journey independently checked proof, economics and every settlement effect.
    const { receipt: r } = parseArchive(await Bun.file(join(dir, files[0]!)).json());
    assert(r.confirmed?.hash === original.reference && r.action === "claim" && r.revision === 1);
    assert(r.fees.paid === "1000000000" && r.fees.held === "0" && r.fees.refunded === "0");
    const current = await testnetRpc(server, deployment).readJob(r.agreement.id, r.confirmed.ledger);
    assert(
      current.closed && current.revision === 1 && current.paid === 1_000_000_000n && !current.returned,
    );
    return r.confirmed.ledger;
  } finally {
    await store.close();
  }
}

/** Only entered in a subprocess spawned by the restart harness. */
export async function child(connect: (release: TestnetRelease, dir: string) => Promise<Transport>) {
  process.umask(0o077);
  try {
    assert(
      !process.stdin.isTTY && process.ppid > 1 && (await Bun.stdin.text()) === String(process.ppid),
    );
    const setup = settings(Bun.argv.slice(2), process.env);
    const ledger = await withDirectory(setup.dir, async () => {
      assert(readPrivateFile(join(setup.dir, "name")) === setup.name);
      return processJourney(setup, await connect(setup.release, setup.dir));
    });
    writeSync(1, String(ledger));
    process.exit(0);
  } catch {
    process.exit(1);
  }
}
if (import.meta.main) await child(live);
