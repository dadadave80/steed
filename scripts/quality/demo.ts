// SPDX-License-Identifier: GPL-3.0-only
// Run from a disposable, fresh checkout after bun run test:host.
// bun --no-env-file scripts/quality/demo.ts
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { type ClaimInput, createServiceClient } from "@steed/api/client";
import type { DeskState } from "@steed/engine/desk";
import { type Asset, checkAsset, checkRelease, type SiteManifest } from "@steed/prover/artifacts";
import { prove } from "@steed/prover/engine";
import { type Deployment, deployment, type Receipt } from "@steed/schema";
import { checkReceipt, parseArchive } from "@steed/sdk/check";
import { proofAdapter } from "../../examples/verify-receipt/proof";
import { sampleNames } from "../../infra/sample-files";

const root = resolve(import.meta.dir, "../..");
const loopback = "127.0.0.1";

function ports() {
  const reserve = () =>
    Bun.serve({ hostname: loopback, port: 0, fetch: () => new Response(null, { status: 503 }) });
  const web = reserve(),
    api = reserve();
  try {
    assert(web.port && api.port && web.port !== api.port);
    return { web: web.port, api: api.port };
  } finally {
    web.stop(true);
    api.stop(true);
  }
}

function launch() {
  assert(process.cwd() === root, "Run in the checkout root");
  assert(
    !existsSync(".steed"),
    "Use a fresh checkout. Existing workspaces are never reused or removed.",
  );
  for (const dir of [".", "apps/web"]) {
    for (const path of new Bun.Glob(".env*").scanSync({ cwd: dir, dot: true }))
      assert(path === ".env.example", "Use a checkout without local environment files");
  }
  const { web, api } = ports();
  const env: NodeJS.ProcessEnv = {
    NODE_ENV: "production",
    STEED_NETWORK: "local",
    STEED_WEB_PORT: String(web),
    STEED_API_PORT: String(api),
    NEXT_TELEMETRY_DISABLED: "1",
    CARGO_NET_OFFLINE: "true",
    CI: "true",
  };
  for (const name of [
    "PATH",
    "HOME",
    "TMPDIR",
    "SHELL",
    "LANG",
    "LC_ALL",
    "BUN_INSTALL_CACHE_DIR",
    "CARGO_HOME",
    "CARGO_BUILD_JOBS",
    "RUSTUP_HOME",
    "DYLD_FALLBACK_LIBRARY_PATH",
  ])
    if (process.env[name]) env[name] = process.env[name];
  // Invoke the same entry point as bun run demo directly so SIGTERM reaches the launcher.
  const args = Bun.argv.includes("--prebuilt-host") ? ["--prebuilt-host"] : [];
  const child = Bun.spawn([process.execPath, "--no-env-file", "scripts/local.ts", "demo", ...args], {
    env,
    stdin: "ignore",
    stdout: "inherit",
    stderr: "inherit",
    detached: true,
  });
  return { child, origin: `http://${loopback}:${web}`, api: `http://${loopback}:${api}` };
}

async function page(origin: string, path: string) {
  const response = await fetch(origin + path, {
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  assert.equal(response.status, 200, `GET ${path}`);
  assert.match(response.headers.get("content-type") ?? "", /^text\/html/);
  const html = await response.text();
  assert(html.includes("Steed") && !html.includes('id="__next_error__"'), `Page failed ${path}`);
  return html;
}

async function gallery(origin: string) {
  const guide = await page(origin, "/docs");
  for (const name of sampleNames) {
    const { receipt, history } = parseArchive(
      await Bun.file(`apps/web/lib/samples/${name}.json`).json(),
    );
    for (const row of [receipt, ...history]) {
      const path = `/examples/${name}${row === receipt ? "" : `?revision=${row.revision}`}`;
      assert(guide.includes(`href="${path}"`), `Missing guide link ${path}`);
      const html = await page(origin, path);
      assert(html.includes(row.publicId), `Incorrect receipt on ${path}`);
      assert(html.includes("https://stellar.expert/explorer/testnet/tx/" + row.confirmed!.hash), path);
      assert(
        html.includes("https://stellar.expert/explorer/testnet/contract/" + row.agreement.core),
        path,
      );
      assert.equal(html.includes("Superseded by revision"), row !== receipt, path);
      assert.equal(
        html.includes("This is a historical receipt."),
        row !== receipt,
        `Incorrect history on ${path}`,
      );
    }
  }
  console.info("Developer guide links and all ten saved receipt pages passed.");
}

async function ready(origin: string, child: Bun.Subprocess, end: number) {
  while (Date.now() < end) {
    if (child.exitCode !== null || child.signalCode !== null) throw Error("Demo ended during startup");
    const res = await fetch(`${origin}/api/v1/health`, {
      redirect: "error",
      signal: AbortSignal.timeout(1500),
    }).catch(() => null);
    if (res?.ok) {
      assert.deepEqual(await res.json(), { ok: true, network: "local", paused: false });
      return;
    }
    await res?.body?.cancel();
    await Bun.sleep(400);
  }
  throw Error("Demo failed to become ready within ten minutes");
}

async function asset(origin: string, path: string) {
  const response = await fetch(origin + path, {
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  assert.equal(response.status, 200, `Missing ${path}`);
  return response.bytes();
}

async function staged(origin: string) {
  const bytes = await asset(origin, "/proofs/manifest.json");
  assert(
    Buffer.from(bytes).equals(await Bun.file("circuits/artifacts/local/site/manifest.json").bytes()),
  );
  const manifest: SiteManifest = JSON.parse(new TextDecoder().decode(bytes));
  checkRelease(manifest);
  async function part(info: Asset) {
    const data = await asset(origin, `/proofs/${info.file}`);
    await checkAsset(info, data);
    return data;
  }
  assert.equal(manifest.worker.file, "worker.js");
  await part(manifest.worker);
  for (const [file, path] of [
    ["packages/bay-scene/assets/ortho.jpg", "/bay/ortho.jpg"],
    ["packages/bay-scene/assets/relief.png", "/bay/relief.png"],
    ["THIRD_PARTY_NOTICES.md", "/licenses/THIRD_PARTY_NOTICES.md"],
    ["LICENSES/Dependencies.txt", "/licenses/LICENSES/Dependencies.txt"],
  ] as const) {
    const original = await Bun.file(file).bytes();
    assert(Buffer.from(original).equals(await asset(origin, path)), `Staged file differs at ${path}`);
  }
  return async (kind: "mission" | "payments") => {
    const release = manifest.policies[kind];
    const vk = JSON.parse(new TextDecoder().decode(await part(release.vk)));
    return { vk, wasm: await part(release.wasm), zkey: await part(release.zkey) };
  };
}

function session(origin: string) {
  let cookie = "";
  return createServiceClient<DeskState, Receipt>({
    async fetch(path, init) {
      const headers = new Headers(init?.headers);
      headers.set("origin", origin);
      if (cookie && init?.credentials !== "omit") headers.set("cookie", cookie);
      const res = await fetch(origin + path, {
        ...init,
        headers,
        redirect: "error",
        signal: AbortSignal.timeout(20_000),
      });
      const next = res.headers.get("set-cookie");
      if (next) {
        assert(/HttpOnly/i.test(next));
        cookie = next.split(";")[0]!;
      }
      return res;
    },
  });
}

async function execute(origin: string, pin: Deployment) {
  const artifacts = await staged(origin);
  const { check } = await proofAdapter(pin);
  const reader = session(origin);
  assert.equal(await reader.restore(), null);
  const paths = [
    { kind: "mission", deviation: true },
    { kind: "payments", rail: "x402" },
  ] as const;
  for (const path of paths) {
    const device = session(origin);
    await device.guest();
    const op = await device.start(path);
    assert.equal(op.status, "succeeded");
    const materials = await artifacts(path.kind);
    const end = Date.now() + 60_000;
    let s = (await device.run(op.runId)).state;
    while (s?.stage === "executing" && Date.now() < end) {
      await Bun.sleep(500);
      s = (await device.run(op.runId)).state;
    }
    assert(s?.request && s.stage === "provable" && s.agreement.network === "local");
    const proof = await prove(s.request, materials);
    const claim: ClaimInput = {
      revision: s.revision,
      publicSignals: proof.publicSignals,
      proof: { ...proof.proof, protocol: "groth16", curve: "bn128" },
    };
    assert.equal((await device.claim(op.runId, claim)).status, "succeeded");
    const settled = (await device.run(op.runId)).state;
    const id = settled?.receipts.at(-1)?.publicId;
    assert(settled?.stage === "held" && id);
    await device.logout();
    const receipt = await reader.receipt(id);
    assert.equal(receipt.confirmed, null);
    assert.equal(receipt.agreement.kind, path.kind);
    assert.equal(receipt.fees.paid, path.kind === "mission" ? "750000000" : "30000000");
    assert.equal(receipt.fees.held, path.kind === "mission" ? "250000000" : "10000000");
    assert.deepEqual(await checkReceipt(receipt, { pin, proof: check }), {
      proof: "valid",
      source: "pinned",
      economics: "valid",
      ledger: "local",
      freshness: "unknown",
    });
    await page(origin, `/r/${id}`);
    console.info(path.kind, "guest session, local proof, settlement and anonymous receipt passed.");
  }
}

async function run() {
  const { origin, api, child } = launch();
  const stop = () => child.kill("SIGTERM");
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  try {
    // The two processes launch in parallel. Avoid proxying while the API is still starting.
    const end = Date.now() + 10 * 60_000;
    await ready(api, child, end);
    await ready(origin, child, end);
    const pin = deployment.parse(
      JSON.parse(new TextDecoder().decode(await asset(origin, "/api/v1/public/deployments/current"))),
    );
    assert.equal(pin.network, "local");
    for (const path of ["/", "/missions", "/payments", "/verify"]) await page(origin, path);
    await gallery(origin);
    await execute(origin, pin);
  } finally {
    stop();
    const timeout = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) process.kill(-child.pid, "SIGKILL");
    }, 12_000);
    const code = await child.exited;
    clearTimeout(timeout);
    assert.equal(code, 0, "Local launcher failed to shut down cleanly");
    console.info("Local demo stopped cleanly.");
  }
}

run().then(
  () => process.exit(0),
  (error) => {
    console.error(error instanceof Error ? error.message : "Offline demo failed");
    process.exit(1);
  },
);
