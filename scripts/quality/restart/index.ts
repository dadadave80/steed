import assert from "node:assert/strict";
import { closeSync, existsSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import { root } from "@steed/engine";
import { ProvisionError } from "@steed/provision";
import { readPrivateFile, withDirectory, writePrivateFile } from "../../../packages/provision/src/files";
import { claimJournal, consent, hash, journal, privatePath, settings, snapshot } from "./state";

async function launch(setup: ReturnType<typeof settings>, offline: boolean) {
  const program = join(import.meta.dir, offline ? "fixture.ts" : "worker.ts");
  // Capture the OS exit event and drain the pipe independently. An exit
  // status of 137 alone is never evidence that the worker was killed.
  const exit = Promise.withResolvers<{ code: number | null; signal: NodeJS.Signals | number | null }>();
  const proc = Bun.spawn(
    [process.execPath, "--no-env-file", "--no-install", program, setup.name, consent],
    {
      cwd: root,
      env: { STEED_TESTNET_DIR: setup.directory, STEED_TESTNET_PIN: setup.release.pin },
      stdin: new Blob([String(process.pid)]),
      stdout: "pipe",
      stderr: "ignore",
      timeout: 270_000,
      onExit(_, code, signal, error) {
        if (error) exit.reject(error);
        else exit.resolve({ code, signal });
      },
    },
  );
  const [status, text] = await Promise.all([exit.promise, new Response(proc.stdout).text()]);
  return { ...status, text };
}

/** The CLI has no fixture flag. Offline tests use a separate child entry point. */
export async function restart(args: string[], env: NodeJS.ProcessEnv, offline = false) {
  const setup = settings(args, env);
  const { directory, dir, file, release, name } = setup;
  return withDirectory(directory, async () => {
    const witness = join(dir, "interrupted");
    if (!existsSync(dir)) {
      mkdirSync(dir, { mode: 0o700 });
      writePrivateFile(dir, "deployment.json", JSON.stringify(release.deployment));
      writePrivateFile(dir, "deployment.sha256", release.pin);
      writePrivateFile(dir, "name", name);
      closeSync(openSync(file, "wx", 0o600));
      await (await journal(setup)).close();
    } else {
      privatePath(dir, true);
      assert(readPrivateFile(join(dir, "name")) === name);
      assert(readPrivateFile(join(dir, "deployment.sha256")) === release.pin);
      assert(existsSync(file), "Missing original database");
    }
    let accepted: string;
    const saved = snapshot(file).claim;
    if (existsSync(witness)) {
      accepted = readPrivateFile(witness);
      assert(hash.test(accepted) && saved?.reference === accepted);
    } else if (saved && ["broadcast", "confirmed"].includes(saved.phase)) {
      // Still allow read-only reconciliation after a lost reply or parent exit.
      // No independent evidence of the signal means the test cannot pass.
      accepted = saved.reference;
      assert(hash.test(accepted));
    } else {
      if (saved && !["reserved", "prepared"].includes(saved.phase)) throw new ProvisionError("FAILED");
      const first = await launch(setup, offline);
      if (first.signal !== "SIGKILL" || !hash.test(first.text)) {
        if (offline) {
          console.error("Offline interruption not witnessed", {
            code: first.code,
            signal: first.signal,
            hashReceived: hash.test(first.text),
            phase: snapshot(file).claim?.phase ?? "before claim",
          });
        }
        throw new ProvisionError("PENDING");
      }
      accepted = first.text;
      claimJournal(file, accepted, true);
      writePrivateFile(dir, "interrupted", accepted);
    }
    const second = await launch(setup, offline);
    if (second.code === 66) throw new ProvisionError("MISMATCH");
    if (second.code !== 0 || !/^[1-9][0-9]{0,9}$/.test(second.text)) throw new ProvisionError("PENDING");
    const transactions = claimJournal(file, accepted, false);
    const witnessed = existsSync(witness) && readPrivateFile(witness) === accepted;
    return {
      network: offline ? "offline-fixture" : "testnet",
      deploymentSha256: release.pin,
      interruption: witnessed ? "SIGKILL after PENDING" : "unverified",
      journalAtExit: witnessed ? "broadcast" : null,
      transactionResultAtExit: witnessed ? false : null,
      transactions,
      recoverySubmissions: 0,
      claimLedger: Number(second.text),
      revision: 1,
      paidXlm: "100",
      proof: "valid",
      economics: "valid",
      ledger: "confirmed",
    };
  });
}

if (import.meta.main) {
  process.umask(0o077);
  try {
    const summary = await restart(Bun.argv.slice(2), process.env);
    console.info(JSON.stringify(summary, null, 2));
    if (summary.interruption === "unverified") process.exitCode = 1;
  } catch (error) {
    console.error(
      error instanceof ProvisionError
        ? error.message
        : "Use a named, isolated Testnet release, STEED_TESTNET_DIR, STEED_TESTNET_PIN and --confirm-testnet-writes.",
    );
    process.exitCode = 1;
  }
}
