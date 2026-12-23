// SPDX-License-Identifier: GPL-3.0-only
import { strict as assert } from "node:assert";
import { ALLOWANCE_METRES, BAY_FRAME, EXCEPTION_INDEX, REFERENCE, sampleDistance } from "@steed/mission";
import {
  type Asset,
  checkAsset,
  checkRelease,
  type ProofRelease,
  sha256,
} from "@steed/prover/artifacts";
import { prove } from "@steed/prover/engine";
import { EXAMPLE_CONTEXT } from "@steed/prover/fixtures";
import { RELEASE_SHA256, release } from "../../packages/prover/scripts/paths";
import { fromMavlink, mapFlight } from "../../packages/telemetry/src";
import { fixture, type SyntheticLog } from "./fixture";

export function decode(log: SyntheticLog) {
  if (log.origin !== "synthetic") throw Error("Synthetic examples only");
  return mapFlight({
    frame: BAY_FRAME.id,
    launchMs: log.launchMs,
    observations: log.records.map(({ message, fixValid }) => fromMavlink(message, fixValid)),
  });
}

async function missionAssets() {
  const read = (name: string) => Bun.file(`${release}/${name}`).bytes();
  const raw = await read("manifest.json");
  assert.equal(await sha256(raw), RELEASE_SHA256, "Unrecognized proof release");
  const decodeJson = (bytes: Uint8Array) => JSON.parse(new TextDecoder().decode(bytes));
  const manifest: ProofRelease = decodeJson(raw);
  checkRelease(manifest);
  const load = async (asset: Asset) => {
    const bytes = await read(asset.file);
    await checkAsset(asset, bytes);
    return bytes;
  };
  const mission = manifest.policies.mission;
  return {
    wasm: await load(mission.wasm),
    zkey: await load(mission.zkey),
    vk: decodeJson(await load(mission.vk)),
  };
}

export async function inspect(log: SyntheticLog) {
  const samples = decode(log);
  // Public test values only. The circuit receives the mapped log, never a route selector.
  const witness = {
    policy: "mission" as const,
    policySalt: "01".repeat(32),
    evidenceSalt: "02".repeat(32),
    reference: REFERENCE,
    samples,
  };
  // prove() checks all six public signals and verifies the proof with the supplied key.
  const { publicSignals } = await prove({ context: EXAMPLE_CONTEXT, witness }, await missionAssets());
  const offsets = samples.map((point, i) => sampleDistance(point, REFERENCE[i]!));
  const outside = samples.filter((_, i) => offsets[i]! > ALLOWANCE_METRES).map((p) => p.index);
  assert.equal(publicSignals[0], outside.length ? "0" : "1", "Unexpected mission outcome");
  return {
    origin: log.origin,
    samples: samples.length,
    point11Metres: offsets[EXCEPTION_INDEX - 1]!,
    outside,
    outcome: publicSignals[0],
  };
}

async function demonstrate() {
  const lines = [
    `Synthetic GLOBAL_POSITION_INT · every ${BAY_FRAME.secondsPerSample} s · corridor limit ${ALLOWANCE_METRES} m inclusive`,
  ];
  for (const route of ["inside", "exception"] as const) {
    const result = await inspect(fixture(route));
    const status = result.outside.length
      ? "outside at point " + result.outside.join(", ")
      : "all inside";
    lines.push(
      `Synthetic ${route} · ${result.samples} samples · point 11 at 05:00 is ${result.point11Metres} m from plan · ${status} · outcome ${result.outcome} · proof verified`,
    );
  }
  const incomplete = fixture("exception");
  incomplete.records.splice(EXCEPTION_INDEX - 1, 1);
  assert.throws(() => decode(incomplete), /Expected one complete Bay v1 log/);
  lines.push("Synthetic missing point 11 · rejected before proving");
  return lines.join("\n");
}

if (import.meta.main) {
  const notice =
    "Steed · Synthetic Bay telemetry · Offline · Test-only Groth16 setup\n" +
    "The proof checks sampled positions only. Device identity, fix quality, delivery and settlement are unverified.\n";
  const args = Bun.argv.slice(2);
  if (args.length) {
    console.log(notice + "Usage: bun --no-env-file --no-install examples/telemetry-run/index.ts");
    if (args.length !== 1 || args[0] !== "--help") process.exitCode = 2;
  } else {
    try {
      // Flush before exiting the CLI because the snarkjs verifier retains a worker pool.
      await Bun.write(Bun.stdout, notice + (await demonstrate()) + "\n");
      process.exit(0);
    } catch {
      await Bun.write(
        Bun.stderr,
        notice + "Check the synthetic log and pinned mission proof files. Demonstration failed.\n",
      );
      process.exit(1);
    }
  }
}
