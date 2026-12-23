import { describe, expect, test } from "bun:test";
import { authorizeEntry, Keypair, Networks, StrKey, xdr } from "@stellar/stellar-sdk";
import {
  assertApproval, credentialsOf, relyingParty, unsignedApproval,
  type ApprovalIntent, type RelayPayload,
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
  const limited = nested ? new xdr.SorobanAuthorizationEntry({
    credentials: entry.credentials,
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: entry.rootInvocation.function, subInvocations: [entry.rootInvocation],
    }),
  }) : entry;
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
    expect(root.contractFn.args.map(a => a.type)).toEqual(["scvAddress", "scvBytes", "scvU64"]);
    expect(credentialsOf(entry).signatureExpirationLedger).toBe(until);
    const second = assertApproval(terms, await prepare(), ledger);
    expect(credentialsOf(second).nonce).not.toBe(credentialsOf(entry).nonce);
  });
  test("rejects another network, owner, mandate, expiry, extra auth and nested invocations", async () => {
    const payload = await prepare();
    const another = await prepare("unrelated test network");
    const nested = await prepare(Networks.TESTNET, true);
    expect(() => assertApproval(terms, another, ledger)).toThrow();
    expect(() => assertApproval(terms, nested, ledger)).toThrow();
    expect(() => assertApproval({ ...terms, owner: Keypair.random().publicKey() }, payload, ledger)).toThrow();
    expect(() => assertApproval({ ...terms, expires: terms.expires + 1 }, payload, ledger)).toThrow();
    expect(() => assertApproval({ ...terms, mandateHash: "53".repeat(32) }, payload, ledger)).toThrow();
    expect(() => assertApproval(terms, payload, until)).toThrow();
    expect(() => assertApproval(terms, payload, ledger - 2)).toThrow();
    expect(() => assertApproval(terms, { ...payload, auth: [...payload.auth, ...payload.auth] as unknown as [string] }, ledger)).toThrow();
    expect(() => unsignedApproval({ ...terms, expires: 1 }, ledger)).toThrow();
    expect(() => unsignedApproval({ ...terms, expires: terms.expires + 3600 }, ledger)).toThrow();
  });
});

test("the exact local and assigned HTTPS scopes derive a single RP ID", () => {
  expect(relyingParty("http://localhost:4310").rpId).toBe("localhost");
  expect(relyingParty("https://steed.vercel.app").allowedOrigins).toEqual(["https://steed.vercel.app"]);
  for (const value of ["https://vercel.app", "http://steed.vercel.app", "https://steed.vercel.app/test"]) {
    expect(() => relyingParty(value)).toThrow();
  }
});
