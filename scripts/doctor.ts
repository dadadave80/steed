import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { $ } from "bun";

const pin = readFileSync(resolve(import.meta.dir, "../.bun-version"), "utf8").trim();
if (Bun.version !== pin) throw new Error(`Steed requires Bun ${pin}, found ${Bun.version}`);
console.log("Bun", Bun.version);
const sdk = new Set(
  [
    ...readFileSync(resolve(import.meta.dir, "../bun.lock"), "utf8").matchAll(
      /"@stellar\/stellar-sdk@(\d+\.\d+\.\d+)"/g,
    ),
  ].map((m) => m[1]),
);
if (sdk.size !== 1 || !sdk.has("17.5.0"))
  throw new Error("Expected one pinned Stellar SDK 17 resolution");
console.log("Stellar JS SDK", [...sdk][0]);
if (Bun.argv.includes("--full")) {
  for (const exe of ["rustc", "cargo", "stellar", "circom", "pg_config", "docker"]) {
    const check = await $`${exe} --version`.quiet().nothrow();
    console.log(exe, check.exitCode === 0 ? check.text().split("\n")[0] : "not available");
  }
}
if (Bun.argv.includes("--network")) {
  const rpc = await fetch("https://soroban-testnet.stellar.org", {
    method: "POST",
    headers: { "content-type": "application/json" },
    signal: AbortSignal.timeout(10000),
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getNetwork" }),
  });
  const { result } = (await rpc.json()) as { result?: { passphrase: string; protocolVersion: number } };
  if (
    !rpc.ok ||
    result?.passphrase !== "Test SDF Network ; September 2015" ||
    result.protocolVersion !== 30
  )
    throw new Error("Unsupported Testnet deployment");
  console.log("Stellar Testnet · protocol", result.protocolVersion);
}
