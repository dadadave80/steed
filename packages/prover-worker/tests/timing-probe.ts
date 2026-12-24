// Run the browser-target ESM bundle inside Bun's local Worker. All fetches are in-memory.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { sha256 } from "@steed/prover/artifacts";
import { EXAMPLE_CONTEXT as context, exampleMission, examplePayments } from "@steed/prover/fixtures";
import manifest from "../../../circuits/release/manifest.json";
import { type ProofTiming, proveInWorker, verifyInWorker } from "../src";

async function mockPage(mode: () => "same-origin" | "omit") {
  const output = await Bun.build({
    entrypoints: [resolve(import.meta.dir, "../src/worker.ts")],
    target: "browser",
    format: "esm",
    minify: true,
  });
  assert(output.success && output.outputs.length === 1);
  const bytes = new Uint8Array(await output.outputs[0]!.arrayBuffer());
  const worker = { file: "worker.js", bytes: bytes.length, sha256: await sha256(bytes) };
  const json = new TextEncoder().encode(JSON.stringify({ ...manifest, worker }));
  const files = new Map<string, Uint8Array>([
    ["manifest.json", json],
    ["worker.js", bytes],
  ]);
  for (const circuit of Object.values(manifest.policies)) {
    for (const { file } of [circuit.wasm, circuit.zkey, circuit.vk]) {
      files.set(
        file,
        await Bun.file(resolve(import.meta.dir, "../../../circuits/release", file)).bytes(),
      );
    }
  }
  const location = new URL("https://steed.invalid/");
  Object.defineProperty(globalThis, "window", { value: { location } });
  Object.defineProperty(globalThis, "fetch", {
    value: async (url: URL, init: RequestInit) => {
      assert(url.origin === location.origin && url.pathname.startsWith("/proofs/") && !init.body);
      assert(init.credentials === mode() && init.redirect === "error");
      init.signal?.throwIfAborted();
      const data = files.get(url.pathname.slice("/proofs/".length));
      assert(data);
      return new Response(new Uint8Array(data));
    },
  });
  return sha256(json);
}

function inspect(sample: ProofTiming, proving: boolean) {
  assert.deepEqual(Object.keys(sample).sort(), [
    "loadMs",
    "proveMs",
    "totalMs",
    "verifyMs",
    "witnessMs",
  ]);
  assert(Object.values(sample).every((n) => Number.isFinite(n) && n >= 0));
  assert(sample.totalMs + 1 >= sample.loadMs + sample.witnessMs + sample.proveMs + sample.verifyMs);
  assert(sample.verifyMs > 0 && sample.loadMs > 0);
  assert(sample.proveMs > 0 === proving && sample.witnessMs > 0 === proving);
}

async function exercise() {
  let gated = false;
  const manifestSha256 = await mockPage(() => (gated ? "same-origin" : "omit"));
  const samples: ProofTiming[] = [];
  const options = {
    manifestSha256,
    onTiming: (sample: ProofTiming) => {
      samples.push(sample);
    },
  };
  for (const witness of [exampleMission(), examplePayments()]) {
    samples.length = 0;
    const bundle = await proveInWorker({ context, witness }, options);
    assert.deepEqual(Object.keys(bundle).sort(), ["policy", "proof", "publicSignals"]);
    assert.equal(samples.length, 1);
    inspect(samples[0]!, true);
    assert(await verifyInWorker(bundle, options));
    assert.equal(samples.length, 2);
    inspect(samples[1]!, false);
    const changed = structuredClone(bundle);
    changed.publicSignals[0] = witness.policy === "mission" ? "1" : "4";
    assert.equal(await verifyInWorker(changed, options), false);
    assert.equal(samples.length, 2);
    assert(
      await verifyInWorker(bundle, {
        manifestSha256,
        onTiming() {
          throw Error("callback failed");
        },
      }),
    );
  }
  samples.length = 0;
  const request = { context, witness: exampleMission() };
  await assert.rejects(
    proveInWorker({ ...request, witness: { ...request.witness, policySalt: "bad" } }, options),
    { message: "EVIDENCE_INCOMPLETE" },
  );
  await assert.rejects(proveInWorker(request, { ...options, manifestSha256: "00".repeat(32) }), {
    message: "ARTIFACT_MISMATCH",
  });
  for (const phase of ["loading", "proving", "verifying", "done"]) {
    const controller = new AbortController();
    await assert.rejects(
      proveInWorker(request, {
        ...options,
        signal: controller.signal,
        onProgress(event) {
          if (event.phase === phase) controller.abort();
        },
      }),
      { name: "AbortError" },
    );
  }
  assert.equal(samples.length, 0);
  await proveInWorker(request, options);
  assert.equal(samples.length, 1);
  inspect(samples[0]!, true);
  gated = true;
  const protectedOptions = { manifestSha256, protectedPreview: true };
  const bundle = await proveInWorker(request, protectedOptions);
  assert(await verifyInWorker(bundle, protectedOptions));
  await assert.rejects(
    proveInWorker(request, { ...protectedOptions, baseUrl: "https://elsewhere.invalid/proofs/" }),
    { message: "ARTIFACT_MISMATCH" },
  );
}
await exercise();
