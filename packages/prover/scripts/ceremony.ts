// Development/Testnet only. A single local contribution is not a production ceremony.
// New runs create new independent keys in a fresh directory, never modifying a release.

import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { copyFile, mkdir, mkdtemp } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { groth16, powersOfTau, zKey } from "snarkjs";
import { type CircuitRelease, checkRelease, type ProofRelease } from "../src/artifacts";
import { prove } from "../src/engine";
import { EXAMPLE_CONTEXT, exampleMission, examplePayments } from "../src/fixtures";
import { SIGNAL_ORDER } from "../src/signals";
import { circuits, fingerprint, json, local, policies, release } from "./paths";

const phaseOne = {
  url: "https://circom.info/powersOfTau28_hez_final_13.ptau",
  blake2b:
    "58efc8bf2834d04768a3d7ffcd8e1e23d461561729beaac4e3e7a47829a1c9066d5320241e124a1a8e8aa6c75be0ba66f65bc8239a0542ed38e11276f6fdb4d9",
};
const ptau = resolve(local, "powersOfTau28_hez_final_13.ptau");
const tools = { circom: "2.2.3", circomlib: "2.0.5", snarkjs: "0.8.1" };

async function checkedPhaseOne() {
  const cached = Bun.file(ptau);
  let data: Uint8Array;
  const exists = await cached.exists();
  if (exists) data = await cached.bytes();
  else {
    const response = await fetch(phaseOne.url, { signal: AbortSignal.timeout(90_000) });
    if (!response.ok) throw Error("Unable to retrieve Powers of Tau");
    data = await response.bytes();
  }
  assert.equal(createHash("blake2b512").update(data).digest("hex"), phaseOne.blake2b);
  if (!exists) await Bun.write(ptau, data);
  // The published types describe an internal helper rather than verify(filename, logger).
  const verify = powersOfTau.verify as unknown as (filename: string) => Promise<boolean>;
  assert(await verify(ptau), "Powers of Tau verification failed");
  console.log("Phase 1 checksum and contributions verified");
}

function compile(policy: string, dir: string) {
  const compiler = Bun.spawnSync(["circom", "--version"]);
  assert.equal(compiler.stdout.toString().trim(), `circom compiler ${tools.circom}`);
  const compile = Bun.spawnSync(
    [
      "circom",
      resolve(circuits, `${policy}.circom`),
      "--r1cs",
      "--wasm",
      "--sym",
      "--inspect",
      "--O2",
      "-l",
      dirname(dirname(Bun.resolveSync("circomlib/package.json", import.meta.dir))),
      "-o",
      dir,
    ],
    { stdout: "inherit", stderr: "inherit" },
  );
  assert.equal(compile.exitCode, 0, "Circom failed");
}

async function prepare(policy: string, dir: string, audit: boolean) {
  compile(policy, dir);
  const sym = await Bun.file(resolve(dir, `${policy}.sym`)).text();
  assert.deepEqual(
    sym
      .split("\n")
      .slice(0, 6)
      .map((line) => line.split(",")[3]),
    SIGNAL_ORDER.map((s) => `main.${s}`),
  );
  const wasm = resolve(dir, `${policy}.wasm`);
  await copyFile(resolve(dir, `${policy}_js`, `${policy}.wasm`), wasm);
  const r1cs = resolve(dir, `${policy}.r1cs`);
  const out = audit ? release : dir;
  const provingKey = resolve(out, `${policy}.zkey`);
  let contribution = "";
  if (!audit) {
    const init = { type: "bigMem" };
    await zKey.newZKey(r1cs, ptau, init);
    const hash = await zKey.contribute(
      init,
      provingKey,
      `Steed ${policy} v1 single-party demo`,
      randomBytes(64).toString("hex"),
    );
    contribution = Buffer.from(hash).toString("hex");
  }
  const transcript: string[] = [];
  const logger = {
    info(line: string) {
      if (line.startsWith("contribution #")) {
        transcript.push(line.substring(line.indexOf(":") + 1).replace(/\s/g, ""));
      }
    },
    debug() {},
    warn: console.warn,
    error: console.error,
  };
  assert(await zKey.verifyFromR1cs(r1cs, ptau, provingKey, logger), "Phase 2 verification failed");
  assert.equal(transcript.length, 1, "Expected a single test contribution");
  assert.match(transcript[0]!, /^[a-f0-9]{128}$/);
  if (audit) contribution = transcript[0]!;
  else assert.equal(contribution, transcript[0]);
  const vk = await zKey.exportVerificationKey(provingKey);
  await Bun.write(resolve(dir, `${policy}.vk.json`), json(vk));
  const assets = { wasm: await Bun.file(wasm).bytes(), zkey: await Bun.file(provingKey).bytes(), vk };
  return { assets, contribution, out };
}

async function run(mode: string) {
  assert(["probe", "generate", "audit"].includes(mode), "Expected probe, generate or audit");
  await mkdir(local, { recursive: true });
  const dir = await mkdtemp(resolve(local, `${mode}-`));
  console.log("Output directory", dir);
  await checkedPhaseOne();
  if (mode === "probe") {
    const { assets } = await prepare("probe", dir, false);
    const input = { policySalt: ["1234", "9876"], flag: 1, contextHi: "5", contextLo: "6" };
    const { proof, publicSignals } = await groth16.fullProve(
      input,
      assets.wasm,
      assets.zkey,
      undefined,
      {},
      { singleThread: true },
    );
    assert(await groth16.verify(assets.vk, publicSignals, proof));
    for (let i = 0; i < 6; i++) {
      const changed = [...publicSignals];
      changed[i] = (BigInt(changed[i]!) ^ 1n).toString();
      assert(!(await groth16.verify(assets.vk, changed, proof)));
    }
    await Bun.write(resolve(dir, "probe.vector.json"), json({ proof, publicSignals }));
    return;
  }
  const audit = mode === "audit";
  const frozen: ProofRelease | null = audit
    ? await Bun.file(resolve(release, "manifest.json")).json()
    : null;
  if (frozen) checkRelease(frozen);
  const entries = {} as Record<(typeof policies)[number], CircuitRelease>;
  for (const policy of policies) {
    const { assets, contribution, out } = await prepare(policy, dir, audit);
    const witness = policy === "mission" ? exampleMission() : examplePayments();
    const bundle = await prove({ context: EXAMPLE_CONTEXT, witness }, assets);
    if (!audit) await Bun.write(resolve(dir, `${policy}.vector.json`), json(bundle));
    entries[policy] = {
      sourceSha256: (await fingerprint(circuits, `${policy}.circom`)).sha256,
      r1csSha256: (await fingerprint(dir, `${policy}.r1cs`)).sha256,
      contributionBlake2b: contribution,
      wasm: await fingerprint(dir, `${policy}.wasm`),
      zkey: await fingerprint(out, `${policy}.zkey`),
      vk: await fingerprint(dir, `${policy}.vk.json`),
      vector: await fingerprint(out, `${policy}.vector.json`),
    };
    console.log(policy, "verified circuit, contribution and live local proof", bundle.publicSignals);
  }
  const manifest: ProofRelease = {
    schema: "steed.proofs.v1",
    protocol: "groth16",
    curve: "bn128",
    setup: "test-only",
    signalOrder: SIGNAL_ORDER,
    phaseOne,
    tools,
    sharedSourceSha256: (await fingerprint(circuits, "lib/context.circom")).sha256,
    policies: entries,
  };
  checkRelease(manifest);
  await Bun.write(resolve(dir, "manifest.json"), json(manifest));
  if (frozen) assert.deepEqual(manifest, frozen, "Release and rebuilt circuit fingerprints differ");
  console.log("Verified test-only artifacts", dir);
}

// The library may keep worker threads alive after a CLI invocation.
run(process.argv[2] ?? "").then(
  () => process.exit(0),
  (error) => {
    console.error(error);
    process.exit(1);
  },
);
