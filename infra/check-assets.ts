import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { resolve } from "node:path";
import { deployment } from "@steed/schema";
import { parseArchive, trusted } from "@steed/sdk";
import { testnetPin } from "@steed/sdk/rpc";
import { checkAsset, checkRelease, type SiteManifest } from "../packages/prover/src/artifacts";
import { assetParts } from "../packages/prover-worker/src/parts";
import { noticeFiles } from "./runtime";
import { sampleHashes, sampleNames, verifySampleFiles } from "./sample-files";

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
  "exhibits/dispatch.glb",
  "exhibits/disbursement.glb",
  "exhibits/disbursement.webp",
]) {
  assert(Bun.file(resolve(publicRoot, name)).size > 0, `Missing ${name}`);
}
for (const file of noticeFiles) {
  const data = await Bun.file(file).bytes();
  assert(
    data.length &&
      Buffer.from(data).equals(await Bun.file(resolve(publicRoot, "licenses", file)).bytes()),
    file,
  );
}
const samples = resolve("apps/web/lib/samples");
{
  verifySampleFiles(".");
  const files = sampleNames.map((name) => name + ".json");
  assert.deepEqual(
    readdirSync(samples).sort(),
    Object.keys(sampleHashes)
      .map((name) => name + ".json")
      .sort(),
  );
  const pin = testnetPin(deployment.parse(await Bun.file(resolve(samples, "deployment.json")).json()));
  for (const file of files) {
    const archive = await Bun.file(resolve(samples, file)).json();
    assert.equal(archive?.format, "steed-receipt-v1");
    const { receipt, history } = parseArchive(archive);
    assert(
      [receipt, ...history].every((r) => trusted(r, pin) && r.confirmed),
      file,
    );
  }
}
const privateSetting =
  /STEED_(?:TESTNET_CONFIG|DATABASE_(?:URL|KEY)|WORKER_(?:SECRET|URL)|GATEWAY_KEY|TESTNET_WRITES)/;
for (const dir of [publicRoot, resolve("apps/web/.next/static")]) {
  for await (const path of new Bun.Glob("**/*").scan({ cwd: dir, onlyFiles: true, absolute: true })) {
    if (/\.(?:html|json|css|[cm]?js)$/.test(path))
      assert(
        !privateSetting.test(await Bun.file(path).text()),
        "Browser asset contains server configuration",
      );
    assert(!/\.(?:map|sqlite|env|secret|key|pem)$/.test(path), path);
    assert(
      Bun.file(path).size <= 4_194_304,
      `Split this file before serving it through a Vercel Function: ${path}`,
    );
  }
}
assert(await Bun.file(resolve("apps/web/.next/standalone/apps/web/server.js")).exists());
console.info("Verified hosted assets, proof file hashes and standalone output");
