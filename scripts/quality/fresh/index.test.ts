// SPDX-License-Identifier: GPL-3.0-only
import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deploymentPin, NETWORK_ID, PASSPHRASE } from "@steed/provision";
import { withDirectory, writePrivateFile } from "../../../packages/provision/src/files";
import { codeKey } from "../../../packages/provision/src/health";
import { provision } from "../../../packages/provision/src/provision";
import { buildRelease } from "../../../packages/provision/src/release";
import { fixture } from "../../../packages/provision/test/fixture";
import { setup } from "../../../packages/testnet/test/fixture";
import { consent, privatePath } from "../restart/state";
import { flight, Refunded } from "./flight";
import { identify, options } from "./index";
import { pinnedRelease, readCode } from "./release";

test("fresh · explicit Testnet intent, no alternate service, existing profile or file selection", () => {
  const env = { NODE_ENV: "test" } as const;
  expect(options([consent], env)).toEqual({ name: "delivery", confirm: true, retryFriendbot: false });
  expect(options(["--name", "flight-2", consent, "--retry-friendbot"], env)).toMatchObject({
    name: "flight-2",
    retryFriendbot: true,
  });
  for (const args of [
    [],
    ["--name", "demo"],
    [consent, consent],
    [consent, "--name", "../"],
    [consent, "--name"],
    [consent, "--rpc", "bad"],
    [consent, "--directory", "/tmp"],
  ])
    expect(() => options(args, env)).toThrow();
  for (const key of [
    "STEED_HOSTED",
    "STEED_NETWORK",
    "STEED_TESTNET_DIR",
    "STEED_TESTNET_PIN",
    "STEED_TESTNET_CONFIG",
    "STEED_FUNDING_GATEWAY",
  ])
    expect(() => options([consent], { ...env, [key]: "other" })).toThrow();
});

test("fresh · verify both pinned ledger binaries and network before creating any identity", async () => {
  const f = fixture();
  const { deployment } = await provision(f.options);
  const pin = pinnedRelease();
  expect(pin.coreHash).not.toBe(deployment.coreHash);
  expect(await readCode(f.server, deployment)).toEqual(f.options.artifacts);
  await expect(readCode(f.server, pin)).rejects.toMatchObject({ code: "MISSING" });
  f.state.passphrase = "foreign";
  await expect(readCode(f.server, deployment)).rejects.toMatchObject({ code: "WRONG_NETWORK" });
  f.state.passphrase = PASSPHRASE;
  const core = codeKey(deployment.coreHash).toXdr("hex");
  const verifier = codeKey(deployment.verifierHash).toXdr("hex");
  const row = f.entries.get(core)!;
  f.entries.set(core, { ...row, liveUntilLedgerSeq: f.state.ledger - 1 });
  await expect(readCode(f.server, deployment)).rejects.toMatchObject({ code: "MISSING" });
  f.entries.set(core, { ...row, val: f.entries.get(verifier)!.val });
  await expect(readCode(f.server, deployment)).rejects.toMatchObject({ code: "MISMATCH" });
});

for (const expire of [false, true])
  test(expire
    ? "fresh · an expired interrupted flight reports the verified refund without another spend"
    : "fresh · real proof, isolated worker, public files and no second payment after a recheck", async () => {
    const dir = mkdtempSync(join(tmpdir(), "steed-fresh-"));
    const f = await setup();
    const { coreHash, verifierHash } = f.options.deployment;
    const seed = randomBytes(32).toString("hex");
    const release = buildRelease({ version: 1, networkId: NETWORK_ID, seed, coreHash, verifierHash }, 1);
    Object.assign(f.options.deployment, release.deployment);
    const opts = {
      release,
      dir,
      name: "delivery",
      server: f.options.server,
      clock: f.options.clock,
      tick: async () => {
        f.controls.now += 2;
      },
      log: () => {},
    };
    try {
      await withDirectory(dir, async (store, locked) => {
        identify(locked, opts.name);
        identify(locked, opts.name);
        expect(() => identify(locked, "other")).toThrow();
        store.publish(release);
      });
      // Simulate losing the client after funding but before the proof is created.
      await expect(
        flight({
          ...opts,
          log: (stage) => {
            if (stage.startsWith("Funding confirmed")) throw Error("Interruption");
          },
        }),
      ).rejects.toMatchObject({ code: "PENDING" });
      expect(f.signed).toHaveLength(1);
      if (expire) {
        f.controls.now += 920;
        await expect(flight(opts)).rejects.toBeInstanceOf(Refunded);
        await expect(flight(opts)).rejects.toBeInstanceOf(Refunded);
        expect(f.signed).toHaveLength(2);
        return;
      }
      const first = await flight(opts);
      expect(first).toMatchObject({
        paidXlm: "100",
        feesStroops: { funded: "1000000000", paid: "1000000000", held: "0", refunded: "0" },
        rechecked: false,
        proof: "valid",
        settlement: "confirmed",
      });
      expect(f.signed).toHaveLength(3);
      expect(readdirSync(join(dir, "public")).sort()).toEqual([
        "deployment.json",
        "deployment.sha256",
        "receipt.json",
      ]);
      expect(deploymentPin(await Bun.file(first.deployment).json())).toBe(release.pin);
      expect((await Bun.file(first.digest).text()).trim()).toBe(release.pin);
      for (const path of [first.receipt, first.deployment, first.digest]) {
        privatePath(path);
        const text = readFileSync(path, "utf8");
        expect(text.includes(seed) || text.includes(release.accounts.sponsor.secret())).toBe(false);
        expect(/steed_testnet=|"cookie"|"witness"/.test(text)).toBe(false);
      }
      const repeat = await flight(opts);
      expect(repeat).toEqual({ ...first, rechecked: true });
      writePrivateFile(join(dir, "public"), "unexpected", "outside the export");
      await expect(flight(opts)).rejects.toMatchObject({ code: "PRIVATE_PATH" });
      rmSync(join(dir, "journey-clean-delivery.sqlite"));
      await expect(flight(opts)).rejects.toMatchObject({ code: "MISMATCH" });
      expect(f.signed).toHaveLength(3);
    } finally {
      await f.store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
