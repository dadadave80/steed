import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { noticeFiles } from "../runtime";
import { sampleNames } from "../sample-files";
import { inventory, runtimeSmoke } from "./runtime-smoke";

const root = resolve(process.argv[2] ?? ".");
const app = resolve(root, "apps/web");
const archive = process.argv[3] === "--archive";
const runtime = archive ? undefined : process.argv[3];
const launch = archive ? "web.sh" : "infra/web.sh";
const publicEnv = runtime ? await runtimeSmoke(runtime) : undefined;
const output = mkdtempSync(join(tmpdir(), "steed-web-build-"));
let processHandle: Bun.Subprocess | undefined;
try {
  for (const [src, dest] of [
    [join(app, ".next/standalone"), output],
    [join(app, ".next/static"), join(output, "apps/web/.next/static")],
    [join(app, "public"), join(output, "apps/web/public")],
    [join(root, launch), join(output, launch)],
  ] as const)
    cpSync(src, dest, { recursive: true, verbatimSymlinks: true });
  inventory(output, "Standalone web");
  for (const file of [
    "apps/api",
    "apps/runtime",
    "apps/worker",
    "packages/provision",
    "circuits/release",
    "apps/web/public/proofs/payments.zkey",
  ])
    assert(!existsSync(join(output, file)), file);
  const temporary = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = String(temporary.port);
  await temporary.stop(true);
  processHandle = Bun.spawn(["/bin/sh", launch, "--loopback"], {
    cwd: output,
    stdout: "inherit",
    stderr: "inherit",
    env: {
      PATH: process.env.PATH,
      PORT: port,
      ...publicEnv,
      ...(archive ? {} : { STEED_PREVIEW_SCOPE: "test:team", VERCEL_ENV: "preview" }),
      STEED_DATABASE_KEY: "test-sentinel",
      STEED_WORKER_SECRET: "test-sentinel",
      STEED_TESTNET_CONFIG: "test-sentinel",
      STEED_GATEWAY_KEY: "test-sentinel",
    },
  });
  const request = (path: string, method = "GET") =>
    fetch(`http://127.0.0.1:${port}${path}`, {
      signal: AbortSignal.timeout(9000),
      method,
      redirect: "manual",
      proxy: false,
    });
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
  const examples = new Map<string, string>();
  for (const name of sampleNames) {
    const { receipt, history } = await Bun.file(join(app, "lib/samples", `${name}.json`)).json();
    examples.set(`/examples/${name}`, receipt.publicId);
    for (const older of history)
      examples.set(`/examples/${name}?revision=${older.revision}`, older.publicId);
  }
  const comparisons: [string[], string][] = [
    [["/examples/clean", "/examples/delivery?revision=1"], "Two deliveries, one bonus"],
    [["/examples/delivery?revision=1", "/examples/delivery"], "The route bonus returned"],
    [["/examples/payments?revision=1", "/examples/payments"], "One more match"],
    [["/examples/delivery", "/examples/payments"], "One settlement contract"],
    [["/examples/partial-refund", "/examples/unfiled-correction"], "Why 11 XLM or 1 XLM?"],
  ];
  const pairs = new Map<string, string>(
    comparisons.map(
      ([paths, title]) =>
        [`/receipts/compare?ids=${paths.map((k) => examples.get(k)!).join(",")}`, title] as const,
    ),
  );
  const pages = [
    "/",
    "/app",
    "/missions",
    "/payments",
    "/verify",
    "/budgets",
    "/recover",
    "/lab",
    "/lab?case=payments",
    "/receipts",
    "/examples",
    "/receipts/compare",
    ...pairs.keys(),
    ...(!archive ? ["/r/sample", "/budgets/manage"] : []),
    "/docs",
    ...examples.keys(),
  ];
  for (const path of pages) {
    const response = await request(path);
    assert.equal(response.status, 200, path);
    const page = await response.text();
    assert(!page.includes("test-sentinel"));
    assert.equal(page.includes('data-steed-preview="1"'), !archive, path);
    assert(page.includes("Steed"));
    if (archive) {
      assert(page.includes("Testnet archive"), path);
      assert(!page.includes("Account and access"), path);
      assert(!response.headers.has("set-cookie"), path);
    }
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    const policy = response.headers.get("content-security-policy") ?? "";
    assert.match(policy, /worker-src 'self'/);
    assert.match(policy, /connect-src 'self' /);
    if (archive && (path === "/" || path === "/app" || path === "/examples"))
      assert(page.includes('href="/docs#fresh-delivery"'), path);
    if (path === "/docs") {
      assert(page.includes('id="fresh-delivery"'));
      assert(page.includes("bun run judge:fresh --confirm-testnet-writes"));
      for (const route of examples.keys()) assert(page.includes(`href="${route}"`), route);
      const deployment = await Bun.file(join(app, "lib/samples/deployment.json")).json();
      assert(page.includes(deployment.core), "Missing Testnet example pin");
    }
    if (path === "/receipts/compare") {
      for (const url of pairs.keys())
        assert(page.includes(`href="${url}"`), "Missing comparison " + url);
      assert(page.includes("First receipt") && page.includes("Second receipt"));
    }
    const title = pairs.get(path);
    if (title) {
      assert(page.includes(`<h1>${title}</h1>`), "Incorrect receipt comparison for " + path);
      assert(!response.headers.has("set-cookie"));
    }
    const id = examples.get(path);
    if (id) {
      assert(page.includes(id), path);
      assert(page.includes("https://stellar.expert/explorer/testnet/tx/"), path);
      assert(page.includes("https://stellar.expert/explorer/testnet/contract/"), path);
      assert.equal(page.includes("Superseded by revision"), path.includes("?revision="), path);
    }
    if (path === "/verify") {
      assert(
        page.includes('id="fee-check"') && page.includes("Check the copy"),
        "Interactive fee example missing",
      );
      for (const name of ["delivery", "payments"]) {
        const first = examples.get("/examples/" + name + "?revision=1");
        assert(first && page.includes(first), "Missing original claim " + name);
      }
    }
    if (publicEnv && path === "/verify")
      assert(
        page.includes(JSON.parse(publicEnv.STEED_PUBLIC_DEPLOYMENT).core),
        "Missing hosted deployment",
      );
  }
  for (const path of [
    "/jobs",
    "/api/v1/health",
    "/proofs/payments.zkey",
    "/journal.json",
    "/server.env",
    "/apps/runtime/src/testnet.ts",
    ...(archive
      ? [
          "/r/not-a-receipt",
          "/budgets/manage",
          "/examples/unknown",
          "/api/v1",
          "/missions/not-a-run",
          "/payments/not-a-run",
          "/api/v1/guest-sessions",
          "/api/v1/public/deployments/current",
          "/proofs/unknown.wasm",
          "/proofs/payments.zkey.part3",
          "/package.json",
          "/bun.lock",
          "/apps/web/lib/samples/clean.json",
          "/vercel.json",
          "/Dockerfile",
        ]
      : []),
  ]) {
    const response = await request(path);
    assert.equal(response.status, 404, path);
    await response.body?.cancel();
  }
  for (const name of noticeFiles) {
    const response = await request(`/licenses/${name}`);
    assert.equal(response.status, 200, name);
    const data = Buffer.from(await response.bytes());
    const source = archive ? join(app, "public/licenses") : root;
    assert(data.length && data.equals(await Bun.file(join(source, name)).bytes()), name);
    if (runtime) assert(data.equals(await Bun.file(join(runtime, name)).bytes()), name);
  }
  for (const path of [
    "bay/ortho.jpg",
    "exhibits/dispatch.webp",
    "exhibits/dispatch.glb",
    "exhibits/disbursement.glb",
    "exhibits/disbursement.webp",
    "proofs/worker.js",
    "proofs/payments.wasm",
  ]) {
    const response = await request(`/${path}`);
    assert.equal(response.status, 200, path);
    const bytes = await response.bytes();
    assert(bytes.length > 0 && bytes.length <= 4194304);
    assert.equal(
      createHash("sha256").update(bytes).digest("hex"),
      createHash("sha256")
        .update(await Bun.file(join(app, "public", path)).bytes())
        .digest("hex"),
    );
  }
  const manifest = await (await request("/proofs/manifest.json")).json();
  if (archive) {
    const { archiveSmoke } = await import("./archive-smoke");
    await archiveSmoke(app, join(output, "apps/web"), request, examples, manifest);
  }
  {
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
  }
} finally {
  if (processHandle) {
    processHandle.kill();
    await processHandle.exited;
  }
  rmSync(output, { recursive: true, force: true });
}
