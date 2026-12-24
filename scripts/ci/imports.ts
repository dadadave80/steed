// SPDX-License-Identifier: GPL-3.0-only
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";

// Read the checked-in workspace exports. No install, bundling, or execution
// of an application entry point is needed in the routing job.
export function imports(tracked: string[]) {
  const files = new Set(tracked);
  const exports = new Map<string, string>();
  const readers = new Map<string, Set<string>>();
  const ts = new Bun.Transpiler({ loader: "ts" });
  const tsx = new Bun.Transpiler({ loader: "tsx" });

  function link(input: string, reader: string) {
    if (!readers.has(input)) readers.set(input, new Set());
    readers.get(input)!.add(reader);
  }

  for (const file of files) {
    if (!/^(apps|packages)\/[^/]+\/package\.json$/.test(file)) continue;
    const pkg = JSON.parse(readFileSync(file, "utf8"));
    const entries = typeof pkg.exports === "string" ? { ".": pkg.exports } : (pkg.exports ?? {});
    for (const [key, target] of Object.entries(entries)) {
      if (typeof target !== "string") throw Error(`Unsupported workspace export in ${file}`);
      const path = join(dirname(file), target);
      exports.set(join(pkg.name, key), path);
      link(file, path);
    }
  }

  for (const file of files) {
    if (!/\.[cm]?[jt]sx?$/.test(file)) continue;
    const parser = file.endsWith("x") ? tsx : ts;
    for (const { path } of parser.scanImports(readFileSync(file))) {
      if (!path.startsWith(".") && !path.startsWith("@steed/")) continue;
      const ref = path.startsWith(".") ? join(dirname(file), path) : exports.get(path);
      const source =
        ref &&
        [ref, `${ref}.ts`, `${ref}.tsx`, `${ref}/index.ts`, `${ref}/index.tsx`].find((p) =>
          files.has(p),
        );
      if (!source) throw Error(`Cannot resolve ${path} imported by ${file}`);
      link(source, file);
    }
  }

  // Set iteration visits newly added entries and handles dependency cycles.
  return (inputs: string[]) => {
    const affected = new Set(inputs);
    for (const file of affected) {
      for (const reader of readers.get(file) ?? []) affected.add(reader);
    }
    return affected;
  };
}
