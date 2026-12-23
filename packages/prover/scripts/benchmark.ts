// Offline only. Each process works on one public synthetic example twice.
import { arch, cpus, release as osRelease, platform, totalmem } from "node:os";
import { resolve } from "node:path";
import { type Asset, checkAsset, checkRelease, type ProofRelease, sha256 } from "../src/artifacts";
import type { CoreTiming, ProvingAssets } from "../src/engine";
import { EXAMPLE_CONTEXT, exampleMission, examplePayments } from "../src/fixtures";
import type { Policy } from "../src/signals";
import { json, policies, RELEASE_SHA256, release } from "./paths";

const count = 5;
type Timing = CoreTiming & { loadMs: number; totalMs: number };
type Pair = { cold: Timing; warm: Timing };
const fields = ["loadMs", "witnessMs", "proveMs", "verifyMs", "totalMs"] as const;
const round = (value: number) => Math.round(value * 100) / 100;

async function manifest(): Promise<ProofRelease> {
  const raw = await Bun.file(resolve(release, "manifest.json")).bytes();
  if ((await sha256(raw)) !== RELEASE_SHA256) throw Error("ARTIFACT_MISMATCH");
  const data: ProofRelease = JSON.parse(new TextDecoder().decode(raw));
  checkRelease(data);
  return data;
}
async function load(policy: Policy): Promise<ProvingAssets> {
  const assets = (await manifest()).policies[policy];
  const file = async (a: Asset) => {
    const raw = await Bun.file(resolve(release, a.file)).bytes();
    await checkAsset(a, raw);
    return raw;
  };
  const [wasm, zkey, key] = await Promise.all([file(assets.wasm), file(assets.zkey), file(assets.vk)]);
  return { wasm, zkey, vk: JSON.parse(new TextDecoder().decode(key)) };
}

async function run(policy: Policy): Promise<Timing> {
  const witness = policy === "mission" ? exampleMission() : examplePayments();
  const started = performance.now();
  const artifacts = await load(policy);
  const loadMs = performance.now() - started;
  const { proveWithTiming } = await import("../src/engine");
  const { bundle, timing } = await proveWithTiming({ context: EXAMPLE_CONTEXT, witness }, artifacts);
  const totalMs = performance.now() - started;
  if (bundle.policy !== policy || bundle.publicSignals[0] !== (policy === "mission" ? "0" : "3"))
    throw Error("INVALID_PROOF");
  return {
    loadMs: round(loadMs),
    witnessMs: round(timing.witnessMs),
    proveMs: round(timing.proveMs),
    verifyMs: round(timing.verifyMs),
    totalMs: round(totalMs),
  };
}

async function pair(policy: Policy): Promise<Pair> {
  const child = Bun.spawn({
    cmd: [process.execPath, import.meta.path, "--pair", policy],
    env: {},
    stdout: "pipe",
    stderr: "ignore",
    timeout: 120000,
  });
  const [code, output] = await Promise.all([child.exited, new Response(child.stdout).text()]);
  if (code !== 0) throw Error("BENCHMARK_FAILED");
  const result: Pair = JSON.parse(output);
  for (const sample of [result.cold, result.warm]) {
    if (
      Object.keys(sample).length !== fields.length ||
      fields.some((k) => !Number.isFinite(sample[k]) || sample[k] < 0)
    )
      throw Error("INVALID_MEASUREMENT");
  }
  return result;
}

function stats(samples: Timing[]) {
  const statistic = (index: number) =>
    Object.fromEntries(
      fields.map((name) => {
        const sorted = samples.map((sample) => sample[name]).sort((a, b) => a - b);
        return [name, sorted[index]];
      }),
    );
  return { samples, median: statistic(2), worst: statistic(4) };
}

async function benchmark() {
  const startedAt = new Date().toISOString();
  const assets = await manifest();
  const pairs: Record<Policy, Pair[]> = { mission: [], payments: [] };
  for (let i = 0; i < count; i++) {
    for (const policy of policies) pairs[policy].push(await pair(policy));
  }
  const report = (policy: Policy) => {
    const { wasm, zkey, vk } = assets.policies[policy];
    return {
      assetBytes: {
        wasm: wasm.bytes,
        zkey: zkey.bytes,
        vk: vk.bytes,
        total: wasm.bytes + zkey.bytes + vk.bytes,
      },
      cold: stats(pairs[policy].map((p) => p.cold)),
      warm: stats(pairs[policy].map((p) => p.warm)),
    };
  };
  const cores = cpus();
  return {
    schema: "steed.prover.benchmark.v1",
    startedAt,
    finishedAt: new Date().toISOString(),
    releaseSha256: RELEASE_SHA256,
    setup: assets.setup,
    platform: {
      runtime: "Bun",
      bun: Bun.version,
      os: platform(),
      kernel: osRelease(),
      arch: arch(),
      cpu: cores[0]?.model,
      logicalCores: cores.length,
      memoryGiB: totalmem() / 1024 ** 3,
    },
    method: {
      pairsPerPolicy: count,
      source: "Synthetic mission deviation and three matched payments",
      cold: "First proof in a fresh Bun process",
      warm: "Second proof in that process",
      load: "Read and verify local manifest, witness Wasm, proving key and verification key on each attempt. OS disk cache unchanged.",
      witness: "Prepare circuit inputs and calculate the in-memory witness",
      proving: "Single-threaded snarkjs Groth16 proving",
      verification: "Local snarkjs proof check under Bun",
      total:
        "Elapsed milliseconds from first file access through local verification, including proof engine import. Process startup excluded.",
      limits:
        "No browser, network download, device emulation or ledger confirmation. Each column is summarized independently.",
    },
    mission: report("mission"),
    payments: report("payments"),
  };
}

async function main() {
  const args = Bun.argv.slice(2);
  if (args.length === 0) return benchmark();
  const policy = args[1];
  if (args.length !== 2 || args[0] !== "--pair" || (policy !== "mission" && policy !== "payments"))
    throw Error("INVALID_INPUT");
  return { cold: await run(policy), warm: await run(policy) };
}

try {
  await Bun.write(Bun.stdout, json(await main()));
  // The local snarkjs verifier may retain worker threads.
  process.exit(0);
} catch {
  await Bun.write(
    Bun.stderr,
    "Benchmark failed. Check the pinned release and local Bun installation.\n",
  );
  process.exit(1);
}
