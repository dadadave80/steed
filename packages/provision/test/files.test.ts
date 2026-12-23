import { expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadTestnet, ProvisionError } from "../src";
import { exportHosted, withDirectory } from "../src/files";
import { provision } from "../src/provision";
import { fixture } from "./fixture";

async function sandbox(action: (dir: string) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "steed-provision-fixture-"));
  try {
    await action(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const contents = (dir: string, file: string) => readFileSync(join(dir, file), "utf8").trim();
function code(fn: () => unknown) {
  try {
    fn();
  } catch (error) {
    if (error instanceof ProvisionError) return error.code;
    throw error;
  }
}

test("only a reconciled journal publishes a loadable pin and a compact, private server export", async () => {
  await sandbox(async (directory) => {
    const release = await withDirectory(directory, async (store) => {
      const f = fixture(store);
      f.state.fault = "after";
      await expect(provision(f.options)).rejects.toMatchObject({ code: "PENDING" });
      expect(existsSync(join(directory, "deployment.json"))).toBe(false);
      expect(code(() => loadTestnet({ directory }))).toBe("CONFIG");
      expect(code(() => exportHosted(directory))).toBe("CONFIG");
      f.state.fault = "";
      return provision(f.options);
    });
    const local = loadTestnet({ directory });
    expect(local.pin).toBe(release.pin);
    expect(local.checkpoint).toBe(release.checkpoint);
    expect(local.deployment).toEqual(release.deployment);
    expect(contents(directory, "deployment.sha256")).toBe(release.pin);
    expect(JSON.parse(contents(directory, "deployment.json"))).toEqual(release.deployment);
    expect(code(() => loadTestnet({ directory, pin: "f".repeat(64) }))).toBe("PIN");
    const out = exportHosted(directory);
    expect(out.pin).toBe(release.pin);
    expect(Object.keys(out).sort()).toEqual(["file", "pin"]);
    const [first, second] = contents(directory, "server.env").split("\n");
    expect(first?.startsWith("STEED_TESTNET_CONFIG=")).toBe(true);
    const config = first!.slice("STEED_TESTNET_CONFIG=".length);
    expect(config.length).toBeLessThan(1024);
    expect(second).toBe(`STEED_TESTNET_PIN=${out.pin}`);
    const hosted = loadTestnet({ config, pin: out.pin });
    expect(hosted.pin).toBe(local.pin);
    expect(hosted.accounts.sponsor.publicKey()).toBe(release.accounts.sponsor.publicKey());
    expect(hosted.accounts.passkeyPayer.publicKey()).toBe(release.accounts.passkeyPayer.publicKey());
    expect(hosted.authorities.recipients).toEqual(release.authorities.recipients);
    for (const file of [
      "server.env",
      "journal.json",
      "deployment.json",
      "deployment.sha256",
      "provision.lock",
    ]) {
      expect(statSync(join(directory, file)).mode & 0o777).toBe(0o600);
    }
    expect(code(() => loadTestnet({ config, pin: "" }))).toBe("PIN");
    expect(code(() => loadTestnet({ config, pin: "e".repeat(64) }))).toBe("PIN");
    expect(code(() => loadTestnet({ config: `${config}=`, pin: out.pin }))).toBe("CONFIG");
    expect(code(() => loadTestnet({ config, pin: out.pin, directory }))).toBe("CONFIG");
    const packet = JSON.parse(Buffer.from(config, "base64url").toString("utf8"));
    packet.credentials.networkId = "f".repeat(64);
    const tampered = Buffer.from(JSON.stringify(packet)).toString("base64url");
    expect(code(() => loadTestnet({ config: tampered, pin: out.pin }))).toBe("CONFIG");
  });
});

test("local loading rejects modified public files, permissions and links", async () => {
  await sandbox(async (directory) => {
    const release = await withDirectory(directory, (store) => provision(fixture(store).options));
    const publicFile = join(directory, "deployment.json");
    const state = join(directory, "journal.json");
    const alternate = join(directory, "alternate");
    writeFileSync(publicFile, JSON.stringify({ ...release.deployment, epoch: "modified" }));
    expect(code(() => loadTestnet({ directory }))).toBe("PIN");
    writeFileSync(publicFile, JSON.stringify(release.deployment));
    chmodSync(state, 0o644);
    expect(code(() => loadTestnet({ directory }))).toBe("PRIVATE_PATH");
    chmodSync(state, 0o600);
    linkSync(state, alternate);
    expect(code(() => loadTestnet({ directory }))).toBe("PRIVATE_PATH");
    unlinkSync(state);
    symlinkSync(alternate, state);
    expect(code(() => loadTestnet({ directory }))).toBe("CONFIG");
    chmodSync(directory, 0o755);
    expect(code(() => loadTestnet({ directory }))).toBe("PRIVATE_PATH");
  });
});

test("private provisioning cannot write in a worktree or through a directory alias to one", async () => {
  await sandbox(async (dir) => {
    const repo = join(dir, "source");
    mkdirSync(join(repo, ".git"), { recursive: true, mode: 0o700 });
    symlinkSync(repo, join(dir, "alias"));
    for (const base of [repo, join(dir, "alias")]) {
      await expect(withDirectory(join(base, "secrets"), async () => {})).rejects.toMatchObject({
        code: "PRIVATE_PATH",
      });
      expect(existsSync(join(base, "secrets"))).toBe(false);
    }
  });
});

test("a concurrent provisioner cannot race a faucet intent and locks recover after failure", async () => {
  await sandbox(async (dir) => {
    await withDirectory(dir, async () => {
      await expect(withDirectory(dir, async () => {})).rejects.toMatchObject({ code: "BUSY" });
    });
    await expect(
      withDirectory(dir, async () => {
        throw Error("fixture");
      }),
    ).rejects.toMatchObject({ code: "CONFIG" });
    expect(await withDirectory(dir, async (store) => store.get())).toBeUndefined();
  });
});
