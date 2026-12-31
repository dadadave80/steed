import { expect, test } from "bun:test";
import { Address, nativeToScVal, StrKey, xdr } from "@stellar/stellar-sdk";
import { computeEntryAuthDigest, signAuthEntryWithSigners } from "smart-account-kit";
import { SyntheticAuthenticator } from "../../auth-service/test/authenticator";
import { ORIGIN } from "../../auth-service/test/harness";
import { deploymentFor, ownerSigner, verifyOwnerAuthorization } from "../src/owner";
import { AccountError, credentialsOf, type PasskeyOwner, TESTNET } from "../src/protocol";
import { signEntry } from "../src/sign";

const contract = StrKey.encodeContract(new Uint8Array(32).fill(7));
const asset = StrKey.encodeContract(new Uint8Array(32).fill(8));
const until = 5_000_100;

/** A device with one passkey, and the company that passkey made. */
async function company(ruleId = 0) {
  const device = new SyntheticAuthenticator();
  await device.register({ challenge: "AAAA" } as Parameters<typeof device.register>[0]);
  const { x, y, id: credentialId } = device.keys.get(device.chosen)!;
  const publicKey = Buffer.concat([Buffer.of(4), x, y]).toString("base64url");
  const { address } = deploymentFor({ credentialId, publicKey });
  const owner: PasskeyOwner = { credentialId, publicKey, ruleId, address };
  return { device, owner };
}
const call = (
  to: string,
  name: string,
  args: xdr.ScVal[],
  inside: xdr.SorobanAuthorizedInvocation[] = [],
) =>
  new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({
        contractAddress: Address.fromString(to).toScAddress(),
        functionName: name,
        args,
      }),
    ),
    subInvocations: inside,
  });
const pickup = () => call(contract, "pickup", [xdr.ScVal.scvBytes(new Uint8Array(32).fill(3))]);
const open = (from: string) =>
  call(
    contract,
    "open",
    [xdr.ScVal.scvU32(1)],
    [
      call(asset, "transfer", [
        Address.fromString(from).toScVal(),
        Address.fromString(contract).toScVal(),
        nativeToScVal(50n, { type: "i128" }),
      ]),
    ],
  );
function entryFor(address: string, rootInvocation: xdr.SorobanAuthorizedInvocation, version: 1 | 2 = 2) {
  const identity = new xdr.SorobanAddressCredentials({
    address: Address.fromString(address).toScAddress(),
    nonce: 77n,
    signatureExpirationLedger: 0,
    signature: xdr.ScVal.scvVoid(),
  });
  return new xdr.SorobanAuthorizationEntry({
    rootInvocation,
    credentials:
      version === 2
        ? xdr.SorobanCredentials.sorobanCredentialsAddressV2(identity)
        : xdr.SorobanCredentials.sorobanCredentialsAddress(identity),
  }).toXdr("base64");
}
const read = (entry: string) => xdr.SorobanAuthorizationEntry.fromXdr(entry, "base64");
function rulesIn(entry: string) {
  const { signature } = credentialsOf(read(entry));
  if (signature.type !== "scvMap") throw Error("Not signed");
  const rules = signature.map?.[0]?.val;
  return rules?.type === "scvVec"
    ? rules.vec?.map((id) => (id.type === "scvU32" ? id.u32 : null))
    : null;
}
const code = (work: Promise<unknown>) =>
  work.then(
    () => "signed",
    (error) => (error instanceof AccountError ? error.code : error),
  );

test("one approval signs the whole call, with one rule for each call inside it", async () => {
  for (const ruleId of [0, 1]) {
    const { device, owner } = await company(ruleId);
    const asked: unknown[] = [];
    const passkeys = {
      ...device,
      assert: (options: Parameters<typeof device.assert>[0]) => {
        asked.push(options);
        return device.assert(options);
      },
    };
    const lock = entryFor(owner.address, open(owner.address));
    const signed = await signEntry(lock, until, owner, { origin: ORIGIN, passkeys });
    expect(rulesIn(signed)).toEqual([ruleId, ruleId]);
    expect(read(signed).rootInvocation.toXdr("base64")).toBe(read(lock).rootInvocation.toXdr("base64"));
    expect(credentialsOf(read(signed)).signatureExpirationLedger).toBe(until);
    expect(asked).toHaveLength(1);
    const { authDigest } = computeEntryAuthDigest(
      TESTNET.networkPassphrase,
      lock,
      until,
      [ruleId, ruleId],
      "preimage-v1",
    );
    expect(asked[0]).toMatchObject({
      rpId: "localhost",
      userVerification: "required",
      challenge: authDigest.toString("base64url"),
      allowCredentials: [{ type: "public-key", id: owner.credentialId }],
    });
    const taken = await signEntry(entryFor(owner.address, pickup()), until, owner, {
      origin: ORIGIN,
      passkeys,
    });
    expect(rulesIn(taken)).toEqual([ruleId]);
  }
});

test("the signature always has the small half that Stellar takes", async () => {
  const { device, owner } = await company();
  const entry = entryFor(owner.address, pickup());
  const half = BigInt("0x7fffffff800000007fffffffffffffffde737d56d38bcf4279dce5617e3192a8");
  // About half of a device's signatures come with the large half.
  for (let n = 0; n < 24; n++) {
    const signed = credentialsOf(
      read(await signEntry(entry, until, owner, { origin: ORIGIN, passkeys: device })),
    );
    if (signed.signature.type !== "scvMap") throw Error("Not signed");
    const signers = signed.signature.map?.[1]?.val;
    const proof = signers?.type === "scvMap" ? signers.map?.[0]?.val : undefined;
    if (proof?.type !== "scvBytes") throw Error("Not signed");
    const parts = xdr.ScVal.fromXdr(proof.bytes.toBytes());
    const raw = parts.type === "scvMap" ? parts.map?.[2]?.val : undefined;
    if (raw?.type !== "scvBytes") throw Error("Not signed");
    const bytes = Buffer.from(raw.bytes.toBytes());
    expect(bytes).toHaveLength(64);
    expect(BigInt(`0x${bytes.subarray(32).toString("hex")}`)).toBeLessThanOrEqual(half);
  }
});

test("a closed prompt, another passkey, or a device at another site signs nothing", async () => {
  const { device, owner } = await company();
  const entry = entryFor(owner.address, pickup());
  const sign = () => code(signEntry(entry, until, owner, { origin: ORIGIN, passkeys: device }));
  expect(await sign()).toBe("signed");
  device.cancel = true;
  expect(await sign()).toBe("CANCELLED");
  device.cancel = false;
  // The person was not checked.
  device.flags = 1;
  expect(await sign()).toBe("ORIGIN");
  device.flags = 5;
  device.origin = "https://steed.example";
  expect(await sign()).toBe("ORIGIN");
  device.origin = ORIGIN;
  device.supported = () => false;
  expect(await sign()).toBe("UNSUPPORTED");
  device.supported = () => true;
  const other = await company();
  const swapped = { ...device, assert: () => other.device.assert({ challenge: "AAAA" }) };
  expect(await code(signEntry(entry, until, owner, { origin: ORIGIN, passkeys: swapped }))).toBe(
    "SIGN_IN",
  );
  // The right name, and a signature by another key.
  const forged = {
    ...device,
    assert: async (options: Parameters<typeof device.assert>[0]) => ({
      ...(await other.device.assert({ ...options, allowCredentials: undefined })),
      id: owner.credentialId,
      rawId: owner.credentialId,
    }),
  };
  expect(await code(signEntry(entry, until, owner, { origin: ORIGIN, passkeys: forged }))).toBe(
    "INVALID",
  );
});

test("it signs for its own company alone, only the entry that names it, and never a change of the account", async () => {
  const { device, owner } = await company();
  const { owner: other } = await company();
  let prompts = 0;
  const passkeys = {
    ...device,
    assert: (options: Parameters<typeof device.assert>[0]) => {
      prompts++;
      return device.assert(options);
    },
  };
  const sign = (entry: string) => code(signEntry(entry, until, owner, { origin: ORIGIN, passkeys }));
  expect(await sign(entryFor(other.address, pickup()))).toBe("SCOPE");
  expect(await sign(entryFor(owner.address, pickup(), 1))).toBe("SCOPE");
  for (const change of ["add_context_rule", "upgrade", "execute"]) {
    expect(await sign(entryFor(owner.address, call(owner.address, change, [])))).toBe("SCOPE");
    expect(
      await sign(entryFor(owner.address, call(contract, "open", [], [call(owner.address, change, [])]))),
    ).toBe("SCOPE");
  }
  expect(await sign("AAAA")).toBe("SCOPE");
  // The device was never asked for any of them.
  expect(prompts).toBe(0);
});

test("a list of rules that does not fit the call is refused", async () => {
  const { device, owner } = await company();
  const kept = await signEntry(entryFor(owner.address, pickup()), until, owner, {
    origin: ORIGIN,
    passkeys: device,
  });
  await verifyOwnerAuthorization(read(kept), owner, ORIGIN);
  const signedWith = async (entry: string, contextRuleIds: number[]) => {
    // A true signature over exactly these rules, so only their number can be wrong.
    let proof = "";
    await signAuthEntryWithSigners(
      entry,
      [
        {
          signer: ownerSigner(owner),
          async signAuthDigest(digest) {
            proof = digest.toString("base64url");
            return Buffer.alloc(1);
          },
        },
      ],
      {
        networkPassphrase: TESTNET.networkPassphrase,
        expiration: until,
        contextRuleIds,
        authDigestScheme: "preimage-v1",
      },
    );
    const { response } = await device.assert({ challenge: proof });
    const { packed } = await import("../src/sign");
    return signAuthEntryWithSigners(
      entry,
      [{ signer: ownerSigner(owner), signAuthDigest: () => packed(response) }],
      {
        networkPassphrase: TESTNET.networkPassphrase,
        expiration: until,
        contextRuleIds,
        authDigestScheme: "preimage-v1",
      },
    );
  };
  const lock = entryFor(owner.address, open(owner.address));
  const take = entryFor(owner.address, pickup());
  const check = async (entry: string, rules: number[]) =>
    code(verifyOwnerAuthorization(read(await signedWith(entry, rules)), owner, ORIGIN));
  expect(await check(lock, [0, 0])).toBe("signed");
  expect(await check(take, [0])).toBe("signed");
  for (const rules of [[0], [0, 0, 0], [0, 1], [1, 1]]) expect(await check(lock, rules)).toBe("SCOPE");
  for (const rules of [[0, 0], [1]]) expect(await check(take, rules)).toBe("SCOPE");
});
