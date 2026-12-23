import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(process.argv[2] ?? ".");
const app = resolve(root, "apps/web");
const output = mkdtempSync(join(tmpdir(), "steed-web-build-"));
let processHandle: Bun.Subprocess | undefined;
try {
  for (const [src, dest] of [
    [join(app, ".next/standalone"), output],
    [join(app, ".next/static"), join(output, "apps/web/.next/static")],
    [join(app, "public"), join(output, "apps/web/public")],
    [resolve(import.meta.dir, "../web.sh"), join(output, "infra/web.sh")],
  ] as const)
    cpSync(src, dest, { recursive: true, verbatimSymlinks: true });
  const temporary = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = String(temporary.port);
  await temporary.stop(true);
  processHandle = Bun.spawn(["/bin/sh", "infra/web.sh", "--loopback"], {
    cwd: output,
    stdout: "inherit",
    stderr: "inherit",
    env: { PATH: process.env.PATH, PORT: port, STEED_DATABASE_KEY: "test-sentinel" },
  });
  const request = (path: string) =>
    fetch(`http://127.0.0.1:${port}${path}`, { signal: AbortSignal.timeout(9000) });
  let ready = false;
  for (let i = 0; i < 80; i++) {
    if (processHandle.exitCode !== null) break;
    try {
      const response = await request("/");
      ready = response.status === 200;
      await response.body?.cancel();
      if (ready) break;
    } catch {}
    await Bun.sleep(100);
  }
  assert(ready, "The isolated Next.js bundle did not start");
  for (const path of ["/", "/app", "/missions", "/payments", "/verify", "/receipts", "/r/sample"]) {
    const response = await request(path);
    assert.equal(response.status, 200, path);
    const page = await response.text();
    assert(!page.includes("test-sentinel"));
    assert(page.includes("Steed"));
  }
  for (const path of ["/jobs", "/api/v1/health", "/proofs/payments.zkey"]) {
    const response = await request(path);
    assert.equal(response.status, 404, path);
    await response.body?.cancel();
  }
  for (const path of [
    "bay/ortho.jpg",
    "exhibits/dispatch.webp",
    "proofs/worker.js",
    "proofs/payments.wasm",
  ]) {
    const response = await request(`/${path}`);
    assert.equal(response.status, 200, path);
    const bytes = await response.bytes();
    assert(bytes.length > 0 && bytes.length <= 4194304);
  }
  const manifest = await (await request("/proofs/manifest.json")).json();
  const key = manifest.policies.payments.zkey;
  const bytes = Buffer.concat(
    await Promise.all(
      [1, 2].map(async (part) => {
        const response = await request(`/proofs/payments.zkey.part${part}`);
        assert.equal(response.status, 200);
        return response.bytes();
      }),
    ),
  );
  assert.equal(bytes.length, key.bytes);
  assert.equal(createHash("sha256").update(bytes).digest("hex"), key.sha256);
  console.info("Standalone Next.js, API isolation and reassembled proving key verified");
} finally {
  if (processHandle) {
    processHandle.kill();
    await processHandle.exited;
  }
  rmSync(output, { recursive: true, force: true });
}
