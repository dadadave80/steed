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
  expect(files(["README.md"])).toEqual(["./scripts/quality/judge/readme.test.ts"]);
  expect(plan(["README.md"])).toMatchObject({ build: false, postgres: false, quality: false });
  const path = "apps/web/components/mission.test.ts";
  expect(files([path])).toEqual([`./${path}`]);
  expect(plan([path])).toMatchObject({
    lint: true,
    types: true,
    demo: false,
    browser: false,
    build: false,
  });
  expect(plan(["scripts/quality/browser/README.md"])).toEqual(plan([]));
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
  expect(plan(["infrastructure/services/test-postgres.ts"]).postgres).toBe(true);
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
