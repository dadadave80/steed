import assert from "node:assert/strict";
import { resolve } from "node:path";
import { checkAsset, checkRelease, type SiteManifest } from "../packages/prover/src/artifacts";
import { assetParts } from "../packages/prover-worker/src/parts";

const publicRoot = resolve("apps/web/public");
const proofs = resolve(publicRoot, "proofs");
const manifest: SiteManifest = await Bun.file(resolve(proofs, "manifest.json")).json();
checkRelease(manifest);
const assets = [
  manifest.worker,
  ...Object.values(manifest.policies).flatMap((p) => [p.vk, p.wasm, p.zkey]),
];
for (const entry of assets) {
  const chunks = [];
  for (const part of assetParts(entry.file, entry.bytes, true)) {
    const data = await Bun.file(resolve(proofs, part.file)).bytes();
    assert.equal(data.byteLength, part.length);
    chunks.push(data);
  }
  await checkAsset(entry, Buffer.concat(chunks));
}
for (const name of [
  "bay/ortho.jpg",
  "bay/relief.png",
  "exhibits/dispatch.webp",
  "exhibits/disbursement.webp",
]) {
  assert(Bun.file(resolve(publicRoot, name)).size > 0, `Missing ${name}`);
}
for (const dir of [publicRoot, resolve("apps/web/.next/static")]) {
  for await (const path of new Bun.Glob("**/*").scan({ cwd: dir, onlyFiles: true, absolute: true })) {
    assert(
      Bun.file(path).size <= 4_194_304,
      `Split this file before serving it through a Vercel Function: ${path}`,
    );
  }
}
assert(await Bun.file(resolve("apps/web/.next/standalone/apps/web/server.js")).exists());
console.info("Verified hosted assets, proof file hashes and standalone output");
