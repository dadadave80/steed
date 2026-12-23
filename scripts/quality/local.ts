import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ClaimInput, ClientError, createServiceClient } from "@steed/api/client";
import { openStore, ServiceError, type Store } from "@steed/db";
import type { SavedState } from "@steed/engine";
import type { DeskState } from "@steed/engine/desk";
import { localLedger } from "@steed/engine/local";
import type { Policy } from "@steed/prover";
import {
  type Asset,
  checkAsset,
  checkRelease,
  type ProofRelease,
  sha256,
} from "@steed/prover/artifacts";
import { proveWithTiming } from "@steed/prover/engine";
import { assemble, localPayments } from "@steed/runtime";
import type { Receipt } from "@steed/schema";
import { checkProofRelease, PROOF_MANIFEST_SHA256 } from "@steed/sdk/rpc";

// Standard Hono Request objects. No listening socket, remote fetch, pre-existing database or project key.
const origin = "http://localhost:4310";
export const elapsed = (start: number) => Math.round((performance.now() - start) * 10) / 10;

export function denied(action: Promise<unknown>, code: string) {
  return assert.rejects(action, (e: unknown) => e instanceof ClientError && e.detail.code === code);
}

function newDevice(request: (path: string, init?: RequestInit) => Promise<Response>) {
  let cookie = "";
  let drop = false;
  const client = createServiceClient<DeskState, Receipt>({
    fetch: async (path, init) => {
      const headers = new Headers(init?.headers);
      if (cookie && init?.credentials !== "omit") headers.set("cookie", cookie);
      headers.set("origin", origin);
      const response = await request(path, { ...init, headers });
      const next = response.headers.get("set-cookie")?.split(";")[0];
      if (next) cookie = next;
      if (drop && path.endsWith("/claims") && response.ok) {
        drop = false;
        await response.arrayBuffer();
        throw Error("Simulated lost claim response");
      }
      return response;
    },
  });
  return {
    ...client,
    async auditSession(store: Store) {
      const session = await store.getSession(cookie.split("=")[1]);
      assert(session);
      return session;
    },
    dropNextClaimResponse: () => {
      drop = true;
    },
  };
}
export type Device = ReturnType<typeof newDevice>;

async function artifacts() {
  const read = (name: string) => Bun.file(join(import.meta.dir, "../../circuits/release", name)).bytes();
  const raw = await read("manifest.json");
  assert.equal(await sha256(raw), PROOF_MANIFEST_SHA256);
  const release: ProofRelease = JSON.parse(new TextDecoder().decode(raw));
  checkRelease(release);
  const load = async (spec: Asset) => {
    const data = await read(spec.file);
    await checkAsset(spec, data);
    return data;
  };
  const policy = async (kind: Policy) => {
    const { wasm, zkey } = release.policies[kind];
    return { wasm: await load(wasm), zkey: await load(zkey) };
  };
  return { mission: await policy("mission"), payments: await policy("payments") };
}

export async function withHost<T>(run: (host: Host) => Promise<T>) {
  const directory = await mkdtemp(join(tmpdir(), "steed-journeys-"));
  const seed = randomBytes(32);
  const encryptionKey = randomBytes(32);
  const clock = { now: 1_800_000_000 };
  let restarts = 0;
  const open = async () => {
    const ledger = localLedger(seed);
    assert.equal(ledger.deployment.network, "local");
    checkProofRelease(ledger.deployment);
    const store = await openStore({
      sqlitePath: join(directory, "journeys.sqlite"),
      encryptionKey,
      network: "local",
      epoch: ledger.deployment.epoch,
      clock: () => clock.now,
    });
    return { ledger, store, ...assemble({ store, ledger, payments: localPayments() }) };
  };
  let service: Awaited<ReturnType<typeof open>> | undefined;
  try {
    const start = performance.now();
    const assets = await artifacts();
    const loadMs = elapsed(start);
    service = await open();
    const request = async (path: string, init?: RequestInit) => {
      const response = await service!.app.request(origin + path, init);
      assert.match(response.headers.get("cache-control") ?? "", /no-store/);
      assert.equal(response.headers.get("referrer-policy"), "no-referrer");
      return response;
    };
    const restart = async () => {
      const pin = service!.ledger.deployment;
      await service!.store.close();
      service = undefined;
      service = await open();
      assert.deepEqual(service.ledger.deployment, pin);
      restarts++;
    };
    return await run({
      clock,
      loadMs,
      request,
      get restarts() {
        return restarts;
      },
      get live() {
        return service!;
      },
      device: () => newDevice(request),
      restart,
      // Lose the entire worker result between local Wasm execution and its database commit.
      // Local token effects replay from committed history. This is not RPC reconciliation.
      async abandonFinish() {
        const job = await service!.store.take<SavedState>();
        assert(job && job.context.kind === "finish" && !job.context.resuming);
        const provisional = await service!.execute(job.context);
        assert.equal(provisional.state.stage, "provable");
        await restart();
        const { lease } = job;
        const { worker, store } = service!;
        clock.now = lease.expiresAt - 1;
        assert.equal(await worker.runOnce(lease.operationId), false);
        clock.now++;
        await assert.rejects(
          store.complete(lease, provisional),
          (e: unknown) => e instanceof ServiceError && e.code === "STALE_REVISION",
        );
        assert(await worker.runOnce(lease.operationId));
        assert.equal(await worker.runOnce(lease.operationId), false);
        await assert.rejects(
          store.heartbeat(lease),
          (e: unknown) => e instanceof ServiceError && e.code === "STALE_REVISION",
        );
        return lease;
      },
      async prove(state: DeskState) {
        assert(state.stage === "provable" && state.request);
        const policy = state.request.witness.policy;
        const { bundle, timing } = await proveWithTiming(state.request, {
          ...assets[policy],
          vk: service!.ledger.keys[policy],
        });
        const input: ClaimInput = {
          revision: state.revision,
          publicSignals: bundle.publicSignals,
          proof: { ...bundle.proof, protocol: "groth16", curve: "bn128" },
        };
        return { input, timing };
      },
    });
  } finally {
    await service?.store.close();
    seed.fill(0);
    encryptionKey.fill(0);
    await rm(directory, { recursive: true, force: true });
  }
}

type Service = ReturnType<typeof assemble> & {
  ledger: ReturnType<typeof localLedger>;
  store: Awaited<ReturnType<typeof openStore>>;
};
export interface Host {
  clock: { now: number };
  loadMs: number;
  live: Service;
  restarts: number;
  device(): Device;
  request(path: string, init?: RequestInit): Promise<Response>;
  restart(): Promise<void>;
  abandonFinish(): Promise<import("@steed/db").Lease>;
  prove(
    state: DeskState,
  ): Promise<{ input: ClaimInput; timing: import("@steed/prover/engine").CoreTiming }>;
}
