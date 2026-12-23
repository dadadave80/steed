// SPDX-License-Identifier: GPL-3.0-only
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { digest, root } from "@steed/engine";
import { Address, contract, hash, StrKey, xdr } from "@stellar/stellar-sdk";
import { check, safeError } from "../errors";
import { PASSPHRASE } from "../release";

export const kinds = ["gateway", "v1", "v2"] as const;
export type Artifact = (typeof kinds)[number];
export type Admission = "v1" | "v2";
export type Artifacts = Record<Artifact, Buffer>;
export type Hashes = Record<Artifact, string>;
export type Owners = { core: string; sponsor: string; proposer: string; approver: string };
export const asAddress = (s: string) => Address.fromString(s).toScVal();
export const asHash = (s: string) => xdr.ScVal.scvBytes(Buffer.from(s, "hex"));
export function builds(dir = resolve(root, "target/wasm32v1-none/release")) {
  try {
    const read = (name: string, funcs: string[]) => {
      const bytes = readFileSync(resolve(dir, "steed_" + name + ".wasm"));
      const abi = contract.Spec.fromWasm(bytes);
      check(
        abi
          .funcs()
          .map((f) => f.name.toString())
          .sort()
          .join(",") === funcs.sort().join(","),
        "ARTIFACTS",
      );
      return bytes;
    };
    const files: Artifacts = {
      gateway: read("gateway", [
        "__constructor",
        "fund",
        "policy",
        "active",
        "version",
        "propose",
        "execute",
        "cancel",
        "pending",
        "config",
        "allows",
      ]),
      v1: read("admission", ["allows"]),
      v2: read("admission_v2", ["allows"]),
    };
    const hashes: Hashes = {
      gateway: digest(files.gateway),
      v1: digest(files.v1),
      v2: digest(files.v2),
    };
    check(new Set(Object.values(hashes)).size === 3, "ARTIFACTS");
    return { files, hashes };
  } catch (error) {
    throw safeError(error, "ARTIFACTS");
  }
}
export function addressFor(deployer: string, salt: Uint8Array) {
  const preimage = xdr.HashIdPreimage.envelopeTypeContractId(
    new xdr.HashIdPreimageContractId({
      networkId: hash(Buffer.from(PASSPHRASE)),
      contractIdPreimage: xdr.ContractIdPreimage.contractIdPreimageFromAddress(
        new xdr.ContractIdPreimageFromAddress({
          address: Address.fromString(deployer).toScAddress(),
          salt,
        }),
      ),
    }),
  );
  return StrKey.encodeContract(hash(preimage.toXdr()));
}
export function gatewaySpec(owners: Owners, hashes: Hashes) {
  const { core, sponsor, proposer, approver } = owners;
  const keys = [sponsor, proposer, approver];
  check(
    StrKey.isValidContract(core) &&
      keys.every((key) => StrKey.isValidEd25519PublicKey(key)) &&
      new Set(keys).size === 3,
    "CONFIG",
  );
  const args = [asAddress(core), ...keys.map(asAddress), asHash(hashes.v1)];
  const salt = hash(
    Buffer.from(
      JSON.stringify(["steed.gateway.v1", hashes.gateway, ...args.map((a) => a.toXdr("hex"))]),
    ),
  );
  const address = addressFor(sponsor, salt);
  return { address, owners, hashes, args, salt };
}
export type Gateway = ReturnType<typeof gatewaySpec>;
