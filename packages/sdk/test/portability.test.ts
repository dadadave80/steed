import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

async function browserBuild(exports: string[]) {
  const result = await Bun.build({
    entrypoints: exports.map((entry) => fileURLToPath(import.meta.resolve(entry))),
    target: "browser",
    format: "esm",
    minify: true,
    splitting: true,
    metafile: true,
  });
  expect(result.success).toBe(true);
  expect(result.outputs.length).toBeGreaterThanOrEqual(exports.length);
  return Object.keys(result.metafile!.inputs);
}

test("the small receipt parser builds without the Stellar SDK, web app or prover", async () => {
  const files = await browserBuild(["@steed/sdk/check"]);
  expect(files.join("\n")).not.toMatch(/stellar-sdk|snarkjs|prover|apps\/web/);
});

test("public SDK ESM exports build for browsers using one Stellar SDK and no GPL prover tree", async () => {
  const files = await browserBuild([
    "@steed/sdk",
    "@steed/sdk/check",
    "@steed/sdk/rpc",
    "@steed/sdk/direct-close",
    "@steed/sdk/dispatch",
    "@steed/sdk/dispatch-work",
    "@steed/sdk/waybill-types",
    "@steed/sdk/shipment",
    "@steed/sdk/shipment-wire",
    "@steed/sdk/waybill",
    "@steed/sdk/shipment-check",
  ]);
  expect(files.join("\n")).not.toMatch(
    /apps\/|packages\/(?:prover|engine)|snarkjs|ffjavascript|poseidon-lite|node_modules\/(?:react|next)\//,
  );
  const manifests = new Set<string>();
  for (const input of files) {
    const offset = input.lastIndexOf("node_modules/");
    if (offset < 0) continue;
    const packagePath = input.slice(offset + "node_modules/".length);
    const name = packagePath
      .split("/")
      .slice(0, packagePath.startsWith("@") ? 2 : 1)
      .join("/");
    manifests.add(`${input.slice(0, offset)}node_modules/${name}/package.json`);
  }
  const sdkVersions: string[] = [];
  for (const path of manifests) {
    const pkg = await Bun.file(path).json();
    if (pkg.name === "@stellar/stellar-sdk") sdkVersions.push(pkg.version);
    expect(typeof pkg.license).toBe("string");
    expect(pkg.license, pkg.name).not.toMatch(/GPL/i);
  }
  expect(sdkVersions).toEqual(["17.5.0"]);
});
