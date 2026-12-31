import { expect, test } from "bun:test";
import { createSteedAccounts, PROBLEMS, TESTNET } from "@steed/accounts";
import { AccountError, loginChallenge } from "@steed/accounts/protocol";
import { signEntry } from "@steed/accounts/sign";
import type { ChallengeResponse } from "@steed/accounts/wire";
import { Address, nativeToScVal, StrKey, xdr } from "@stellar/stellar-sdk";
import { computeEntryAuthDigest } from "smart-account-kit";
import { issueChallenge } from "../src/webauthn";
import { SyntheticAuthenticator } from "./authenticator";
import { authHarness, ORIGIN } from "./harness";
import { simulatedRpc } from "./simulated-rpc";

const until = 4_500_060;
const url64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");
const code = (work: Promise<unknown>) =>
  work.then(
    () => "taken",
    (error) => (error instanceof AccountError ? error.code : error),
  );

/** What a thief would like signed: all of the company's money, to the thief. */
function theft(from: string) {
  const asset = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
  return new xdr.SorobanAuthorizationEntry({
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        new xdr.InvokeContractArgs({
          contractAddress: Address.fromString(asset).toScAddress(),
          functionName: "transfer",
          args: [
            Address.fromString(from).toScVal(),
            Address.fromString(StrKey.encodeContract(new Uint8Array(32).fill(9))).toScVal(),
            nativeToScVal(10_000n * 10_000_000n, { type: "i128" }),
          ],
        }),
      ),
      subInvocations: [],
    }),
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddressV2(
      new xdr.SorobanAddressCredentials({
        address: Address.fromString(from).toScAddress(),
        nonce: 5n,
        signatureExpirationLedger: 0,
        signature: xdr.ScVal.scvVoid(),
      }),
    ),
  });
}

test.serial("a server that sends money as its challenge gets no signature for it", async () => {
  const rpc = simulatedRpc();
  try {
    const { profile } = authHarness({ sponsor: rpc.sponsor });
    const session = profile();
    const keys = new SyntheticAuthenticator();
    let lie: ((challenge: ChallengeResponse) => void) | null = null;
    const got: Awaited<ReturnType<typeof keys.assert>>[] = [];
    const asked: string[] = [];
    const controller = createSteedAccounts({
      origin: ORIGIN,
      passkeys: {
        ...keys,
        assert: async (options) => {
          asked.push(options.challenge);
          const answer = await keys.assert(options);
          got.push(answer);
          return answer;
        },
        register: async (options) => {
          const made = await keys.register(options);
          Object.assign(keys, { chosen: made.id });
          return made;
        },
      },
      fetch: async (url, init) => {
        const response = await session.fetch(url, init);
        if (!lie || !url.endsWith("/auth/challenges")) return response;
        const body = (await response.json()) as ChallengeResponse;
        lie(body);
        return Response.json(body);
      },
    });
    const { address } = await controller.createPasskey();
    const owner = {
      address,
      ruleId: 0,
      credentialId: keys.chosen,
      publicKey: url64(
        Buffer.concat([Buffer.of(4), keys.keys.get(keys.chosen)!.x, keys.keys.get(keys.chosen)!.y]),
      ),
    };
    const entry = theft(address);
    const { authDigest } = computeEntryAuthDigest(
      TESTNET.networkPassphrase,
      entry,
      until,
      [0],
      "preimage-v1",
    );
    /** Puts what the device answered into the entry, as the thief would. */
    const steal = (answer: (typeof got)[number]) =>
      code(
        signEntry(entry.toXdr("base64"), until, owner, {
          origin: ORIGIN,
          passkeys: { ...keys, assert: async () => answer },
        }),
      );
    // The device does sign the theft when it is given the digest itself, so this test can fail.
    expect(await steal(await keys.assert({ challenge: url64(authDigest) }))).toBe("taken");

    // At a sign-in.
    lie = (body) => {
      if (body.purpose === "login") body.authentication.challenge = url64(authDigest);
    };
    got.length = asked.length = 0;
    await expect(controller.signIn()).rejects.toThrow(PROBLEMS.SIGN_IN);
    expect(asked).toEqual([loginChallenge(ORIGIN, url64(authDigest))]);
    expect(asked[0]).not.toBe(url64(authDigest));
    expect(await steal(got[0]!)).toBe("SCOPE");

    // At the check of a new passkey.
    lie = (body) => {
      if (body.purpose === "create") body.possession.challenge = url64(authDigest);
    };
    got.length = asked.length = 0;
    await controller.disconnect().catch(() => {});
    await expect(controller.createPasskey()).rejects.toThrow(PROBLEMS.SIGN_IN);
    expect(asked).toEqual([loginChallenge(ORIGIN, url64(authDigest))]);
    expect(await steal(got[0]!)).toBe("SIGN_IN");
    expect(rpc.txs.size).toBe(1);
  } finally {
    rpc.stop();
  }
});

test.serial(
  "the server takes only the bound challenge, for a sign-in and for a new passkey",
  async () => {
    const rpc = simulatedRpc();
    try {
      const { profile } = authHarness({ sponsor: rpc.sponsor });
      const keys = new SyntheticAuthenticator();
      const raw = new Map<string, string>();
      let old = false;
      const page = () => {
        const session = profile();
        return createSteedAccounts({
          origin: ORIGIN,
          // A tab from before the change signs what the server sent, as it is.
          passkeys: {
            supported: () => true,
            register: keys.register,
            assert: (options) =>
              keys.assert({
                ...options,
                challenge: (old && raw.get(options.challenge)) || options.challenge,
              }),
          },
          fetch: async (url, init) => {
            const response = await session.fetch(url, init);
            if (!url.endsWith("/auth/challenges")) return response;
            const body = (await response.json()) as ChallengeResponse;
            const sent =
              body.purpose === "login"
                ? body.authentication.challenge
                : "possession" in body
                  ? body.possession.challenge
                  : "";
            raw.set(loginChallenge(ORIGIN, sent), sent);
            return Response.json(body);
          },
        });
      };
      const { address } = await page().createPasskey();
      old = true;
      await expect(page().signIn()).rejects.toThrow(PROBLEMS.SIGN_IN);
      await expect(page().createPasskey()).rejects.toThrow(PROBLEMS.SIGN_IN);
      expect(rpc.txs.size).toBe(1);
      old = false;
      keys.chosen = [...keys.keys.keys()][0]!;
      expect((await page().signIn()).address).toBe(address);
    } finally {
      rpc.stop();
    }
  },
);

test("a challenge is bound to the site, and is never the bytes the server sent", () => {
  const sent = url64(crypto.getRandomValues(new Uint8Array(32)));
  const bound = loginChallenge(ORIGIN, sent);
  expect(bound).toMatch(/^[\w-]{43}$/);
  expect(bound).not.toBe(sent);
  expect(loginChallenge(ORIGIN, sent)).toBe(bound);
  expect(loginChallenge("https://steed.example", sent)).not.toBe(bound);
  expect(loginChallenge(ORIGIN, `${sent.slice(0, -1)}A`)).not.toBe(
    loginChallenge(ORIGIN, `${sent.slice(0, -1)}B`),
  );
  // Pinned: the page and the server must make the same one.
  expect(loginChallenge("https://steed.example", "AAAA")).toBe(
    url64(
      new Uint8Array(
        new Bun.CryptoHasher("sha256")
          .update("steed/passkey/login/1\nhttps://steed.example\nAAAA")
          .digest(),
      ),
    ),
  );
});

test("a passkey's own label says when it was made, for a person who reads it in the device's list", async () => {
  const label = async (ceremony: Parameters<typeof issueChallenge>[0]) => {
    const { response } = await issueChallenge(ceremony, ORIGIN, Date.UTC(2026, 11, 30, 14, 5) / 1000);
    if (!("registration" in response)) throw Error("no registration");
    return response.registration.user.name;
  };
  expect(await label({ purpose: "create" })).toBe("Steed company, 30 Dec 2026 14:05 UTC");
  expect(await label({ purpose: "backup", address: "C", ruleId: 0 })).toBe(
    "Steed backup, 30 Dec 2026 14:05 UTC",
  );
});
