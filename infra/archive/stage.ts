import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { RELEASE_SHA256 } from "../../packages/prover/scripts/paths";
import {
  checkAsset,
  checkRelease,
  type ProofRelease,
  sha256,
} from "../../packages/prover/src/artifacts";
import { assetParts } from "../../packages/prover-worker/src/parts";
import { archiveSource } from "./source";

assert.equal(process.env.STEED_ARCHIVE_ONLY, "1");
assert.equal(process.env.STEED_HOSTED, "1");
const source = resolve("circuits/release");
const output = resolve("apps/web/public/proofs");
writeFileSync("apps/web/steed-source.tar.gz", archiveSource("."));
mkdirSync(output, { recursive: true });
const raw = await Bun.file(resolve(source, "manifest.json")).bytes();
assert.equal(await sha256(raw), RELEASE_SHA256);
const release: ProofRelease = JSON.parse(new TextDecoder().decode(raw));
checkRelease(release);
for (const kind of ["mission", "payments"] as const) {
  const { vk, wasm, zkey } = release.policies[kind];
  for (const asset of [vk, wasm, zkey]) {
    const bytes = await Bun.file(resolve(source, asset.file)).bytes();
    await checkAsset(asset, bytes);
    for (const part of assetParts(asset.file, asset.bytes, true)) {
      await Bun.write(resolve(output, part.file), bytes.subarray(part.start, part.start + part.length));
    }
  }
}
// Local proofs use the same reviewed release as the funded runs.
const build = await Bun.build({
  entrypoints: [resolve("packages/prover-worker/src/worker.ts")],
  target: "browser",
  minify: true,
  sourcemap: "none",
  format: "esm",
});
assert(build.success && build.outputs.length === 1, "Standalone proof worker build failed");
const sourceBytes = new Uint8Array(await build.outputs[0]!.arrayBuffer());
const worker = { file: "worker.js", sha256: await sha256(sourceBytes), bytes: sourceBytes.length };
await Bun.write(resolve(output, worker.file), sourceBytes);
await Bun.write(
  resolve(output, "manifest.json"),
  `${JSON.stringify({ ...release, worker }, null, 2)}\n`,
);
