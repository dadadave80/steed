import { createHash, createHmac, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { VerifyingKey } from "@steed/chain";
import { type Deployment, deployment, type Network } from "@steed/schema";
import { Asset, Keypair, Networks, StrKey } from "@stellar/stellar-sdk";
import releases from "../../../circuits/release/manifest.json";

export const root = resolve(import.meta.dir, "../../..");
export const LOCAL_PASSPHRASE = "Steed local Soroban rehearsal v1";
export const releaseDir = resolve(root, "circuits/release");
export const digest = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");
export type Keys = { mission: VerifyingKey; payments: VerifyingKey };
export type Authorities = {
  secret: Uint8Array;
  sensor: Keypair;
  dock: Keypair;
  observer: Keypair;
  recipients: string[];
};
export function releaseKeys(): Keys {
  const key = (policy: "mission" | "payments") => {
    const expected = releases.policies[policy].vk;
    const raw = readFileSync(resolve(releaseDir, expected.file));
    if (digest(raw) !== expected.sha256) throw Error("Incorrect verifier release");
    return JSON.parse(raw.toString("utf8")) as VerifyingKey;
  };
  return { mission: key("mission"), payments: key("payments") };
}
export function directorySecret(path = resolve(root, ".steed")) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const file = resolve(path, "rehearsal.secret");
  try {
    writeFileSync(file, randomBytes(32), { flag: "wx", mode: 0o600 });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
  }
  const payload = readFileSync(file);
  if (payload.length !== 32) throw Error("Invalid local rehearsal key");
  return payload;
}
export function derive(secret: Uint8Array, domain: string, ...fields: string[]) {
  return createHmac("sha256", secret)
    .update(JSON.stringify(["steed-v1", domain, ...fields]))
    .digest("hex");
}
export const rawKey = (k: Keypair) => Buffer.from(k.rawPublicKey()).toString("hex");
export function policyRelease(kind: "mission" | "payments", verifier: string) {
  const r = releases.policies[kind];
  return {
    verifier,
    keyHash: r.vk.sha256,
    programHash: r.wasm.sha256,
    provingKeyHash: r.zkey.sha256,
    circuitHash: r.r1csSha256,
  };
}
export const passphrase = (network: Network) =>
  network === "local" ? LOCAL_PASSPHRASE : Networks.TESTNET;
export function codeHashes() {
  const wasm = (name: string) =>
    digest(readFileSync(resolve(root, "target/wasm32v1-none/release/steed_" + name + ".wasm")));
  return { coreHash: wasm("settlement"), verifierHash: wasm("verifier") };
}
export function localRelease(secret: Uint8Array): {
  deployment: Deployment;
  authorities: Authorities;
  keys: Keys;
} {
  const key = (role: string) =>
    Keypair.fromRawEd25519Seed(Buffer.from(derive(secret, "local-only", role), "hex"));
  const address = (role: string) => key(role).publicKey();
  const codes = codeHashes();
  const epoch =
    "local-v1-" +
    derive(
      secret,
      "epoch",
      codes.coreHash,
      codes.verifierHash,
      releases.policies.mission.vk.sha256,
      releases.policies.payments.vk.sha256,
    ).slice(0, 16);
  const contract = (name: string) =>
    StrKey.encodeContract(Buffer.from(digest(epoch + "/" + name), "hex"));
  const authorities: Authorities = {
    secret,
    sensor: key("sensor"),
    dock: key("dock"),
    observer: key("observer"),
    recipients: ["a", "b", "c", "d"].map(address),
  };
  const release = deployment.parse({
    version: 1,
    network: "local",
    epoch,
    networkId: digest(LOCAL_PASSPHRASE),
    core: contract("settlement"),
    ...codes,
    asset: Asset.native().contractId(LOCAL_PASSPHRASE),
    scale: 7,
    sponsor: address("sponsor"),
    payee: address("operator"),
    worker: address("worker"),
    sensor: rawKey(authorities.sensor),
    dock: rawKey(authorities.dock),
    observer: rawKey(authorities.observer),
    setup: "test-only",
    mission: policyRelease("mission", contract("mission")),
    payments: policyRelease("payments", contract("payments")),
  });
  return { deployment: release, authorities, keys: releaseKeys() };
}
