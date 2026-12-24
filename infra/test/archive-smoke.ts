import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import type { SiteManifest } from "../../packages/prover/src/artifacts";
import type { ProofBundle } from "../../packages/prover/src/signals";
import type { Response as WorkerResult } from "../../packages/prover-worker/src/protocol";
import { sampleNames } from "../sample-files";

async function verify(script: string, bundle: ProofBundle, vk: unknown) {
  const worker = new Worker(script, { type: "module" });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const reply = await new Promise<WorkerResult>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error("No response from bundled verifier")), 15_000);
      worker.onmessage = (event) => resolve(event.data);
      worker.onerror = () => reject(new Error("The verifier worker failed to load"));
      worker.postMessage({ type: "verify", bundle, vk });
    });
    assert(reply.type === "verified" && reply.valid, "Expected a valid saved proof");
  } finally {
    clearTimeout(timer);
    worker.terminate();
  }
}

export async function archiveSmoke(
  app: string,
  web: string,
  request: (path: string, method?: string) => Promise<Response>,
  examples: Map<string, string>,
  manifest: SiteManifest,
) {
  const routes = await Bun.file(join(app, ".next/routes-manifest.json")).json();
  assert(Object.values(routes.rewrites).flat().length === 0, "The preview must have no Next rewrites");
  for (const endpoint of ["/jobs", "/api/v1/guest-sessions", "/api/v1/runs"]) {
    const response = await request(endpoint, "POST");
    assert.equal(response.status, 404, endpoint);
    assert(!response.headers.has("set-cookie"), endpoint);
    await response.body?.cancel();
  }
  for (const [path, id] of examples) {
    const response = await request(`/r/${id}`);
    const target = response.headers.get("location");
    assert(target && [301, 302, 307, 308].includes(response.status), path);
    const url = new URL(target, response.url);
    assert.equal(url.origin, new URL(response.url).origin);
    assert.equal(url.pathname + url.search, path);
    await response.body?.cancel();
  }
  const proofs = join(web, "public/proofs");
  assert.deepEqual(readdirSync(proofs).sort(), [
    "manifest.json",
    "mission.vk.json",
    "mission.wasm",
    "mission.zkey",
    "payments.vk.json",
    "payments.wasm",
    "payments.zkey.part1",
    "payments.zkey.part2",
    "worker.js",
  ]);
  for (const dir of [join(web, "public"), join(web, ".next/static")]) {
    for (const file of new Bun.Glob("**/*").scanSync({
      cwd: dir,
      onlyFiles: true,
      absolute: true,
      dot: true,
    })) {
      const asset = Bun.file(file);
      const reviewed =
        file.startsWith(proofs + "/") &&
        /\/(mission\.(wasm|zkey)|payments\.wasm|payments\.zkey\.part[12])$/.test(file);
      assert(
        (reviewed || !/\.(map|ts|tsx|wasm|zkey|wtns)(?:\.part\d+)?$/i.test(file)) &&
          asset.size <= 4_194_304,
        file,
      );
      if (/\.(js|json|css)$/.test(file))
        assert(
          !/test-sentinel|STEED_(TESTNET_CONFIG|DATABASE_URL|WORKER_SECRET|GATEWAY_KEY)/.test(
            await asset.text(),
          ),
          file,
        );
    }
  }
  for (const item of [
    manifest.worker,
    manifest.policies.mission.vk,
    manifest.policies.mission.wasm,
    manifest.policies.mission.zkey,
    manifest.policies.payments.vk,
    manifest.policies.payments.wasm,
  ]) {
    const response = await request(`/proofs/${item.file}`);
    assert.equal(response.status, 200, item.file);
    const bytes = await response.bytes();
    assert.equal(createHash("sha256").update(bytes).digest("hex"), item.sha256);
    assert.equal(bytes.length, item.bytes);
  }
  let verified = 0;
  for (const name of sampleNames) {
    const { receipt, history } = await Bun.file(join(app, `lib/samples/${name}.json`)).json();
    for (const row of [receipt, ...history]) {
      if (!row.proof) continue;
      const bundle = row.proof as ProofBundle;
      assert.equal(row.keyHash, manifest.policies[bundle.policy].vk.sha256);
      const key = await Bun.file(join(proofs, `${bundle.policy}.vk.json`)).json();
      await verify(join(proofs, "worker.js"), bundle, key);
      verified++;
    }
  }
  assert.equal(examples.size, 10);
  assert.equal(verified, 6);
  console.info(
    `Archive-only Next.js, ${examples.size} receipt links and ${verified} browser-worker proofs verified`,
  );
}
