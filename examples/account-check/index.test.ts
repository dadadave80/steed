import { expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApi } from "@steed/api";
import { createAuthRouter } from "@steed/auth-service";
import { openStore } from "@steed/db";
import { type rpc, xdr } from "@stellar/stellar-sdk";
import { TESTNET } from "../../packages/accounts/src";
import { simulatedRpc } from "../../packages/auth-service/test/simulated-rpc";
import { NETWORK_ID, type ReadRpc } from "../../packages/provision/src";
import { buildRelease } from "../../packages/provision/src/release";
import { reason, run } from "./index";
import { API, ORIGIN, publicRelease, withJournal } from "./state";

const flags = ["--confirm-testnet-writes"];

async function sandbox(body: (directory: string) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "steed-account-fixture-"));
  try {
    await body(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// The public deployment uses fixtures only. There is no provisioning journal to open.
function setup(dir: string) {
  const { deployment: d, pin } = buildRelease(
    {
      version: 1,
      networkId: NETWORK_ID,
      seed: "ca".repeat(32),
      coreHash: "01".repeat(32),
      verifierHash: "02".repeat(32),
    },
    50,
  );
  writeFileSync(join(dir, "deployment.json"), JSON.stringify(d), { mode: 0o600 });
  writeFileSync(join(dir, "deployment.sha256"), pin, { mode: 0o600 });
  const status = { network: d.network, core: d.core, epoch: d.epoch, paused: false, passkeys: true };
  const statePath = join(dir, `account-check-${pin.slice(0, 16)}`);
  const server: ReadRpc = {
    async getNetwork() {
      return { passphrase: TESTNET.networkPassphrase, protocolVersion: "30" };
    },
    async getLedgerEntries(...keys) {
      const entries = keys.map((key) => ({
        key,
        val:
          key.type === "contractCode"
            ? { type: "contractCode", contractCode: { hash: key.contractCode.hash } }
            : {
                type: "contractData",
                contractData: {
                  val: {
                    type: "scvContractInstance",
                    instance: {
                      executable: xdr.ContractExecutable.contractExecutableWasm(
                        xdr.decodeBytes(TESTNET.verifierWasmHash, "hex"),
                      ),
                    },
                  },
                },
              },
      }));
      return { entries, latestLedger: 100 } as rpc.Api.GetLedgerEntriesResponse;
    },
  };
  return { status, server, d, pin, statePath };
}

test("rejects missing or extra consent and redacts unexpected errors", async () => {
  for (const args of [[], ["--yes"], [...flags, "--origin=https://invalid.example"]]) {
    await expect(run(args)).rejects.toThrow("CONFIRM");
  }
  expect(reason(new Error("request cookie or private key"))).toBe("UNAVAILABLE");
});

test("rejects unsafe file permissions, links and paths within a worktree", async () => {
  await sandbox(async (directory) => {
    const { pin } = setup(directory);
    chmodSync(directory, 0o755);
    expect(() => publicRelease(directory)).toThrow("PRIVATE_DIRECTORY");
    chmodSync(directory, 0o700);
    chmodSync(join(directory, "deployment.json"), 0o644);
    expect(() => publicRelease(directory)).toThrow("PRIVATE_FILE");
    const alias = join(directory, "alias");
    symlinkSync(directory, alias);
    expect(() => publicRelease(alias)).toThrow("PRIVATE_DIRECTORY");
    mkdirSync(join(directory, ".git"));
    await expect(withJournal(directory, pin, async () => {})).rejects.toThrow("WORKTREE");
  });
});

test("rejects wrong network, stale deployment and missing SAK code before any POST", async () => {
  await sandbox(async (directory) => {
    const { status, server, statePath, d } = setup(directory);
    const requests: string[] = [];
    const config = {
      directory,
      server,
      log() {},
      send: async (url: string, init: RequestInit) => {
        requests.push(init.method!);
        return Response.json(url.endsWith("/network") ? status : d);
      },
    };
    status.paused = true;
    await expect(run(flags, config)).rejects.toThrow("TESTNET_DISABLED");
    status.paused = false;
    status.epoch = "stale";
    await expect(run(flags, config)).rejects.toThrow("DEPLOYMENT");
    status.epoch = d.epoch;
    server.getNetwork = async () => ({ passphrase: "other", protocolVersion: "30" });
    await expect(run(flags, config)).rejects.toMatchObject({ code: "WRONG_NETWORK" });
    server.getNetwork = async () => ({ passphrase: TESTNET.networkPassphrase, protocolVersion: "30" });
    server.getLedgerEntries = async () => ({ entries: [], latestLedger: 42 });
    await expect(run(flags, config)).rejects.toThrow("SAK_ACCOUNT_WASM");
    expect(existsSync(statePath)).toBe(false);
    expect(requests.every((method) => method === "GET")).toBe(true);
  });
});

for (const dropAfter of [0, 1, 2, 3, 4]) {
  test.serial(
    `synthetic SAK lifecycle through real API sessions with simulated RPC, lost response after ${dropAfter}`,
    async () => {
      await sandbox(async (directory) => {
        const { server, status, statePath, d } = setup(directory);
        const store = await openStore({
          sqlitePath: ":memory:",
          epoch: d.epoch,
          network: "testnet",
          encryptionKey: crypto.getRandomValues(new Uint8Array(32)),
        });
        const mock = simulatedRpc();
        try {
          const auth = createAuthRouter({ origin: ORIGIN, sponsor: mock.sponsor, epoch: d.epoch });
          const app = createApi({
            store,
            origins: [ORIGIN],
            auth,
            networkStatus: () => status,
            deployment: () => d,
          });
          const logs: string[] = [];
          const cookies = new Set<string>();
          let relays = 0;
          const config = {
            directory,
            server,
            log: (line: string) => logs.push(line),
            send: async (url: string, init: RequestInit) => {
              const headers = new Headers(init.headers);
              expect(url.startsWith(`${API}/`)).toBe(true);
              expect(headers.get("origin")).toBe(ORIGIN);
              expect(init.redirect).toBe("error");
              const response = await app.request(url, init);
              const token = headers.get("cookie")?.split("=")[1];
              if (token) cookies.add(token);
              if (url.endsWith("/auth/relay") && ++relays === dropAfter) throw Error("Disconnected");
              return response;
            },
          };
          if (dropAfter) {
            await expect(run(flags, config)).rejects.toMatchObject({ code: "PENDING" });
            expect(mock.txs.size).toBe(dropAfter);
          }
          const result = await run(flags, config);
          expect(result.owners).toEqual([1, 2]);
          expect(result.revoked).toEqual([0]);
          expect(result.transactions.map((t) => t.hash)).toEqual([...mock.txs.keys()]);
          expect([...mock.rules.keys()]).toEqual([1, 2]);
          expect(await run(flags, config)).toEqual(result);
          expect(relays).toBe(4);
          expect(mock.txs.size).toBe(4);
          const path = join(statePath, "state.json");
          expect(statSync(statePath).mode & 0o777).toBe(0o700);
          expect(statSync(path).mode & 0o777).toBe(0o600);
          const state = JSON.parse(readFileSync(path, "utf8"));
          expect(state.pending).toBeUndefined();
          expect(new Set(state.keys.map((k: { der: string }) => k.der)).size).toBe(3);
          const output = JSON.stringify({ logs, result });
          expect([...cookies].every((cookie) => !output.includes(cookie))).toBe(true);
          expect(
            state.keys.every(
              (k: { id: string; der: string }) => !output.includes(k.der) && !output.includes(k.id),
            ),
          ).toBe(true);
        } finally {
          mock.stop();
          await store.close();
        }
      });
    },
  );
}
