import { mkdtemp } from "node:fs/promises";
import { resolve } from "node:path";
import { proofInputs, validBundle } from "@steed/prover";
import { checkRelease, type SiteManifest, sha256 } from "@steed/prover/artifacts";
import { verifyProof } from "@steed/prover/engine";
import { EXAMPLE_CONTEXT, exampleMission, examplePayments } from "@steed/prover/fixtures";

const site = resolve(import.meta.dir, "../../../circuits/artifacts/local/site");
const manifest = await Bun.file(resolve(site, "manifest.json")).bytes();
const pin = await sha256(manifest);
const parsed: SiteManifest = JSON.parse(new TextDecoder().decode(manifest));
checkRelease(parsed);
const allowed = new Set(["manifest.json", "worker.js"]);
for (const entry of Object.values(parsed.policies)) {
  for (const item of [entry.zkey, entry.wasm, entry.vk]) allowed.add(item.file);
}

// Optional, loopback-only handoff of synthetic public vectors to other runtimes.
const capture = process.argv.includes("--vectors") ? `/${crypto.randomUUID()}` : "";
const benchmark = process.argv.includes("--bench") ? "yes" : "no";
const output = capture ? await mkdtemp(resolve(site, "../browser-vectors-")) : "";
const expected = new Map<string, readonly string[]>(
  [exampleMission(), exampleMission(0), examplePayments(), examplePayments(true)].map((witness) => {
    const { policy, publicSignals } = proofInputs({ context: EXAMPLE_CONTEXT, witness });
    return [`${policy}-${publicSignals[0]}`, publicSignals] as const;
  }),
);

async function captureVector(request: Request) {
  const bundle: unknown = await request.json().catch(() => null);
  if (!validBundle(bundle)) return new Response(null, { status: 400 });
  const name = `${bundle.policy}-${bundle.publicSignals[0]}`;
  if (JSON.stringify(bundle.publicSignals) !== JSON.stringify(expected.get(name))) {
    return new Response(null, { status: 400 });
  }
  const key = await Bun.file(resolve(site, parsed.policies[bundle.policy].vk.file)).json();
  if (!(await verifyProof(bundle, key))) return new Response(null, { status: 400 });
  expected.delete(name);
  await Bun.write(resolve(output, `${name}.json`), `${JSON.stringify(bundle, null, 2)}\n`);
  return new Response(null, { status: 204 });
}

const build = await Bun.build({
  entrypoints: [resolve(import.meta.dir, "../tests/browser.ts")],
  target: "browser",
  format: "esm",
});
if (!build.success) throw new AggregateError(build.logs, "Browser harness compilation failed");
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  maxRequestBodySize: 4096,
  async fetch(request, server) {
    const { pathname, host } = new URL(request.url);
    if (host !== `127.0.0.1:${server.port}`) return new Response(null, { status: 403 });
    if (
      request.method === "POST" &&
      capture &&
      pathname === capture &&
      request.headers.get("origin") === server.url.origin &&
      request.headers.get("content-type") === "application/json"
    ) {
      return captureVector(request);
    }
    if (request.method !== "GET") return new Response(null, { status: 403 });
    if (pathname === "/") {
      return new Response(
        '<!doctype html><title>Steed proof checks</title><pre data-capture="' +
          capture +
          '" data-bench="' +
          benchmark +
          '" data-pin="' +
          pin +
          '">Browser verification\n</pre><script type="module" src="/exercise.js"></script>',
        {
          headers: {
            "Content-Type": "text/html; charset=utf-8",
            "Content-Security-Policy":
              "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' blob:; connect-src 'self'",
          },
        },
      );
    }
    if (pathname === "/exercise.js")
      return new Response(build.outputs[0]!, { headers: { "Content-Type": "text/javascript" } });
    const [, scope, file, ...rest] = pathname.split("/");
    if (
      rest.length ||
      !scope ||
      !/^(proofs|corrupt|bench-(mission|payments)-[1-5])$/.test(scope) ||
      !file ||
      !allowed.has(file)
    ) {
      return new Response(null, { status: 404 });
    }
    const asset = Bun.file(resolve(site, file));
    if (scope === "corrupt" && file === "mission.wasm") {
      const bytes = await asset.bytes();
      bytes[0] = 0xff;
      return new Response(bytes);
    }
    return new Response(asset, { headers: { "Cache-Control": "private, max-age=60" } });
  },
});
console.log("Steed local browser proof checks", server.url.toString());
if (output) console.log("Synthetic public browser vectors", output);
