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
import { FLIGHT_WINDOWS } from "@steed/engine/desk";
import { assemble } from "@steed/runtime";
import { type Deployment, TERMS } from "@steed/schema";
import { type rpc, xdr } from "@stellar/stellar-sdk";
import { TESTNET } from "../../packages/accounts/src";
import { simulatedRpc } from "../../packages/auth-service/test/simulated-rpc";
import { buildPlan } from "../../packages/engine/src/jobs";
import { deploymentPin, NETWORK_ID } from "../../packages/provision/src";
import { codeKey } from "../../packages/provision/src/health";
import { buildRelease } from "../../packages/provision/src/release";
import { scenario } from "../../packages/testnet/test/fixture";
import { admission, gateway, upgraded } from "../../packages/testnet/test/gateway";
import { reason, run } from "./index";
import type { Server } from "./mission";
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
function setup(dir: string, live?: Deployment) {
  const d =
    live ??
    buildRelease(
      {
        version: 1,
        networkId: NETWORK_ID,
        seed: "ca".repeat(32),
        coreHash: "01".repeat(32),
        verifierHash: "02".repeat(32),
      },
      50,
    ).deployment;
  const pin = deploymentPin(d);
  writeFileSync(join(dir, "deployment.json"), JSON.stringify(d), { mode: 0o600 });
  writeFileSync(join(dir, "deployment.sha256"), pin, { mode: 0o600 });
  const status = { network: d.network, core: d.core, epoch: d.epoch, paused: false, passkeys: true };
  const statePath = join(dir, `account-check-${pin.slice(0, 16)}`);
  const server: Server = {
    async getTransaction() {
      throw Error("Unexpected transaction lookup");
    },
    async getLatestLedger() {
      throw Error("Unexpected ledger lookup");
    },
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
  for (const args of [
    [],
    ["--yes"],
    [...flags, "--origin=https://invalid.example"],
    ["--with-funded-case", "a"],
    [...flags, "--with-funded-case"],
    [...flags, "--with-funded-case", "../a"],
  ]) {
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

const funded = [...flags, "--with-funded-case", "recovery"];
const encode = (pin: typeof gateway) => [pin.address, pin.wasmHash, pin.policyHash].join(":");
for (const { lost, pinned, earlier } of [
  ...["none", "fund", "revoke", "retire", "close", "worker"].map((lost) => ({ lost, pinned: false })),
  { lost: "none", pinned: true },
  { lost: "fund", pinned: true },
  { lost: "worker", pinned: false, earlier: true },
] as { lost: string; pinned: boolean; earlier?: boolean }[]) {
  const recovery =
    (lost === "worker" ? "worker closes first" : `lost reply: ${lost}`) +
    (earlier ? ", signed on the longer windows" : "");
  const mode = pinned ? "gateway" : "direct";
  test.serial(`${mode} funded case survives owner replacement, ${recovery}`, async () => {
    await sandbox((directory) =>
      scenario(async (f) => {
        const { server: probe, statePath, d } = setup(directory, f.options.deployment);
        // Keep the worker isolated from the RPC fixture's pre-leased setup operation.
        const store = await openStore({
          sqlitePath: ":memory:",
          network: "testnet",
          epoch: d.epoch,
          clock: f.options.clock,
          encryptionKey: crypto.getRandomValues(new Uint8Array(32)),
        });
        const mock = simulatedRpc();
        try {
          f.controls.ledger = mock.state.ledger;
          const auth = createAuthRouter({
            origin: ORIGIN,
            now: store.now,
            sponsor: mock.sponsor,
            epoch: d.epoch,
          });
          const sponsor = pinned ? admission(f) : undefined;
          if (sponsor) sponsor.controls.upgraded = true;
          const service = (route?: typeof gateway) =>
            assemble({
              ledger: route ? sponsor!.withPin(route).ledger : f.ledger,
              fundingRoute: route,
              store,
              origins: [ORIGIN],
              auth,
            });
          let { app, worker } = service(sponsor ? upgraded : undefined);
          const server: Server = {
            ...f.options.server,
            getLedgerEntries: (...keys) =>
              keys[0]?.equals(codeKey(TESTNET.accountWasmHash))
                ? probe.getLedgerEntries(...keys)
                : f.options.server.getLedgerEntries(...keys),
          };
          const reads: number[] = [];
          const owners = new Map<string, number>();
          const cookies = new Set<string>();
          const logs: string[] = [];
          const bundles: unknown[] = [];
          const writes: string[] = [];
          let dropped = false;
          const config = {
            server,
            directory,
            configured: sponsor ? encode(upgraded) : undefined,
            log: (line: string) => logs.push(line),
            wait: async (ms: number) => f.advance(f.controls.now + Math.ceil(ms / 1000)),
            send: async (url: string, init: RequestInit) => {
              expect(url.startsWith(`${API}/`)).toBeTrue();
              expect(init.redirect).toBe("error");
              const headers = new Headers(init.headers);
              expect(headers.get("origin")).toBe(ORIGIN);
              const path = url.slice(API.length);
              const cookie = headers.get("cookie") ?? "";
              if (cookie) cookies.add(cookie.split("=")[1]!);
              if (path.startsWith("/public/")) expect(cookie).toBe("");
              if (init.method === "POST") writes.push(path);
              const response = await app.request(url, init);
              if (path.endsWith("/bundle")) bundles.push(await response.clone().json());
              // The two in-memory RPC adapters share one sequence of ledger closes.
              const latest = Math.max(f.controls.ledger, mock.state.ledger);
              f.controls.ledger = latest;
              mock.state.ledger = latest;
              if (path === "/auth/verify" && response.ok) {
                const owner = (await response.clone().json()).account;
                owners.set(response.headers.get("set-cookie")!.split(";")[0]!, owner.ruleId);
              }
              if (init.method === "GET" && path.startsWith("/runs/")) {
                reads.push(response.ok ? owners.get(cookie)! : response.status);
              }
              if (
                !dropped &&
                init.method === "POST" &&
                response.ok &&
                ((lost === "fund" && path === "/runs") ||
                  (lost === "retire" && path === "/auth/relay" && mock.txs.size === 4) ||
                  (lost === "revoke" && path.endsWith("/revoke")) ||
                  (lost === "close" && path.endsWith("/close")))
              ) {
                dropped = true;
                throw Error("Interrupted after commit");
              }
              // An owner can sign just before a release that shortens the windows.
              if (earlier && path === "/draft" && response.ok) {
                const { intent, ...draft } = await response.json();
                const { hash } = buildPlan(
                  f.ledger,
                  draft.nonce,
                  intent.owner,
                  { kind: "mission" },
                  { work: TERMS.workSeconds, filing: TERMS.filingSeconds },
                );
                return Response.json({ ...draft, intent: { ...intent, mandateHash: hash } });
              }
              return response;
            },
          };
          if (!sponsor && lost === "none") {
            const routed = (route?: typeof gateway) => ({
              ...config,
              configured: route && encode(route),
              send: async (url: string, init: RequestInit) => {
                const result = await config.send(url, init);
                return url.endsWith("/network")
                  ? Response.json({ ...(await result.json()), fundingRoute: route })
                  : result;
              },
            });
            await expect(run(funded, routed())).rejects.toThrow("STEED_FUNDING_GATEWAY");
            await expect(run(funded, routed({ ...gateway, address: d.core }))).rejects.toMatchObject({
              code: "ARTIFACT_MISMATCH",
            });
            await expect(run(funded, { ...config, configured: encode(gateway) })).rejects.toThrow(
              "STEED_FUNDING_GATEWAY",
            );
            expect(writes).toHaveLength(0);
          }
          if (sponsor && lost === "fund") {
            // No API response alone can authorize this policy. Invalid pins must stop even enrollment.
            for (const configured of [undefined, "invalid", encode(gateway)])
              await expect(run(funded, { ...config, configured })).rejects.toThrow(
                "STEED_FUNDING_GATEWAY",
              );
            expect(writes).toHaveLength(0);
            const changed = {
              ...config,
              send: async (url: string, init: RequestInit) => {
                const response = await config.send(url, init);
                return url.endsWith("/network") && writes.includes("/draft")
                  ? Response.json({ ...(await response.json()), fundingRoute: gateway })
                  : response;
              },
            };
            // A rollout between signing and POST must not consume this approval under a new policy.
            await expect(run(funded, changed)).rejects.toThrow("STEED_FUNDING_GATEWAY");
            await expect(run(funded, { ...changed, configured: encode(gateway) })).rejects.toThrow(
              "STEED_FUNDING_GATEWAY",
            );
            expect(writes).not.toContain("/runs");
            expect(f.signed).toHaveLength(0);
            await expect(run(funded, config)).rejects.toThrow();
            expect(dropped).toBeTrue();
            expect(f.signed).toHaveLength(2);
            // Recover an accepted start under a different, paused service, without an active gateway.
            sponsor.controls.offline = true;
            await store.setPaused(true);
            ({ app, worker } = service(gateway));
            config.configured = undefined;
          } else if (["fund", "revoke", "retire"].includes(lost))
            await expect(run(funded, config)).rejects.toThrow();
          const path = join(`${statePath}-funded-recovery`, "state.json");
          if (!sponsor && lost === "fund") {
            // Legacy direct journals had no route. Even a new local pin cannot change the original.
            const saved = JSON.parse(readFileSync(path, "utf8"));
            delete saved.mission.fundingRoute;
            writeFileSync(path, JSON.stringify(saved));
            config.configured = encode(upgraded);
          }
          const first = await run(funded, config);
          if (!("mission" in first) || !("deadline" in first.mission))
            throw Error("Expected an open case");
          expect(first.mission).toMatchObject({
            recoveredBy: [1, 2],
            retiredOwnerDenied: true,
            staleSession: "denied",
            status: "awaiting-refund",
            sponsorPolicyHash: sponsor ? upgraded.policyHash : null,
          });
          expect(reads.slice(-4)).toEqual([404, 401, 1, 2]);
          expect(reads[0]).toBe(0);
          expect(f.jobs.size).toBe(1);
          const [job] = f.jobs.values();
          expect(job?.plan.owner).toBe(first.account);
          expect(job?.revoked).toBeTrue();
          expect(job?.paid).toBe(0n);
          expect(job!.work_end - job!.opened).toBe(
            BigInt(earlier ? TERMS.workSeconds : FLIGHT_WINDOWS.work),
          );
          expect(f.signed).toHaveLength(3);
          if (sponsor) {
            const { fund, approve } = first.mission.transactions;
            const bad = {
              ...server,
              getTransaction: (hash: string) => server.getTransaction(hash === fund ? approve : hash),
            };
            await expect(run(funded, { ...config, server: bad })).rejects.toThrow("FUNDING_EFFECTS");
            expect(f.signed).toHaveLength(3);
          }
          f.advance(first.mission.deadline - 1);
          expect(await run(funded, config)).toEqual(first);
          expect(writes.some((path) => path.endsWith("/close"))).toBeFalse();
          f.advance(first.mission.deadline);
          if (lost === "worker") {
            expect(await worker.runOnce()).toBeTrue();
            expect(f.signed).toHaveLength(4);
          }
          if (lost === "close") await expect(run(funded, config)).rejects.toThrow();
          const final = await run(funded, config);
          expect(final).toMatchObject({
            mission: {
              status: "refunded",
              refundedStroops: "1000000000",
              grantConsumed: true,
              checks: {
                ledger: "confirmed",
                economics: "valid",
                freshness: "latest",
                proof: "not-required",
              },
            },
          });
          expect(await run(funded, config)).toEqual(final);
          expect(dropped).toBe(lost !== "none" && lost !== "worker");
          expect(mock.txs.size).toBe(4);
          expect(f.signed).toHaveLength(4);
          expect(
            writes.filter(
              (p) => p === "/draft" || p === "/runs" || p.endsWith("/revoke") || p.endsWith("/close"),
            ),
          ).toHaveLength(lost === "worker" ? 3 : 4);
          expect(existsSync(statePath)).toBeFalse();
          const state = JSON.parse(readFileSync(path, "utf8"));
          expect(state.mission.stale).toBeUndefined();
          expect(state.mission.fundingRoute).toEqual(sponsor ? upgraded : null);
          expect(statSync(path).mode & 0o777).toBe(0o600);
          expect(bundles).toHaveLength(2);
          const output = JSON.stringify({ logs, first, final, bundles });
          const secrets = [
            ...cookies,
            state.workspace,
            state.mission.runId,
            state.mission.start.approval.auth[0],
            state.mission.revoke.payload.auth[0],
            ...state.keys.flatMap((key: { id: string; der: string }) => [key.id, key.der]),
          ];
          expect(secrets.every((value) => !output.includes(value))).toBeTrue();
        } finally {
          mock.stop();
          await store.close();
        }
      }),
    );
  });
}

for (const { before, after } of [
  ...[0, 1, 2, 3, 4].map((after) => ({ before: 0, after })),
  ...[1, 2, 3, 4].map((before) => ({ before, after: 0 })),
]) {
  const interruption = before
    ? `lost request before ${before}`
    : after
      ? `lost reply after ${after}`
      : "no interruption";
  test.serial(`synthetic SAK lifecycle with simulated RPC, ${interruption}`, async () => {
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
        let now = Math.floor(Date.now() / 1000);
        const auth = createAuthRouter({
          origin: ORIGIN,
          sponsor: mock.sponsor,
          epoch: d.epoch,
          now: () => now,
        });
        const app = createApi({
          store,
          origins: [ORIGIN],
          auth,
          networkStatus: () => status,
          deployment: () => d,
        });
        const logs: string[] = [];
        const cookies = new Set<string>();
        const requests: string[] = [];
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
            const path = url.slice(API.length);
            requests.push(path);
            if (path === "/auth/relay" && ++relays === before) throw Error("Not delivered");
            const response = await app.request(url, init);
            const token = headers.get("cookie")?.split("=")[1];
            if (token) cookies.add(token);
            if (path === "/auth/relay" && relays === after) throw Error("Disconnected");
            return response;
          },
        };
        const path = join(statePath, "state.json");
        if (after || before) {
          await expect(run(flags, config)).rejects.toMatchObject({ code: "PENDING" });
          expect(mock.txs.size).toBe(after || before - 1);
        }
        if (before) {
          const interrupted = readFileSync(path, "utf8");
          const { pending, ...confirmed } = JSON.parse(interrupted);
          expect(pending.operationId).toBeTruthy();
          requests.length = 0;
          now += 119;
          await expect(run(flags, config)).rejects.toMatchObject({ code: "PENDING" });
          expect(readFileSync(path, "utf8") === interrupted).toBeTrue();
          now++;
          await expect(run(flags, config)).rejects.toThrow("OWNER_REQUEST_RETIRED");
          expect(readFileSync(path, "utf8").trim() === JSON.stringify(confirmed)).toBeTrue();
          expect(requests.filter((r) => r.startsWith("/auth/"))).toEqual([
            "/auth/reconcile",
            "/auth/reconcile",
          ]);
          expect(mock.txs.size).toBe(before - 1);
          expect(relays).toBe(before);
        }
        const result = await run(flags, config);
        expect(result.owners).toEqual([1, 2]);
        expect(result.revoked).toEqual([0]);
        expect(result.transactions.map((t) => t.hash)).toEqual([...mock.txs.keys()]);
        expect([...mock.rules.keys()]).toEqual([1, 2]);
        expect(await run(flags, config)).toEqual(result);
        expect(relays).toBe(before ? 5 : 4);
        expect(mock.txs.size).toBe(4);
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
  });
}
