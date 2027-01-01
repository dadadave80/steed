// SPDX-License-Identifier: GPL-3.0-only
import { expect, test } from "bun:test";
import { router } from "./affected";
import { changes, git } from "./changes";

const tracked = git("ls-files", "-z").split("\0").filter(Boolean);
const plan = router(tracked);
const files = (paths: string[] | null) => plan(paths).matrix.flatMap((suite) => suite.files);
const before = "a".repeat(40);

test("full runs partition the entire Bun suite without overlap", () => {
  const tests = files(null);
  expect(new Set(tests).size).toBe(tests.length);
  expect(tests.sort()).toEqual(
    tracked
      .filter((p) => /[._](test|spec)\.[cm]?[jt]sx?$/.test(p))
      .map((p) => `./${p}`)
      .sort(),
  );
  expect(plan(null)).toMatchObject({
    rust: true,
    host: true,
    journeys: true,
    demo: true,
    judge: true,
    apple: true,
    postgres: true,
    ship: true,
  });
  for (const path of [".github/workflows/checks.yml", "scripts/ci/changes.ts", "new-tool.config"]) {
    expect(plan([path])).toEqual(plan(null));
  }
  expect(plan([])).toMatchObject({
    matrix: [],
    quality: false,
    postgres: false,
    apple: false,
    build: false,
  });
});

test("receipt documentation and individual test edits stay isolated", () => {
  expect(files(["EARLIER-DEMOS.md"])).toEqual(["./scripts/quality/judge/readme.test.ts"]);
  expect(plan(["EARLIER-DEMOS.md"])).toMatchObject({
    build: false,
    postgres: false,
    quality: true,
    lint: true,
    types: false,
  });
  const path = "apps/web/components/mission.test.ts";
  expect(files([path])).toEqual([`./${path}`]);
  expect(plan([path])).toMatchObject({
    lint: true,
    types: true,
    demo: false,
    browser: false,
    build: false,
  });
});

test("standalone Markdown changes still run Biome without exercising their owners", () => {
  for (const file of [
    "README.md",
    "scripts/quality/browser/README.md",
    "packages/db/README.md",
    "infra/README.md",
  ]) {
    expect(plan([file])).toEqual({ ...plan([]), lint: true, quality: true });
  }
  expect(plan([".gitignore"])).toEqual(plan([]));
  for (const file of [".github/workflows/soroban.yml", "apps/web/app/icon.svg"])
    expect(plan([file]).lint).toBe(true);
});

test("deletions, documentation and shared actions use the right owners", () => {
  const removed = "apps/web/components/deleted.test.ts";
  expect(files([removed])).toContain("./apps/web/components/mission.test.ts");
  expect(files([removed])).not.toContain(`./${removed}`);
  expect(files(["scripts/ci/affected.test.ts"])).toEqual(["./scripts/ci/affected.test.ts"]);
  expect(files(["infra/archive/README.md"])).toEqual(["./infra/test/archive.test.ts"]);
  expect(plan([".github/workflows/soroban.yml"])).toMatchObject({
    rust: true,
    cargoArgs: "--workspace",
    bundle: true,
    postgres: false,
    matrix: [],
    apple: false,
  });
  expect(plan([".github/actions/rehearsal/action.yml"])).toMatchObject({
    rust: false,
    bundle: true,
    demo: true,
    journeys: true,
    lint: true,
    types: false,
    matrix: [],
  });
});

test("web art, styles, samples and archives include their non-imported readers", () => {
  expect(plan(["apps/web/app/styles.css"])).toMatchObject({
    lint: true,
    browser: true,
    demo: true,
    host: false,
    journeys: false,
    rust: false,
    postgres: false,
    judge: false,
  });
  expect(files(["apps/web/public/exhibits/dispatch.webp"])).toContain("./art/exhibits/exhibits.test.ts");
  expect(files(["apps/web/app/styles.css"])).toContain("./infra/test/archive.test.ts");
  expect(plan(["apps/web/lib/samples/delivery.json"])).toMatchObject({
    judge: true,
    demo: true,
    rust: false,
  });
  expect(files(["examples/dispatch-budget/report.json"])).toContain(
    "./scripts/quality/judge/readme.test.ts",
  );
  expect(plan(["examples/dispatch-budget/report.json"]).demo).toBe(true);
  expect(plan(["infra/Dockerfile"])).toMatchObject({
    infra: true,
    rust: false,
    postgres: false,
    demo: false,
  });
});

test("the shipments' pages are played in a browser when they or their runner change", () => {
  for (const path of [
    "apps/web/components/ship/foot.tsx",
    "apps/web/components/ship/foot.css",
    "apps/web/public/ship/box.webp",
    "packages/sdk/src/shipment.ts",
    "scripts/quality/ship/index.ts",
    "scripts/quality/ship/says.ts",
  ])
    expect(plan([path]).ship, path).toBe(true);
  for (const path of [
    "README.md",
    "apps/web/components/ship/seat.test.ts",
    "contracts/waybill/src/lib.rs",
  ])
    expect(plan([path]).ship, path).toBe(false);
});

test("release checks follow each package's own build inputs", () => {
  const builds = (paths: string[] | null) => plan(paths).packets.map((entry) => entry.script);
  const live = "infra/test/preflight.ts";
  const archive = "infra/archive-preview.ts";
  expect(builds(null)).toEqual([live, archive]);
  for (const path of ["infra/Dockerfile", ".dockerignore", "apps/worker/src/index.ts", live])
    expect(builds([path])).toEqual([live]);
  for (const path of ["infra/archive/README.md", "infra/test/archive-smoke.ts", archive])
    expect(builds([path])).toEqual([archive]);
  for (const path of ["infra/test/web-smoke.ts", "apps/web/app/styles.css", "bun.lock"])
    expect(builds([path])).toEqual([live, archive]);
  expect(
    builds(["README.md", "apps/api/test/api.test.ts", "apps/web/components/mission.test.ts"]),
  ).toEqual([]);
  expect(builds(["contracts/settlement/src/lib.rs", "tools/apple-planner/Planner.swift"])).toEqual([]);
});

test("shared logic follows workspace exports, relative imports and executable entry points", () => {
  const shared = ["packages/schema/src/index.ts"];
  const set = files(shared);
  for (const path of [
    "apps/runtime/test/runtime.test.ts",
    "packages/sdk/test/archive.test.ts",
    "packages/testnet/test/ledger.test.ts",
  ]) {
    expect(set).toContain(`./${path}`);
  }
  expect(plan(shared)).toMatchObject({
    demo: true,
    host: true,
    journeys: true,
    judge: true,
    postgres: true,
    rust: false,
  });
  expect(plan(["packages/observer/src/index.ts"])).toMatchObject({
    browser: false,
    demo: false,
    rust: false,
    postgres: false,
  });
  expect(files(["packages/observer/src/index.ts"])).toContain("./examples/observer-run/index.test.ts");
  expect(plan(["apps/api/src/index.ts"])).toMatchObject({
    postgres: true,
    demo: true,
    journeys: true,
    rust: false,
  });
  expect(plan(["packages/db/src/index.ts"]).postgres).toBe(true);
  expect(plan(["infra/postgres/run.ts"])).toMatchObject({ postgres: true, infra: true, packets: [] });
  expect(plan(["packages/auth-service/test/startup.test.ts"])).toMatchObject({
    postgres: true,
    demo: false,
  });
  expect(plan(["circuits/release/payments.zkey"])).toMatchObject({
    judge: true,
    demo: true,
    journeys: true,
    rust: false,
  });
});

test("contract and native changes select the relevant native checks", () => {
  expect(plan(["contracts/dispatch/src/lib.rs"])).toMatchObject({
    rust: true,
    abi: false,
    gateway: false,
    build: true,
    bundle: false,
  });
  expect(plan(["contracts/admission-v2/src/lib.rs"])).toMatchObject({
    rust: true,
    gateway: true,
    demo: false,
  });
  expect(plan(["contracts/settlement/src/lib.rs"])).toMatchObject({
    rust: true,
    abi: true,
    demo: true,
    journeys: true,
  });
  expect(plan(["tools/host/src/main.rs"])).toMatchObject({ rust: true, journeys: true, demo: true });
  expect(plan(["tools/apple-planner/Planner.swift"])).toMatchObject({
    apple: true,
    quality: false,
    build: false,
    matrix: [],
  });
  expect(plan(["Cargo.lock"])).toMatchObject({
    rust: true,
    abi: true,
    gateway: true,
    bundle: true,
    postgres: false,
  });
  expect(plan(["bun.lock"])).toMatchObject({
    rust: false,
    apple: false,
    postgres: true,
    judge: true,
    quality: true,
  });
});

test("native checks include every Wasm reader and keep test vectors local to their crate", () => {
  const targets = (...paths: string[]) =>
    plan(paths)
      .cargoArgs.split(" ")
      .map((arg) => arg.replace("--package=steed-", ""));
  expect(targets("contracts/dispatch/src/lib.rs")).toEqual(["dispatch"]);
  expect(targets("contracts/gateway/src/lib.rs")).toEqual(["gateway", "settlement"]);
  expect(targets("contracts/admission/src/lib.rs")).toEqual(["admission", "gateway", "settlement"]);
  expect(targets("contracts/verifier/src/lib.rs")).toEqual([
    "dispatch",
    "gateway",
    "settlement",
    "verifier",
    "waybill",
  ]);
  expect(targets("contracts/waybill/src/lib.rs")).toEqual(["waybill"]);
  expect(targets("contracts/settlement/src/lib.rs", "tools/host/src/main.rs")).toEqual([
    "dispatch",
    "gateway",
    "host",
    "settlement",
  ]);
  for (const path of ["fixtures/cases.json", "src/test.rs", "src/test/release.rs"]) {
    expect(plan([`contracts/settlement/${path}`])).toMatchObject({
      rust: true,
      cargoArgs: "--package=steed-settlement",
      abi: false,
      bundle: false,
    });
  }
  expect(targets("contracts/new/src/lib.rs")).toEqual(["--workspace"]);
  expect(targets("contracts/admission/Cargo.toml")).toEqual(["--workspace"]);
});

test("push, PR merge and merge queue compare the correct trees without a file list limit", () => {
  const paths = [
    ...Array.from({ length: 330 }, (_, i) => `docs/${i}.md`),
    "old name\nwith newline.md",
    "apps/web/app/styles.css",
    "contracts/gateway/src/lib.rs",
  ];
  const diff = (...args: string[]) => {
    expect(args).toEqual(["diff", "--name-only", "--no-renames", "-z", before, "HEAD", "--"]);
    return `${paths.join("\0")}\0`;
  };
  expect(changes("push", { before }, diff)).toEqual(paths);
  expect(changes("pull_request", { pull_request: { base: { sha: before } } }, diff)).toEqual(paths);
  expect(changes("merge_group", { merge_group: { base_sha: before } }, diff)).toEqual(paths);
  expect(plan(paths)).toMatchObject({ demo: true, gateway: true, apple: false });
});

test("initial branch pushes compare every commit since the fork and lost bases select all checks", () => {
  const created = { before: "0".repeat(40), repository: { default_branch: "main" } };
  const view = changes("push", created, (...args) => {
    if (args[0] === "merge-base") {
      expect(args.at(-1)).toBe("refs/remotes/origin/main");
      return `${before}\n`;
    }
    if (args[0] === "rev-parse") return "e".repeat(40);
    expect(args).toContain(before);
    return "packages/db/src/index.ts\0apps/api/src/index.ts\0";
  });
  expect(view).toEqual(["packages/db/src/index.ts", "apps/api/src/index.ts"]);
  expect(changes("push", created, () => before)).toBeNull();
  expect(
    changes("push", { before }, () => {
      throw Error("missing base");
    }),
  ).toBeNull();
  expect(changes("workflow_dispatch", {})).toBeNull();
  expect(changes("push", { deleted: true, before })).toEqual([]);
});
