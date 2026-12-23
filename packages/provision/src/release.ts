import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { inspect } from "node:util";
import { coreABI, keyArg, NATIVE, setupArg, verifierABI } from "@steed/chain";
import {
  type Authorities,
  digest,
  type Keys,
  policyRelease,
  rawKey,
  releaseKeys,
  root,
} from "@steed/engine";
import { type Deployment, deployment } from "@steed/schema";
import { Address, contract, hash, Keypair, Networks, StrKey, xdr } from "@stellar/stellar-sdk";
import { z } from "zod";
import { check, safeError } from "./errors";

export const PASSPHRASE = Networks.TESTNET;
export const NETWORK_ID = digest(PASSPHRASE);
export const RPC_URL = "https://soroban-testnet.stellar.org";
export const FRIEND_URL = "https://friendbot.stellar.org/";
export const hashValue = z.string().regex(/^[a-f0-9]{64}$/);

export const credentials = z.strictObject({
  version: z.literal(1),
  networkId: z.literal(NETWORK_ID),
  seed: hashValue,
  coreHash: hashValue,
  verifierHash: hashValue,
});
export type Credentials = z.infer<typeof credentials>;
export type Artifacts = { core: Uint8Array; verifier: Uint8Array };
export type ContractKind = "mission" | "payments" | "core";
export type Instance = { address: string; code: string; salt: Uint8Array; arg: xdr.ScVal };
export type Accounts = {
  sponsor: Keypair;
  operator: Keypair;
  worker: Keypair;
  reportBuyer: Keypair;
  reportSeller: Keypair;
  mppPayer: Keypair;
  passkeyPayer: Keypair;
  relayPayer: Keypair;
};
export type TestnetRelease = {
  deployment: Deployment;
  authorities: Authorities;
  keys: Keys;
  accounts: Accounts;
  pin: string;
  checkpoint: number;
};

/**
 * Lowercase SHA-256 over UTF-8 JSON.stringify(deployment.parse(value)).
 * Schema field order is canonical. Whitespace and input object order do not affect the pin.
 * Only this digest and the Deployment object are public.
 */
export function deploymentPin(value: Deployment): string {
  const parsed = deployment.safeParse(value);
  check(
    parsed.success &&
      parsed.data.network === "testnet" &&
      parsed.data.networkId === NETWORK_ID &&
      parsed.data.asset === NATIVE,
    "PIN",
  );
  return digest(JSON.stringify(parsed.data));
}

export function artifacts(directory = resolve(root, "target/wasm32v1-none/release")): Artifacts {
  try {
    const read = (name: string, expected: contract.Spec) => {
      const code = readFileSync(resolve(directory, `steed_${name}.wasm`));
      const abi = contract.Spec.fromWasm(code);
      const entries = (spec: contract.Spec) => spec.entries.map((f) => f.toXdr("base64")).sort();
      check(JSON.stringify(entries(abi)) === JSON.stringify(entries(expected)), "ARTIFACTS");
      return code;
    };
    return { core: read("settlement", coreABI), verifier: read("verifier", verifierABI) };
  } catch (error) {
    throw safeError(error, "ARTIFACTS");
  }
}

function instance(
  sponsor: string,
  epoch: string,
  kind: ContractKind,
  code: string,
  arg: xdr.ScVal,
): Instance {
  const salt = hash(
    Buffer.from(JSON.stringify(["steed.testnet.v1", epoch, kind, code, arg.toXdr("hex")])),
  );
  const preimage = xdr.HashIdPreimage.envelopeTypeContractId(
    new xdr.HashIdPreimageContractId({
      networkId: hash(Buffer.from(PASSPHRASE)),
      contractIdPreimage: xdr.ContractIdPreimage.contractIdPreimageFromAddress(
        new xdr.ContractIdPreimageFromAddress({
          address: Address.fromString(sponsor).toScAddress(),
          salt,
        }),
      ),
    }),
  );
  return { address: StrKey.encodeContract(hash(preimage.toXdr())), code, salt, arg };
}

export function instances(
  d: Pick<
    Deployment,
    "sponsor" | "epoch" | "verifierHash" | "coreHash" | "sensor" | "dock" | "observer"
  >,
  keys: Keys,
) {
  const mission = instance(d.sponsor, d.epoch, "mission", d.verifierHash, keyArg(keys.mission));
  const payments = instance(d.sponsor, d.epoch, "payments", d.verifierHash, keyArg(keys.payments));
  const core = instance(
    d.sponsor,
    d.epoch,
    "core",
    d.coreHash,
    setupArg({
      asset: NATIVE,
      flight: mission.address,
      payments: payments.address,
      sensor: d.sensor,
      dock: d.dock,
      observer: d.observer,
    }),
  );
  return { mission, payments, core };
}

function readKeys() {
  try {
    return releaseKeys();
  } catch (error) {
    throw safeError(error, "ARTIFACTS");
  }
}

export function buildRelease(state: Credentials, checkpoint: number): TestnetRelease {
  check(credentials.safeParse(state).success && state.coreHash !== state.verifierHash, "CONFIG");
  const keys = readKeys();
  const derive = (role: string) =>
    createHmac("sha256", Buffer.from(state.seed, "hex"))
      .update(JSON.stringify(["steed.provision.v1", NETWORK_ID, role]))
      .digest();
  const key = (role: string) => Keypair.fromRawEd25519Seed(derive(role));
  const accounts: Accounts = {
    sponsor: key("sponsor"),
    operator: key("operator"),
    worker: key("worker"),
    reportBuyer: key("report-buyer"),
    reportSeller: key("report-seller"),
    mppPayer: key("mpp-fees"),
    passkeyPayer: key("passkey-fees"),
    relayPayer: key("relay-fees"),
  };
  const authorities: Authorities = {
    secret: derive("job-derivation"),
    sensor: key("sensor"),
    dock: key("dock"),
    observer: key("observer"),
    recipients: ["a", "b", "c", "d"].map((id) => key(`beneficiary-${id}`).publicKey()),
  };
  const sponsor = accounts.sponsor.publicKey();
  const { coreHash, verifierHash } = state;
  const epoch =
    "testnet-v1-" +
    digest(
      JSON.stringify([
        NETWORK_ID,
        sponsor,
        coreHash,
        verifierHash,
        keyArg(keys.mission).toXdr("hex"),
        keyArg(keys.payments).toXdr("hex"),
      ]),
    ).slice(0, 32);
  const setup = {
    sponsor,
    epoch,
    coreHash,
    verifierHash,
    sensor: rawKey(authorities.sensor),
    dock: rawKey(authorities.dock),
    observer: rawKey(authorities.observer),
  };
  const contracts = instances(setup, keys);
  const value = deployment.parse({
    ...setup,
    version: 1,
    network: "testnet",
    networkId: NETWORK_ID,
    asset: NATIVE,
    scale: 7,
    setup: "test-only",
    payee: accounts.operator.publicKey(),
    worker: accounts.worker.publicKey(),
    core: contracts.core.address,
    mission: policyRelease("mission", contracts.mission.address),
    payments: policyRelease("payments", contracts.payments.address),
  });
  const pin = deploymentPin(value);
  const release: TestnetRelease = { deployment: value, authorities, keys, accounts, pin, checkpoint };
  const publicView = () => ({ deployment: value, pin, checkpoint: release.checkpoint });
  Object.defineProperties(release, {
    toJSON: { value: publicView },
    [inspect.custom]: { value: publicView },
    accounts: { enumerable: false },
    authorities: { enumerable: false },
    keys: { enumerable: false },
  });
  return release;
}

/** The faucet only funds the sponsor. The other on-ledger roles are created together.
 * The three evidence authorities sign data and never need funded accounts. */
export function allocations(release: TestnetRelease) {
  const a = release.accounts;
  const list = [
    { address: a.operator.publicKey(), xlm: 2 },
    { address: a.worker.publicKey(), xlm: 124 },
    ...release.authorities.recipients.map((address) => ({ address, xlm: 2 })),
    { address: a.reportBuyer.publicKey(), xlm: 5 },
    { address: a.reportSeller.publicKey(), xlm: 2 },
    { address: a.mppPayer.publicKey(), xlm: 5 },
    { address: a.passkeyPayer.publicKey(), xlm: 15 },
    { address: a.relayPayer.publicKey(), xlm: 20 },
  ];
  const all = [
    a.sponsor.publicKey(),
    ...list.map((entry) => entry.address),
    ...[release.authorities.sensor, release.authorities.dock, release.authorities.observer].map((k) =>
      k.publicKey(),
    ),
  ];
  check(all.length === 15 && new Set(all).size === all.length, "CONFIG");
  return list;
}
