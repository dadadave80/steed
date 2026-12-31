// SPDX-License-Identifier: GPL-3.0-only

// Include consumers of compiled Wasm as well as Cargo dependencies. In
// particular, settlement and gateway load each other's releases in tests.
const consumers: Record<string, string[]> = {
  admission: ["gateway", "settlement"],
  "admission-v2": ["gateway", "settlement"],
  gateway: ["settlement"],
  verifier: ["dispatch", "gateway", "settlement", "waybill"],
  settlement: ["dispatch", "gateway"],
  dispatch: [],
  waybill: [],
  host: [],
};

export function rustChecks(changed: string[], workspace: boolean) {
  const packages = new Set<string>();
  const sources = new Set<string>();
  for (const file of changed) {
    const match = /^(?:contracts\/([^/]+)|tools\/(host))\/(.+)$/.exec(file);
    if (!match) continue;
    const name = match[1] ?? match[2]!;
    if (!Object.hasOwn(consumers, name) || match[3] === "Cargo.toml") {
      workspace = true;
      break;
    }
    packages.add(name);
    // A test or vector edit cannot change the Wasm another crate consumes.
    if (/^(?:fixtures\/|src\/test(?:\.rs$|\/))/.test(match[3]!)) continue;
    sources.add(name);
    for (const consumer of consumers[name]!) packages.add(consumer);
  }
  return {
    rust: workspace || packages.size > 0,
    // Emit only allowlisted names, never a path from the diff.
    cargoArgs: workspace
      ? "--workspace"
      : [...packages]
          .sort()
          .map((name) => `--package=steed-${name}`)
          .join(" "),
    abi: workspace || sources.has("settlement") || sources.has("verifier"),
    gateway: workspace || ["admission", "admission-v2", "gateway"].some((name) => sources.has(name)),
    host: workspace || sources.has("host"),
  };
}
