import { describe, expect, test } from "bun:test";
import { authorizeEntry, Keypair, Networks, StrKey, xdr } from "@stellar/stellar-sdk";
import {
  type ApprovalIntent,
  assertApproval,
  assertRevocation,
  credentialsOf,
  type RelayPayload,
  relyingParty,
  unsignedApproval,
  unsignedRevocation,
} from "../src/protocol";

const owner = Keypair.random();
const terms: ApprovalIntent = {
  owner: owner.publicKey(),
  core: StrKey.encodeContract(crypto.getRandomValues(new Uint8Array(32))),
  mandateHash: "47".repeat(32),
  expires: Math.floor(Date.now() / 1000) + 600,
};
const ledger = 6_000_000;
const until = ledger + 59;

async function prepare(network: string = Networks.TESTNET, nested = false): Promise<RelayPayload> {
  const { func, entry } = unsignedApproval(terms, ledger);
  const limited = nested
    ? new xdr.SorobanAuthorizationEntry({
        credentials: entry.credentials,
        rootInvocation: new xdr.SorobanAuthorizedInvocation({
          function: entry.rootInvocation.function,
          subInvocations: [entry.rootInvocation],
        }),
      })
    : entry;
  const signed = await authorizeEntry(limited, owner, until, network);
  return { func: func.toXdr("base64"), auth: [signed.toXdr("base64")] };
}

describe("Testnet mandate authorization", () => {
  test("accepts only approve(owner, BytesN<32>, expires) and exact signature", async () => {
    const payload = await prepare();
    const entry = assertApproval(terms, payload, ledger);
    const root = entry.rootInvocation.function;
    if (root.type !== "sorobanAuthorizedFunctionTypeContractFn") throw Error("unexpected invocation");
    expect(root.contractFn.functionName.toString()).toBe("approve");
    expect(root.contractFn.args.map((a) => a.type)).toEqual(["scvAddress", "scvBytes", "scvU64"]);
    expect(entry.credentials.type).toBe("sorobanCredentialsAddress");
    const account = StrKey.encodeContract(crypto.getRandomValues(new Uint8Array(32)));
    expect(unsignedApproval({ ...terms, owner: account }, ledger).entry.credentials.type).toBe(
      "sorobanCredentialsAddressV2",
    );
    expect(credentialsOf(entry).signatureExpirationLedger).toBe(until);
    const second = assertApproval(terms, await prepare(), ledger);
    expect(credentialsOf(second).nonce).not.toBe(credentialsOf(entry).nonce);
  });
  test("revocation binds the exact core, agreement id, address, and authorization ledger", async () => {
    const revoke = { core: terms.core, owner: terms.owner, id: "52".repeat(32) };
    const { func, entry } = unsignedRevocation(revoke, ledger);
    const signed = await authorizeEntry(entry, owner, until, Networks.TESTNET);
    const payload: RelayPayload = { func: func.toXdr("base64"), auth: [signed.toXdr("base64")] };
    const root = assertRevocation(revoke, payload, ledger).rootInvocation.function;
    if (root.type !== "sorobanAuthorizedFunctionTypeContractFn") throw Error("unexpected invocation");
    expect(root.contractFn.functionName.toString()).toBe("revoke");
    expect(root.contractFn.args.map((a) => a.type)).toEqual(["scvBytes"]);
    const core = StrKey.encodeContract(crypto.getRandomValues(new Uint8Array(32)));
    expect(() => assertRevocation({ ...revoke, core }, payload, ledger)).toThrow();
    expect(() => assertRevocation({ ...revoke, id: "42".repeat(32) }, payload, ledger)).toThrow();
    expect(() =>
      assertRevocation({ ...revoke, owner: Keypair.random().publicKey() }, payload, ledger),
    ).toThrow();
    expect(() => assertRevocation(revoke, payload, until)).toThrow();
    expect(() => assertApproval(terms, payload, ledger)).toThrow();
    expect(() => unsignedRevocation({ ...revoke, id: "52" }, ledger)).toThrow();
  });
  test("rejects another network, owner, mandate, expiry, extra auth and nested invocations", async () => {
    const payload = await prepare();
    const another = await prepare("unrelated test network");
    const nested = await prepare(Networks.TESTNET, true);
    expect(() => assertApproval(terms, another, ledger)).toThrow();
    expect(() => assertApproval(terms, nested, ledger)).toThrow();
    expect(() =>
      assertApproval({ ...terms, owner: Keypair.random().publicKey() }, payload, ledger),
    ).toThrow();
    expect(() => assertApproval({ ...terms, expires: terms.expires + 1 }, payload, ledger)).toThrow();
    expect(() => assertApproval({ ...terms, mandateHash: "53".repeat(32) }, payload, ledger)).toThrow();
    expect(() => assertApproval(terms, payload, until)).toThrow();
    expect(() => assertApproval(terms, payload, ledger - 2)).toThrow();
    expect(() =>
      assertApproval(
        terms,
        { ...payload, auth: [...payload.auth, ...payload.auth] as unknown as [string] },
        ledger,
      ),
    ).toThrow();
    expect(() => unsignedApproval({ ...terms, expires: 1 }, ledger)).toThrow();
    expect(() => unsignedApproval({ ...terms, expires: terms.expires + 350 }, ledger)).toThrow();
  });
});

test("the exact local and assigned HTTPS scopes derive a single RP ID", () => {
  expect(relyingParty("http://localhost:4310").rpId).toBe("localhost");
  expect(relyingParty("https://usesteed.vercel.app").allowedOrigins).toEqual([
    "https://usesteed.vercel.app",
  ]);
  for (const value of [
    "https://vercel.app",
    "http://usesteed.vercel.app",
    "https://usesteed.vercel.app/test",
  ]) {
    expect(() => relyingParty(value)).toThrow();
  }
});
