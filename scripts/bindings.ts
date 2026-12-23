import { contract } from "@stellar/stellar-sdk";

const dir = new URL("../target/wasm32v1-none/release/", import.meta.url);
const specs = ["// Generated from the deployed contract ABI with bun run contracts:bindings."];
for (const name of ["settlement", "verifier"]) {
  const wasm = await Bun.file(new URL("steed_" + name + ".wasm", dir)).bytes();
  const spec = contract.Spec.fromWasm(wasm);
  const entries = spec.entries.map((e) => e.toXDR("base64"));
  specs.push("export const " + name + "Spec = " + JSON.stringify(entries, null, 2) + ";");
  console.info(
    name,
    spec
      .funcs()
      .map((f) => f.name.toString())
      .join(", "),
  );
}
const out = new URL("../packages/chain/src/spec.generated.ts", import.meta.url);
const source = specs.join("\n") + "\n";
if (Bun.argv.includes("--check")) {
  if ((await Bun.file(out).text()) !== source)
    throw Error("Contract ABI changed, regenerate with bun run contracts:bindings");
} else await Bun.write(out, source);
