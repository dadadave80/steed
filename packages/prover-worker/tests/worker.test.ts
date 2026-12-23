import { expect, test } from "bun:test";
import { checkAsset, checkRelease, type ProofRelease, sha256 } from "@steed/prover/artifacts";
import { EXAMPLE_CONTEXT, exampleMission } from "@steed/prover/fixtures";
import type { ProofBundle } from "@steed/prover/signals";
import release from "../../../circuits/release/manifest.json";
import { proveInWorker, verifyInWorker } from "../src";

test("a pre-cancelled proof never starts a download", async () => {
  const controller = new AbortController();
  const reason = new Error("Cancelled");
  controller.abort(reason);
  await expect(
    proveInWorker(
      { context: EXAMPLE_CONTEXT, witness: exampleMission() },
      { signal: controller.signal, manifestSha256: "00".repeat(32) },
    ),
  ).rejects.toBe(reason);
});

test("invalid receipts fail before any worker initialization", async () => {
  expect(await verifyInWorker({} as ProofBundle, { manifestSha256: "" })).toBeFalse();
});

test("hashes, lengths, signal order and policy filenames are enforced", async () => {
  const data = Uint8Array.of(1, 2, 3);
  const asset = { file: "worker.js", bytes: data.length, sha256: await sha256(data) };
  await checkAsset(asset, data);
  for (const changed of [Uint8Array.of(1, 2, 4), data.slice(0, 2)]) {
    await expect(checkAsset(asset, changed)).rejects.toThrow("ARTIFACT_MISMATCH");
  }
  const manifest = structuredClone(release) as ProofRelease;
  checkRelease(manifest);
  expect(() => checkRelease({ ...manifest, signalOrder: [...manifest.signalOrder].reverse() })).toThrow(
    "ARTIFACT_MISMATCH",
  );
  manifest.policies.mission.vk.file = "payments.vk.json";
  expect(() => checkRelease(manifest)).toThrow("ARTIFACT_MISMATCH");
});

test("browser-target worker reports only completed, numeric phases and resumes after cancellation", async () => {
  // Isolate the mock page and in-memory fetch so no other test shares the shims.
  const child = Bun.spawn({
    cmd: [process.execPath, `${import.meta.dir}/timing-probe.ts`],
    env: {},
    stdout: "pipe",
    stderr: "pipe",
    timeout: 45000,
  });
  const [status, output, error] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  expect(status).toBe(0);
  expect(output.length).toBe(0);
  expect(error.length).toBe(0);
}, 50000);
