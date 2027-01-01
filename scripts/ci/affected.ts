// SPDX-License-Identifier: GPL-3.0-only
import { appendFileSync } from "node:fs";
import { previewFiles } from "../../infra/archive/inputs";
import { noticeFiles } from "../../infra/runtime";
import { included } from "../../infra/test/context";
import { postgresSuite } from "../../infrastructure/services/postgres-suite";
import { changes, git } from "./changes";
import { imports } from "./imports";
import { rustChecks } from "./rust";

// Keep inexpensive suites together. Each matrix leg gets only the affected
// files in its group, including cross-workspace consumers and test fixtures.
const groups: Record<string, string> = {
  "apps/web": "Web",
  "packages/bay-scene": "Web",
  "art/exhibits": "Web",
  "apps/api": "API and workers",
  "apps/worker": "API and workers",
  "apps/runtime": "Runtime",
  "packages/accounts": "Accounts",
  "packages/auth-service": "Accounts",
  "packages/db": "Storage",
  "packages/shipments": "Storage",
  "packages/engine": "Execution",
  "packages/mission": "Execution",
  "packages/telemetry": "Execution",
  "packages/paid-service": "Payments",
  "packages/payment-agent": "Payments",
  "packages/relay": "Payments",
  "packages/schema": "SDK",
  "packages/chain": "SDK",
  "packages/sdk": "SDK",
  "packages/prover": "Proofs",
  "packages/prover-worker": "Proofs",
  "packages/observer": "Observer",
  "examples/observer-run": "Observer",
  "packages/testnet": "Testnet",
  "packages/provision": "Testnet",
  "scripts/quality/judge": "Receipts",
  "scripts/quality/restart": "Recovery",
  "scripts/quality/window": "Recovery",
  "scripts/ci": "CI routing",
};

const test = /[._](?:test|spec)\.[cm]?[jt]sx?$/;
const code = /\.[cm]?[jt]sx?$/;
const root = (p: string) =>
  p
    .split("/")
    .slice(0, p.startsWith("scripts/quality/") ? 3 : 2)
    .join("/");
const group = (p: string) =>
  groups[root(p)] ??
  (p.startsWith("examples/") ? "Examples" : p.startsWith("infra/") ? "Hosting" : "Tooling");

const rootConfig = new Set([
  ".editorconfig",
  ".gitignore",
  ".dockerignore",
  "biome.json",
  "vercel.json",
  "tsconfig.json",
  "Cargo.toml",
  "Cargo.lock",
  "rust-toolchain.toml",
  "LICENSE",
]);
const bunConfig = new Set([
  ".bun-version",
  "package.json",
  "bunfig.toml",
  "bun.lock",
  "tsconfig.base.json",
  ".github/actions/setup-bun/action.yml",
]);
const directories = new Set([
  "apps",
  "packages",
  "contracts",
  "tools",
  "scripts",
  "infrastructure",
  "infra",
  "examples",
  "art",
  "circuits",
  "LICENSES",
]);
function unknown(path: string) {
  if (bunConfig.has(path) || rootConfig.has(path)) return false;
  if (path === ".github/workflows/soroban.yml" || path === ".github/actions/rehearsal/action.yml")
    return false;
  if (path.startsWith("scripts/ci/")) return !test.test(path);
  return !directories.has(path.split("/")[0]!);
}

// Null means no safe comparison. Never turn an unreadable diff into a green no-op.
export function router(tracked: string[]) {
  const consumers = imports(tracked);
  const tests = new Set(tracked.filter((p) => test.test(p)));
  return (paths: string[] | null) => {
    // The earlier demos' page, notices and archived documentation have explicit readers below.
    const changed = (paths ?? []).filter((p) => !p.endsWith(".md"));
    const full = paths === null || changed.some(unknown);
    const has = (re: RegExp) => full || changed.some((p) => re.test(p));
    const bun = full || changed.some((p) => bunConfig.has(p));
    const native = rustChecks(
      changed,
      has(/^(?:Cargo\.(toml|lock)|rust-toolchain\.toml|\.github\/workflows\/soroban\.yml)$/),
    );
    const core = native.abi || native.host || has(/^\.github\/actions\/rehearsal\//);
    const proofs = has(/^circuits\/(?!\.)/);
    const samples = has(/^apps\/web\/lib\/samples\//);
    const notices = noticeFiles.some((p) => paths?.includes(p));
    const archive = paths?.some((p) => previewFiles.includes(p));
    const config = has(/^(?:infra\/(?!test\/.*\.test\.)|vercel\.json$|\.dockerignore$)/);
    const context = paths?.some((p) => !test.test(p) && included(p));
    const affected = consumers([
      ...changed,
      // Files loaded at runtime cannot be discovered from imports alone.
      ...(proofs ? ["circuits/release/manifest.json", "packages/prover/src/index.ts"] : []),
      ...(samples ? ["apps/web/lib/samples.ts"] : []),
      ...(has(/^packages\/bay-scene\/assets\//) ? ["packages/bay-scene/src/index.ts"] : []),
    ]);
    const uses = (...entries: string[]) => bun || entries.some((p) => affected.has(p));
    const source = [...affected].filter((p) => !test.test(p) && !/\/(?:tests?|fixtures)\//.test(p));
    const app = (dir: string) => source.some((p) => p.startsWith(`${dir}/`));
    // Build only packets whose allowlisted inputs or smoke tests changed.
    // The smoke tests are separate programs launched by the packaging scripts.
    const common = has(/^infra\/(?:test\/(?:runtime|web)-smoke|runtime|sample-files)\.ts$/);
    const packets = [];
    if (common || context || has(/^(?:vercel\.json|\.dockerignore)$/) || uses("infra/test/preflight.ts"))
      packets.push({ name: "Live services", script: "infra/test/preflight.ts" });
    if (common || archive || uses("infra/archive-preview.ts", "infra/test/archive-smoke.ts"))
      packets.push({ name: "Read-only examples", script: "infra/archive-preview.ts" });

    const web = bun || app("apps/web") || app("packages/bay-scene") || app("packages/prover-worker");
    const browser =
      web || has(/^scripts\/quality\/browser\//) || uses("scripts/quality/browser/check.ts");
    const ship =
      web ||
      proofs ||
      uses("scripts/quality/ship/index.ts", "scripts/local.ts", "scripts/stage.ts") ||
      has(/^apps\/web\/public\/ship\//);
    const demo =
      core ||
      web ||
      proofs ||
      notices ||
      uses(
        "scripts/quality/demo.ts",
        "scripts/local.ts",
        "scripts/stage.ts",
        "apps/runtime/src/start.ts",
        "packages/prover/scripts/artifacts.ts",
      );
    const journeys = core || proofs || uses("scripts/quality/journeys.ts");
    const host = core || proofs || uses("scripts/rehearse.ts");
    const abi = native.abi || uses("scripts/bindings.ts", "packages/chain/src/spec.generated.ts");
    const gateway = native.gateway || uses("packages/provision/src/gateway-cli.ts");

    // A source edit also exercises its whole owning component. A single test
    // edit selects just that file. A deletion exercises the remaining suite.
    const direct = new Set(changed.filter((p) => !tests.has(p)).map(root));
    const suites = new Map<string, string[]>();
    for (const file of tests) {
      const needed =
        bun ||
        affected.has(file) ||
        direct.has(root(file)) ||
        (proofs &&
          /^(packages\/(prover|prover-worker|sdk)\/|examples\/|scripts\/quality\/)/.test(file)) ||
        (file === "scripts/quality/judge/readme.test.ts" &&
          (samples ||
            paths?.includes("EARLIER-DEMOS.md") ||
            has(/^examples\/dispatch-budget\/report\.json$/))) ||
        (file.startsWith("art/") && has(/^apps\/web\/public\/exhibits\//)) ||
        (file === "infra/test/config.test.ts" && (config || context || notices || proofs)) ||
        (file === "infra/test/archive.test.ts" && (config || archive || notices || samples || proofs)) ||
        (file === "scripts/quality/trace.test.ts" && uses("scripts/quality/trace.ts"));
      if (!needed) continue;
      if (/[\r\n]/.test(file)) throw Error("Test file paths cannot contain newlines");
      const name = group(file);
      if (!suites.has(name)) suites.set(name, []);
      suites.get(name)!.push(`./${file}`);
    }
    const matrix = Array.from(suites, ([name, files]) => ({ name, files }));
    const postgres =
      bun ||
      has(/^infrastructure\/services\//) ||
      [...affected].some((p) => postgresSuite.some((path) => p === path || p.startsWith(`${path}/`)));
    // Prose is excluded from executable dependencies, but Biome formats it.
    const lint =
      bun || (paths ?? []).some((p) => /\.(?:[cm]?[jt]sx?|css|jsonc?|md|svg|ya?ml)$/i.test(p));
    const types =
      bun ||
      has(/^(?:tsconfig\.json|(?:apps|packages)\/[^/]+\/(?:tsconfig|package)\.json)$/) ||
      changed.some((p) => !p.startsWith("infra/") && code.test(p)) ||
      samples ||
      proofs;
    const infra = bun || config || app("infra") || has(/^infra\/test\/.*\.ts$/);
    const judge = samples || proofs || uses("scripts/quality/judge/index.ts");
    const apple = has(
      /^(?:tools\/apple-planner\/|scripts\/build-apple-planner\.ts$|apps\/runtime\/src\/apple\.ts$)/,
    );
    const bundle = host || journeys || demo;
    return {
      matrix,
      packets,
      lint,
      types,
      infra,
      browser,
      judge,
      postgres,
      ship,
      apple,
      rust: native.rust,
      cargoArgs: native.cargoArgs,
      abi,
      gateway,
      host,
      journeys,
      demo,
      bundle,
      quality: lint || types || infra || browser || judge,
      build: native.rust || abi || gateway || bundle,
    };
  };
}

if (import.meta.main) {
  const files = git("ls-files", "-z").split("\0").filter(Boolean);
  const event = process.env.GITHUB_EVENT_NAME;
  const eventPath = process.env.GITHUB_EVENT_PATH;
  const paths =
    event && eventPath
      ? changes(event, await Bun.file(eventPath).json())
      : Bun.argv.length > 2
        ? Bun.argv.slice(2)
        : null;
  const plan = router(files)(paths);
  const { matrix, packets, cargoArgs, ...tasks } = plan;
  console.log(paths === null ? "Full verification" : `${paths.length} changed paths`);
  console.table(matrix.map((job) => ({ component: job.name, files: job.files.length })));
  if (cargoArgs) console.log("Cargo", cargoArgs);
  for (const packet of packets) console.log("Build", packet.name);
  console.log(
    Object.entries(tasks)
      .filter(([, on]) => on)
      .map(([task]) => task)
      .join(", ") || "No additional checks",
  );
  if (process.env.GITHUB_OUTPUT)
    appendFileSync(process.env.GITHUB_OUTPUT, `plan=${JSON.stringify(plan)}\n`);
}
