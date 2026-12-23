// Regenerate the portable dependency notices from the frozen, isolated Bun install
// and Cargo's offline Wasm graph. Review and commit the result before staging.
import assert from "node:assert/strict";
import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, relative } from "node:path";

const root = realpathSync(".");
const read = (path: string) => readFileSync(path, "utf8");
const files = /^(?:licen[cs]e|notice|unlicense|copying|copyright|third[-_ ]?party)/i;
const notices = new Map<string, Set<string>>();
const packages = new Set<string>();
const visited = new Set<string>();
const withoutText = new Set<string>();

function add(label: string, content: string) {
  const text = content
    .replaceAll("\r\n", "\n")
    .replace(/[ \t]+$/gm, "")
    .trimEnd();
  assert(text && !text.includes("\0"), `Invalid license text for ${label}`);
  const labels = notices.get(text) ?? new Set<string>();
  labels.add(label);
  notices.set(text, labels);
}

function collect(dir: string, id: string, license: string) {
  packages.add(`${id}  [${license}]`);
  const included = readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && files.test(entry.name))
    .map((entry) => entry.name)
    .sort();
  for (const file of included) add(`${id}  ${file}`, read(join(dir, file)));
  if (included.length) return;
  if (/^(agent-base|https-proxy-agent)@/.test(id)) {
    const source = read(join(dir, "README.md"));
    const terms = source.match(/\(The MIT License\)[\s\S]+?SOFTWARE\./)?.[0];
    assert(terms);
    add(`${id}  README.md`, terms);
    return;
  }
  // A declaration is not evidence of a particular copyright holder or year.
  withoutText.add(`${id}  [${license}]`);
  if (license === "MIT") {
    const terms = read("apps/web/node_modules/react/LICENSE").split("Permission is hereby granted,")[1];
    assert(terms);
    add(`${id}  MIT terms (declared in package.json)`, `Permission is hereby granted,${terms}`);
  } else {
    assert(["GPL-3.0", "Apache-2.0"].includes(license), `Review missing terms for ${id}`);
  }
}

function visit(location: string) {
  const dir = relative(root, realpathSync(location));
  if (visited.has(dir)) return;
  visited.add(dir);
  assert(/^(?:apps|packages|node_modules\/\.bun)\//.test(dir));
  const meta = JSON.parse(read(join(dir, "package.json")));
  if (!dir.startsWith("node_modules/")) {
    for (const dep of Object.keys(meta.dependencies ?? {}).sort()) {
      // The renderer uses Three.js. The PostCSS plugin is build tooling.
      if (dep !== "maplibre-gl" && dep !== "@tailwindcss/postcss") visit(join(dir, "node_modules", dep));
    }
    return;
  }
  // Native optional packages have separate notices specific to the target image.
  if (meta.os || meta.cpu) return;
  const id = `${meta.name}@${meta.version}`;
  collect(dir, id, meta.license);
  if (meta.name === "next") {
    const bundled = join(dir, "dist/compiled");
    for (const path of readdirSync(bundled, { recursive: true, encoding: "utf8" }).sort()) {
      if (/\/(?:license|notice|copying|third[-_ ]?party)(?:\.|$)/i.test(path)) {
        add(`${id}  dist/compiled/${path}`, read(join(bundled, path)));
      }
    }
  }
  const isolated = dir.split("/").slice(0, 4).join("/");
  function dependencies(path: string, scope = "") {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const name = scope + entry.name;
      if (
        ["@playwright/test", "next", "typescript"].includes(name) &&
        meta.peerDependenciesMeta?.[name]?.optional
      )
        continue;
      const target = join(path, entry.name);
      if (entry.isSymbolicLink()) visit(target);
      else if (entry.name.startsWith("@") && entry.isDirectory()) dependencies(target, `${name}/`);
    }
  }
  dependencies(isolated);
}

function cargo(...args: string[]) {
  const result = Bun.spawnSync(["cargo", ...args, "--frozen", "--target", "wasm32v1-none"]);
  assert.equal(result.exitCode, 0, result.stderr.toString());
  return result.stdout.toString();
}

visit("apps/runtime");
visit("apps/web");
visit("packages/prover/node_modules/circomlib");
const crates = new Set(
  cargo(
    "tree",
    "-e",
    "normal,no-proc-macro",
    "--prefix",
    "none",
    "--no-dedupe",
    "-p",
    "steed-settlement",
    "-p",
    "steed-verifier",
    "-p",
    "steed-gateway",
    "-p",
    "steed-admission",
    "-p",
    "steed-admission-v2",
    "-f",
    "{p}",
  ).split("\n"),
);
const metadata = Bun.spawnSync([
  "cargo",
  "metadata",
  "--frozen",
  "--format-version",
  "1",
  "--filter-platform",
  "wasm32v1-none",
]);
assert.equal(metadata.exitCode, 0, metadata.stderr.toString());
for (const crate of JSON.parse(metadata.stdout.toString()).packages) {
  if (crates.has(`${crate.name} v${crate.version}`)) {
    collect(dirname(crate.manifest_path), `crate ${crate.name}@${crate.version}`, crate.license);
  }
}
assert(packages.has("crate soroban-sdk@30.0.0  [Apache-2.0]"));

const output = [
  "Steed dependency notices",
  "Generated by bun scripts/notices.ts from installed package sources.",
  "This conservative inventory includes transitive packages and Next.js bundled components.",
  "Not all listed modules reach a browser. Native platform libraries are treated separately.",
  "License identifiers are upstream declarations. Shared texts are printed once.",
  "See THIRD_PARTY_NOTICES.md for scope, attribution and exceptions.",
  "",
  "Package inventory",
  "=================",
  ...[...packages].sort(),
  "",
  "Declarations without a standalone text",
  "======================================",
  "See Apache-2.0.txt and GPL-3.0-only.txt alongside this file for the respective versioned terms.",
  "MIT permission terms follow below. No additional copyright claims have been inferred.",
  ...[...withoutText].sort(),
  "",
  "Upstream texts",
  "==============",
];
const sections = [...notices].map(([text, labels]) => [[...labels].sort().join("\n"), text] as const);
for (const [name, text] of sections.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
  output.push("", "-".repeat(76), name, "", text);
}
const body = `${output.join("\n")}\n`;
const file = "LICENSES/Dependencies.txt";
if (Bun.argv.includes("--check")) assert(read(file) === body, "Refresh the dependency notices");
else await Bun.write(file, body);
console.info(packages.size, "package declarations and", sections.length, "distinct notice texts");
