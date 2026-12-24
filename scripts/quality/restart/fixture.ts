// Test process only. Model an external ledger that remains available after a real process exit.
import { Database } from "bun:sqlite";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { Networks, Transaction } from "@stellar/stellar-sdk";
import { pin } from "../../../packages/sdk/test/fixture";
import { setup } from "../../../packages/testnet/test/fixture";
import { child } from "./worker";

if (import.meta.main)
  await child(async ({ deployment }, dir) => {
    assert(deployment.coreHash === pin.coreHash && deployment.verifierHash === pin.verifierHash);
    const chain = new Database(join(dir, "fixture.sqlite"));
    chain.exec("CREATE TABLE IF NOT EXISTS ledger (hash TEXT UNIQUE, envelope TEXT, at_sec INTEGER)");
    const f = await setup();
    Object.assign(f.options.deployment, deployment);
    const server = f.options.server;
    const apply = server.sendTransaction;
    // Replay committed fixture blocks into the mock RPC, without a submission to any network.
    for (const row of chain
      .query<{ envelope: string; at_sec: number }, []>(
        "SELECT envelope, at_sec FROM ledger ORDER BY rowid",
      )
      .all()) {
      f.controls.now = row.at_sec;
      await apply(new Transaction(row.envelope, Networks.TESTNET));
    }
    chain.exec("CREATE TABLE IF NOT EXISTS clock (time INTEGER)");
    const prior = chain.query<{ time: number }, []>("SELECT time FROM clock").get();
    f.controls.now = Math.max(prior?.time ?? 0, f.controls.now);
    const insert = chain.prepare("INSERT INTO ledger VALUES (?,?,?)");
    server.sendTransaction = async (tx) => {
      const result = await apply(tx);
      insert.run(result.hash, tx.toXDR(), f.controls.now);
      return result;
    };
    const lookup = server.getTransaction;
    server.getTransaction = (id) => {
      f.controls.hidden =
        !!f.signed[2] &&
        Buffer.from(f.signed[2].hash()).toString("hex") === id &&
        existsSync(join(dir, "..", "lag"));
      return lookup(id);
    };
    return {
      server,
      clock: f.options.clock,
      tick: async () => {
        f.controls.now += 2;
        chain.run("INSERT OR REPLACE INTO clock (rowid,time) VALUES (1,?)", [f.controls.now]);
      },
    };
  });
