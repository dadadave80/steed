import { Address, hash, StrKey, xdr } from "@stellar/stellar-sdk";
import { Buffer } from "buffer";
import { computeEntryAuthDigest, createWebAuthnSigner, signerToScVal } from "smart-account-kit";
import {
  credentialsOf,
  type Enrollment,
  type PasskeyOwner,
  relyingParty,
  requireAccount,
  TESTNET,
} from "./protocol";

function decode(value: string) {
  requireAccount(/^[\w-]+$/.test(value), "SCOPE");
  const bytes = Buffer.from(value, "base64");
  requireAccount(url64(bytes) === value, "SCOPE");
  return bytes;
}

function url64(bytes: Uint8Array) {
  return Buffer.from(bytes)
    .toString("base64")
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

export function ownerSigner(enrollment: Enrollment) {
  const key = decode(enrollment.publicKey);
  const id = decode(enrollment.credentialId);
  requireAccount(key.length === 65 && key[0] === 4 && id.length <= 191, "SCOPE");
  return createWebAuthnSigner(TESTNET.webauthnVerifierAddress, key, id);
}

/** Which passkey opens an account by which rule, as one text: the rule's number, the credential's id and the key. */
export const passkeyMark = ({ ruleId, ...enrollment }: Enrollment & { ruleId: number }) =>
  `${ruleId}:${xdr.ScVal.scvVec([signerToScVal(ownerSigner(enrollment))]).toXdr("base64")}`;

/** Rebuild the entire immutable create operation from verified WebAuthn enrollment. */
export function deploymentFor(enrollment: Enrollment) {
  const contractIdPreimage = xdr.ContractIdPreimage.contractIdPreimageFromAddress(
    new xdr.ContractIdPreimageFromAddress({
      address: Address.fromString(TESTNET.deployer).toScAddress(),
      salt: hash(decode(enrollment.credentialId)),
    }),
  );
  const preimage = xdr.HashIdPreimage.envelopeTypeContractId(
    new xdr.HashIdPreimageContractId({
      networkId: hash(new TextEncoder().encode(TESTNET.networkPassphrase)),
      contractIdPreimage,
    }),
  );
  const constructorArgs = [
    xdr.ScVal.scvVec([signerToScVal(ownerSigner(enrollment))]),
    xdr.ScVal.scvMap([]),
  ];
  const func = xdr.HostFunction.hostFunctionTypeCreateContractV2(
    new xdr.CreateContractArgsV2({
      contractIdPreimage,
      constructorArgs,
      executable: xdr.ContractExecutable.contractExecutableWasm(
        xdr.decodeBytes(TESTNET.accountWasmHash, "hex"),
      ),
    }),
  );
  return {
    func,
    address: StrKey.encodeContract(hash(preimage.toXdr())),
    birthConstructorArgsHash: xdr.encodeBytes(hash(xdr.ScVal.scvVec(constructorArgs).toXdr()), "hex"),
  };
}

function field(entry: xdr.ScMapEntry | undefined, name: string) {
  requireAccount(entry?.key.type === "scvSymbol" && entry.key.sym.toString() === name, "SCOPE");
  return entry.val;
}

function bytes(entry: xdr.ScMapEntry | undefined, name: string) {
  const value = field(entry, name);
  requireAccount(value.type === "scvBytes", "SCOPE");
  return Uint8Array.from(value.bytes.toBytes());
}

/** The account wants one rule for each call in the tree, and one passkey signs them all by its own rule. */
export function rulesFor({ rootInvocation }: xdr.SorobanAuthorizationEntry, ruleId: number): number[] {
  const calls = (from: xdr.SorobanAuthorizedInvocation): number =>
    from.subInvocations.reduce((sum, inside) => sum + calls(inside), 1);
  return Array(calls(rootInvocation)).fill(ruleId);
}

const ORDER = BigInt("0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551");

/** A device's DER signature as the 64 bytes Stellar takes: r and s, with s in the lower half. */
export function compact(der: Uint8Array): Uint8Array {
  requireAccount(der[0] === 0x30 && der[1] === der.length - 2, "INVALID");
  let at = 2;
  const number = () => {
    const size = der[at + 1] ?? 0;
    requireAccount(der[at] === 2 && size > 0 && at + 2 + size <= der.length, "INVALID");
    const hex = Buffer.from(der.subarray(at + 2, at + 2 + size)).toString("hex");
    at += 2 + size;
    return BigInt(`0x${hex}`);
  };
  const [r, s] = [number(), number()];
  requireAccount(at === der.length && r > 0n && r < ORDER && s > 0n && s < ORDER, "INVALID");
  const low = s > ORDER / 2n ? ORDER - s : s;
  return Uint8Array.from(
    Buffer.from([r, low].map((n) => n.toString(16).padStart(64, "0")).join(""), "hex"),
  );
}

/** What a device answered, as bytes. The signature is r and s, 64 bytes. */
type Assertion = { authData: Uint8Array; clientData: Uint8Array; signature: Uint8Array };
/**
 * Whether this key signed exactly this challenge at this site, on a device that checked its person. Throws when not.
 * It asks nobody, so neither a server nor a node can say otherwise.
 */
export async function verifyAssertion(
  { authData, clientData, signature }: Assertion,
  challenge: string,
  publicKey: string,
  origin: string,
) {
  const rpHash = hash(new TextEncoder().encode(relyingParty(origin).rpId));
  const flags = authData[32] ?? 0;
  requireAccount(
    authData.length >= 37 && (flags & 5) === 5 && rpHash.every((b, i) => b === authData[i]),
    "ORIGIN",
  );
  const decoded = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(clientData));
  requireAccount(
    decoded?.type === "webauthn.get" &&
      decoded.origin === origin &&
      (decoded.crossOrigin === false || decoded.crossOrigin === undefined),
    "ORIGIN",
  );
  requireAccount(decoded.challenge === challenge, "SCOPE");
  const key = await crypto.subtle.importKey(
    "raw",
    Uint8Array.from(decode(publicKey)),
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["verify"],
  );
  const data = new Uint8Array(authData.length + 32);
  data.set(authData);
  data.set(hash(clientData), authData.length);
  requireAccount(
    signature.length === 64 &&
      (await crypto.subtle.verify(
        { name: "ECDSA", hash: "SHA-256" },
        key,
        Uint8Array.from(signature),
        data,
      )),
    "INVALID",
  );
}

/**
 * Bind the compact Smart Account Kit signature to Steed's RP and chosen owner.
 * The contract verifier authenticates the transaction, while the server also
 * enforces origin, UV, context and signer eligibility before spending any fees.
 */
export async function verifyOwnerAuthorization(
  entry: xdr.SorobanAuthorizationEntry,
  owner: PasskeyOwner,
  origin: string,
) {
  const credentials = credentialsOf(entry);
  const { signature, signatureExpirationLedger } = credentials;
  requireAccount(
    entry.credentials.type === "sorobanCredentialsAddressV2" &&
      Address.fromScAddress(credentials.address).toString() === owner.address &&
      signature.type === "scvMap" &&
      signature.map?.length === 2,
    "SCOPE",
  );
  const wanted = rulesFor(entry, owner.ruleId);
  const rules = field(signature.map[0], "context_rule_ids");
  const signers = field(signature.map[1], "signers");
  requireAccount(
    rules.type === "scvVec" &&
      rules.vec?.length === wanted.length &&
      rules.vec.every((id) => id.type === "scvU32" && id.u32 === owner.ruleId) &&
      signers.type === "scvMap" &&
      signers.map?.length === 1,
    "SCOPE",
  );
  const signed = signers.map[0];
  requireAccount(
    signed?.key.toXdr("base64") === signerToScVal(ownerSigner(owner)).toXdr("base64") &&
      signed.val.type === "scvBytes",
    "SCOPE",
  );
  const proof = xdr.ScVal.fromXdr(signed.val.bytes.toBytes());
  requireAccount(proof.type === "scvMap" && proof.map?.length === 3, "SCOPE");
  const { authDigest } = computeEntryAuthDigest(
    TESTNET.networkPassphrase,
    entry,
    signatureExpirationLedger,
    wanted,
    "preimage-v1",
  );
  const said = {
    authData: bytes(proof.map[0], "authenticator_data"),
    clientData: bytes(proof.map[1], "client_data"),
    signature: bytes(proof.map[2], "signature"),
  };
  await verifyAssertion(said, url64(authDigest), owner.publicKey, origin);
}
