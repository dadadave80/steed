import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withDirectory, writePrivateFile } from "../../../packages/provision/src/files";
import { STEPS } from "../../../packages/provision/src/health";
import { buildRelease, NETWORK_ID } from "../../../packages/provision/src/release";
import { pin } from "../../../packages/sdk/test/fixture";
import { restart } from "./index";
import { consent, settings, snapshot } from "./state";

test("T20 · invalid intent, profile and pin stop before opening a release", () => {
  const args = ["run", consent];
  const env = {
    NODE_ENV: "test",
    STEED_TESTNET_DIR: import.meta.dir,
    STEED_TESTNET_PIN: "0".repeat(64),
  } as const;
  for (const input of [[], ["run"], ["../other", consent], [...args, "--offline"], [...args, consent]])
    expect(() => settings(input, env)).toThrow();
  for (const extra of [
    { STEED_HOSTED: "1" },
    { STEED_NETWORK: "mainnet" },
    { STEED_TESTNET_CONFIG: "bad" },
    { STEED_TESTNET_DIR: "." },
    { STEED_TESTNET_PIN: "" },
    { STEED_FUNDING_GATEWAY: "bad" },
  ])
    expect(() => settings(args, { ...env, ...extra })).toThrow();
});

for (const lag of [false, true])
  test(`T20 · real worker process loss before result persistence, RPC lag = ${lag}`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "steed-loss-"));
    const credentials = {
      version: 1 as const,
      networkId: NETWORK_ID,
      seed: randomBytes(32).toString("hex"),
      coreHash: pin.coreHash,
      verifierHash: pin.verifierHash,
    };
    const release = buildRelease(credentials, 1);
    try {
      await withDirectory(dir, async (j) => {
        j.save({ credentials, pin: release.pin, checkpoint: 1, confirmed: [...STEPS] });
        j.publish(release);
      });
      const env = { NODE_ENV: "test", STEED_TESTNET_DIR: dir, STEED_TESTNET_PIN: release.pin } as const;
      const args = ["delivery", consent];
      const retry = () => restart(args, env, true);
      const paths = settings(args, env);
      if (lag) {
        writePrivateFile(dir, "lag", "1");
        await expect(retry()).rejects.toMatchObject({ code: "PENDING" });
        expect(snapshot(paths.file).claim).toMatchObject({ phase: "broadcast", attempt: 1, result: 0 });
        rmSync(join(dir, "lag"));
      }
      const result = await retry();
      expect(result).toMatchObject({
        network: "offline-fixture",
        interruption: "SIGKILL after PENDING",
        journalAtExit: "broadcast",
        transactionResultAtExit: false,
        recoverySubmissions: 0,
        paidXlm: "100",
        revision: 1,
        proof: "valid",
        ledger: "confirmed",
      });
      expect(await retry()).toEqual(result);
      await expect(restart(["other", consent], env, true)).rejects.toThrow();
      await expect(restart(args, { ...env, STEED_TESTNET_PIN: "0".repeat(64) }, true)).rejects.toThrow();
      if (!lag) {
        rmSync(join(paths.dir, "interrupted"));
        expect(await retry()).toMatchObject({
          interruption: "unverified",
          journalAtExit: null,
          transactionResultAtExit: null,
          transactions: result.transactions,
          ledger: "confirmed",
        });
      }
      expect(snapshot(paths.file).claim).toMatchObject({ phase: "confirmed", attempt: 0, result: 1 });
      const db = new Database(join(paths.dir, "fixture.sqlite"), { readonly: true });
      try {
        const hashes = db.query<{ hash: string }, []>("SELECT hash FROM ledger ORDER BY rowid").all();
        expect(hashes.map((row) => row.hash)).toEqual(Object.values(result.transactions));
      } finally {
        db.close();
      }
      expect(JSON.stringify(result)).not.toContain(dir);
      expect(JSON.stringify(result)).not.toContain(credentials.seed);
    } finally {
      rmSync(dir, { recursive: true });
    }
  }, 30_000);
