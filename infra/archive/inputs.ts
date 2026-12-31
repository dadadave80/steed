import assert from "node:assert/strict";
import { mkdirSync, readFileSync, renameSync, rmdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { noticeFiles } from "../runtime";
import { sampleHashes, verifySampleFiles } from "../sample-files";
import { writeSourceIndex } from "./source";

// Explicit reviewed inputs. An extra TS module, sample or image is not a preview input
// until reviewed. Only the public network sample is trusted here.
const names = (prefix: string, files: string) =>
  files
    .trim()
    .split(/\s+/)
    .map((name) => prefix + name);
const workspaces = [
  "apps/web",
  "apps/api",
  ...names(
    "packages/",
    "accounts bay-scene chain db engine mission prover prover-worker schema sdk telemetry",
  ),
];
const relocate = new Map<string, string>([
  ["apps/web/archive/home.tsx", "apps/web/app/page.tsx"],
  ["apps/web/archive/not-found.tsx", "apps/web/app/not-found.tsx"],
  ["infra/archive/source-route.ts", "apps/web/app/licenses/steed-source.tar.gz/route.ts"],
  ...["Dockerfile", "vercel.json", "web.sh", "README.md"].map(
    (name) => [`infra/archive/${name}`, name] as const,
  ),
  ...noticeFiles.map((name) => [name, `apps/web/public/licenses/${name}`] as const),
  ...["ortho.jpg", "relief.png"].map(
    (name) => [`packages/bay-scene/assets/${name}`, `apps/web/public/bay/${name}`] as const,
  ),
]);

export const previewFiles = [
  ".bun-version",
  "bun.lock",
  "bunfig.toml",
  "package.json",
  "tsconfig.base.json",
  "infra/archive/stage.ts",
  "infra/archive/assemble.ts",
  "infra/archive/source.ts",
  ...relocate.keys(),
  ...workspaces.map((dir) => `${dir}/package.json`),
  ...names("apps/web/", "tsconfig.json next.config.ts postcss.config.mjs"),
  ...names("apps/web/app/", "icon.svg layout.tsx styles.css docs/guide.css"),
  ...names(
    "apps/web/app/",
    "app budgets docs examples examples/[name] lab missions missions/[id] payments payments/[id] r/[id] recover receipts receipts/compare verify",
  ).map((page) => `${page}/page.tsx`),
  ...names(
    "apps/web/components/",
    "cases diagnostics dispatch-timeline exhibit-viewer exhibits fee-example flight-replay fresh-import funding-notice guide-tools proof-lab ledger-evidence mission navigation pair-picker parts payment-graph payments receipt-checks receipt-index receipt recovery settlement-story shell start-recovery verify wallet-review workspace",
  ).map((name) => `${name}.tsx`),
  ...names(
    "apps/web/components/",
    "budgets direct-wallet exhibit-viewer exhibits fee-example fresh-import proof-lab ledger-evidence mission paper payment-graph payments receipt-index settlement-story start-recovery",
  ).map((name) => `${name}.css`),
  ...names(
    "apps/web/lib/",
    "access.ts budget-story.ts copied-fee.ts diagnostics.ts fresh-import.ts funding.ts mode.ts private-orders.ts progress.ts proof-lab.ts receipts.ts release.ts sample-transfers.ts samples.ts settlement-story.ts ship-paths.ts start-recovery.ts wallet-review.ts",
  ),
  ...Object.keys(sampleHashes).map((name) => `apps/web/lib/samples/${name}.json`),
  ...names("apps/web/public/exhibits/", "dispatch.glb dispatch.webp disbursement.glb disbursement.webp"),
  // The web project imports a browser transport, its wire types and read-only desk types.
  "apps/api/src/client.ts",
  "packages/db/src/types.ts",
  "packages/engine/src/desk.ts",
  ...names(
    "packages/accounts/src/",
    "controller.ts http.ts index.ts owner.ts passkey.ts protocol.ts wallet.ts wire.ts",
  ),
  ...names(
    "packages/bay-scene/src/",
    "BayScene.tsx SourcePanel.tsx bay.steed.css context.ts index.ts projection.ts render.ts sites.ts steed-css.d.ts terrain.ts vehicle.ts",
  ),
  ...names("packages/chain/src/", "abi.ts index.ts spec.generated.ts wire.ts"),
  "packages/mission/src/index.ts",
  "examples/dispatch-budget/report.json",
  "packages/telemetry/src/index.ts",
  ...names("packages/prover-worker/src/", "index.ts parts.ts protocol.ts worker.ts"),
  ...names("packages/prover/src/", "artifacts.ts engine.ts index.ts inputs.ts signals.ts"),
  "packages/prover/scripts/paths.ts",
  ...names("packages/schema/src/", "context.ts index.ts"),
  ...names(
    "packages/sdk/src/",
    "actions.ts check.ts dispatch.ts dispatch-wallet.ts dispatch-read.ts dispatch-spec.ts direct-close.ts effects.ts pins.ts rpc.ts storage.ts",
  ),
  ...names("circuits/", "mission.circom payments.circom lib/context.circom"),
  ...names(
    "circuits/release/",
    "manifest.json mission.vk.json payments.vk.json mission.wasm mission.zkey payments.wasm payments.zkey",
  ),
];

export function preparePacket(root: string) {
  verifySampleFiles(root);
  for (const [src, dst] of relocate) {
    mkdirSync(dirname(join(root, dst)), { recursive: true });
    renameSync(join(root, src), join(root, dst));
  }
  rmdirSync(join(root, "LICENSES"));
  rmdirSync(join(root, "packages/bay-scene/assets"));
  for (const dir of ["", ...workspaces]) {
    const path = join(root, dir, "package.json");
    const pkg = JSON.parse(readFileSync(path, "utf8"));
    delete pkg.scripts;
    // React declarations are shared with the Bay rendering workspace.
    if (!dir) pkg.devDependencies = { "@types/react": pkg.devDependencies["@types/react"] };
    if (dir === "apps/web")
      pkg.scripts = {
        build: "bun --bun next build && bun --no-install ../../infra/archive/assemble.ts",
      };
    if (dir === "apps/api") {
      pkg.exports = { "./client": "./src/client.ts" };
      pkg.dependencies = { "@steed/db": "workspace:*" };
    }
    if (dir === "packages/db") {
      pkg.exports = { ".": "./src/types.ts" };
      delete pkg.dependencies;
    }
    if (dir === "packages/engine") {
      pkg.exports = { "./desk": "./src/desk.ts" };
      pkg.dependencies = {
        "@steed/schema": "workspace:*",
        "@steed/prover": "workspace:*",
        "@steed/db": "workspace:*",
      };
    }
    if (dir === "packages/prover") {
      delete pkg.devDependencies.circomlib;
      delete pkg.exports["./fixtures"];
    }
    if (dir === "packages/sdk") {
      for (const name of ["waybill", "waybill-types", "shipment", "shipment-wire", "shipment-check"])
        delete pkg.exports[`./${name}`];
      delete pkg.exports["."];
      delete pkg.exports["./dispatch-work"];
    }
    if (dir === "packages/mission") delete pkg.exports["./waybill"];
    writeFileSync(path, `${JSON.stringify(pkg, null, 2)}\n`);
  }
  // The packet is freshly produced. A later Docker build still gets an explicit context.
  const entries = previewFiles.map((path) => relocate.get(path) ?? path).sort();
  writeFileSync(
    join(root, ".dockerignore"),
    dockerContext([...entries, "infra/archive/source-index.json"]),
  );
  writeFileSync(
    join(root, ".vercelignore"),
    [
      ".git",
      ".vercel",
      "**/node_modules",
      "**/.next",
      "**/.env*",
      "**/*.sqlite*",
      "**/*.pem",
      "**/*.key",
      "**/*.secret",
      "",
    ].join("\n"),
  );
  return writeSourceIndex(root, [...entries, ".dockerignore", ".vercelignore"]);
}

// Traverse each parent explicitly so Docker can walk literal Next.js [name]
// directories even when a broad exclusion appears first. Then deny all children
// until their reviewed file or directory rule applies.
export function dockerContext(entries: string[]) {
  const patterns = new Set(["**"]);
  for (const file of entries) {
    if (file === "vercel.json") continue;
    // The builder reads these as a pattern too: "(ship)" would be a group and match "ship".
    const parts = file.replace(/[[()]/g, "[$&]").split("/");
    for (let n = 1; n < parts.length; n++) {
      const folder = parts.slice(0, n).join("/");
      patterns.add(`!${folder}`);
      patterns.add(`${folder}/*`);
    }
    patterns.add(`!${parts.join("/")}`);
  }
  return [...patterns, ""].join("\n");
}

// Bun can promote a nested version to the root when pruning workspaces.
// Compare the full resolution and integrity record independently of that path.
export function verifyLock(original: string, projected: string) {
  const lock = (text: string) =>
    Bun.JSONC.parse(text) as {
      packages: Record<string, unknown[]>;
      workspaces: Record<string, unknown>;
    };
  const approved = new Set(Object.values(lock(original).packages).map((v) => JSON.stringify(v)));
  const preview = lock(projected);
  assert.deepEqual(Object.keys(preview.workspaces).sort(), ["", ...workspaces].sort());
  for (const [name, entry] of Object.entries(preview.packages)) {
    assert(approved.has(JSON.stringify(entry)), `Unpinned package: ${name}`);
    assert(name.startsWith("@steed/") || String(entry.at(-1)).startsWith("sha512-"), name);
  }
  for (const name of [
    "@next/swc-linux-x64-gnu",
    "@tailwindcss/oxide-linux-x64-gnu",
    "lightningcss-linux-x64-gnu",
  ])
    assert(preview.packages[name], `Missing Linux build dependency: ${name}`);
  for (const name of [
    "drizzle-orm",
    "hono",
    "@stellar/mpp",
    "@playwright/test",
    "@steed/worker",
    "@steed/runtime",
    "@steed/provision",
  ])
    assert(!preview.packages[name], name);
}
