import { expect, test } from "bun:test";
import { verifyProof } from "@steed/prover/engine";
import { validBundle } from "@steed/prover/signals";
import { type Deployment, deployment } from "@steed/schema";
import { checkArchive } from "@steed/sdk/check";
import { StrKey } from "@stellar/stellar-sdk";
import { type FreshField, FreshImportError, openFreshImport } from "./fresh-import";
import { example, sampleDigest, samplePin } from "./samples";

const archive = example("clean")!.archive;
const json = (v: unknown) => new Blob([JSON.stringify(v, null, 2)]);
const digest = (pin: Deployment) => Bun.SHA256.hash(JSON.stringify(deployment.parse(pin)), "hex");
const open = (file = json(samplePin), receipt = json(archive), expected = sampleDigest) =>
  openFreshImport(samplePin, file, receipt, expected);

async function fails(task: ReturnType<typeof open>, field: FreshField) {
  const error = await task.catch((e: unknown) => e);
  expect(error).toBeInstanceOf(FreshImportError);
  expect((error as FreshImportError).field).toBe(field);
  expect(String(error)).not.toContain("private-input");
}

test("a canonical digest tolerates reordered JSON while verification remains offline", async () => {
  const sorted = Object.fromEntries(Object.entries(samplePin).reverse());
  const result = await open(json(sorted), json(archive), ` ${sampleDigest}\n`);
  expect(result.pin).toEqual(samplePin);
  expect(result.archive).toEqual(archive);
  const vk = await Bun.file(`${import.meta.dir}/../../../circuits/release/mission.vk.json`).json();
  const checks = await checkArchive(result.archive, {
    pin: result.pin,
    proof: async (_, bundle) => validBundle(bundle) && verifyProof(bundle, vk),
  });
  expect(checks).toEqual({
    source: "pinned",
    proof: "valid",
    economics: "valid",
    ledger: "unavailable",
    freshness: "unknown",
  });
});

test("new contract IDs are local to the selected pair and never change the gallery release", async () => {
  const pin = {
    ...samplePin,
    epoch: `testnet-v1-${"a".repeat(32)}`,
    core: StrKey.encodeContract(new Uint8Array(32).fill(7)),
    mission: { ...samplePin.mission, verifier: StrKey.encodeContract(new Uint8Array(32).fill(8)) },
  };
  const copy = structuredClone(archive);
  Object.assign(copy.receipt.agreement, {
    epoch: pin.epoch,
    core: pin.core,
    verifier: pin.mission.verifier,
  });
  // A structural match is not a statement about the ledger.
  const result = await open(json(pin), json(copy), digest(pin));
  expect(result.pin).toEqual(pin);
  expect(result.archive).toEqual(copy);
  await fails(open(json(pin), json(archive), digest(pin)), "receipt");
  await fails(open(json(samplePin), json(copy)), "receipt");
  expect((await open()).pin).toEqual(samplePin);
});

test("a missing, malformed, wrong or stale digest blocks opening the receipt", async () => {
  for (const value of [
    "",
    "private-input",
    sampleDigest.toUpperCase(),
    "0".repeat(64),
    `${sampleDigest}a`,
  ]) {
    await fails(open(json(samplePin), json(archive), value), "digest");
  }
  await fails(open(json({ ...samplePin, observer: "0".repeat(64) })), "digest");
  await fails(
    open(json(samplePin), json(archive), Bun.SHA256.hash(JSON.stringify(samplePin, null, 2), "hex")),
    "digest",
  );
});

test("even a matching user digest cannot replace Testnet, the asset, contract code or proof artifacts", async () => {
  const changed = "3".repeat(64);
  const rejected = async (pin: Deployment) =>
    fails(open(json(pin), json(archive), digest(pin)), "deployment");
  await rejected({ ...samplePin, network: "local" });
  await rejected({ ...samplePin, networkId: changed });
  await rejected({ ...samplePin, asset: StrKey.encodeContract(new Uint8Array(32).fill(9)) });
  await rejected({ ...samplePin, coreHash: changed });
  await rejected({ ...samplePin, verifierHash: changed });
  for (const kind of ["mission", "payments"] as const) {
    for (const field of ["keyHash", "programHash", "provingKeyHash", "circuitHash"]) {
      await rejected({ ...samplePin, [kind]: { ...samplePin[kind], [field]: changed } });
    }
  }
});

test("credential packets, extra fields, invalid UTF-8 and incomplete archives are refused", async () => {
  const credential = { credentials: { seed: "private-input" } };
  for (const data of [
    credential,
    { ...samplePin, ...credential },
    { ...samplePin, rpcUrl: "private-input" },
    { ...samplePin, payments: { ...samplePin.payments, ...credential } },
  ]) {
    await fails(open(json(data)), "deployment");
  }
  for (const data of [
    credential,
    archive.receipt,
    { ...archive, ...credential },
    { ...archive, receipt: { ...archive.receipt, ...credential } },
    { ...example("payments")!.archive, history: [] },
  ]) {
    await fails(open(json(samplePin), json(data)), "receipt");
  }
  await fails(open(new Blob([new Uint8Array([255])])), "deployment");
  await fails(open(new Blob([])), "deployment");
  await fails(open(new Blob([new Uint8Array(16 * 1024 + 1)])), "deployment");
  await fails(open(json(samplePin), new Blob([new Uint8Array(256 * 1024 + 1)])), "receipt");
});
