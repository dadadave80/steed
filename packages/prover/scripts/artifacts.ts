// Offline build. Reject stale sources or replaced public keys before exposing a worker.

import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import {
  checkAsset,
  checkRelease,
  type ProofRelease,
  type SiteManifest,
  sha256,
} from "../src/artifacts";
import { verifyProof } from "../src/engine";
import { EXAMPLE_CONTEXT, exampleMission, examplePayments } from "../src/fixtures";
import { proofInputs } from "../src/inputs";
import { circuits, fingerprint, json, policies, release, root, site } from "./paths";

const RELEASE_SHA256 = "fb1f87965f33b72fd6026f5ccc6314f158861c0a6170fda7d681121d800e94a9";

async function build() {
  const raw = await Bun.file(resolve(release, "manifest.json")).bytes();
  assert.equal(await sha256(raw), RELEASE_SHA256, "Unrecognized Steed circuit release");
  const manifest: ProofRelease = JSON.parse(new TextDecoder().decode(raw));
  checkRelease(manifest);
  assert.equal(manifest.sharedSourceSha256, (await fingerprint(circuits, "lib/context.circom")).sha256);

  const files = new Map<string, Uint8Array>();
  for (const policy of policies) {
    const c = manifest.policies[policy];
    assert.equal(c.sourceSha256, (await fingerprint(circuits, `${policy}.circom`)).sha256);
    for (const asset of [c.vk, c.vector, c.wasm, c.zkey]) {
      const data = await Bun.file(resolve(release, asset.file)).bytes();
      await checkAsset(asset, data);
      files.set(asset.file, data);
    }
    const vector = JSON.parse(new TextDecoder().decode(files.get(c.vector.file)));
    const vk = JSON.parse(new TextDecoder().decode(files.get(c.vk.file)));
    const witness = policy === "mission" ? exampleMission() : examplePayments();
    assert.equal(vector.policy, policy);
    assert.deepEqual(
      vector.publicSignals,
      proofInputs({ context: EXAMPLE_CONTEXT, witness }).publicSignals,
    );
    assert(await verifyProof(vector, vk), "Invalid cross-language proof vector");
  }

  const build = await Bun.build({
    entrypoints: [resolve(root, "packages/prover-worker/src/worker.ts")],
    target: "browser",
    minify: true,
    sourcemap: "none",
    format: "esm",
  });
  if (!build.success) throw new AggregateError(build.logs, "Proof worker build failed");
  assert.equal(build.outputs.length, 1, "Worker must be self-contained");
  const worker = new Uint8Array(await build.outputs[0]!.arrayBuffer());
  const output: SiteManifest = {
    ...manifest,
    worker: { file: "worker.js", sha256: await sha256(worker), bytes: worker.length },
  };
  await mkdir(site, { recursive: true });
  files.set("worker.js", worker);
  for (const [name, data] of files) await Bun.write(resolve(site, name), data);
  await Bun.write(resolve(site, "manifest.json"), json(output));
  const digest = (await fingerprint(site, "manifest.json")).sha256;
  console.log("Steed proof artifacts verified. Testnet-only single-contributor setup.");
  console.log("Verified local directory:", site);
  console.log("Manifest SHA-256:", digest);
}

build().then(
  () => process.exit(0),
  (error) => {
    console.error(error);
    process.exit(1);
  },
);
