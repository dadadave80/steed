import type { AuthenticationResponseJSON } from "@simplewebauthn/browser";
import { Address, xdr } from "@stellar/stellar-sdk";
import { Buffer } from "buffer";
import { signAuthEntryWithSigners } from "smart-account-kit";
import { ownerSigner, rulesFor, verifyOwnerAuthorization } from "./owner";
import { type BrowserPasskeys, browserPasskeys } from "./passkey";
import {
  AccountError,
  accountError,
  credentialsOf,
  type PasskeyOwner,
  relyingParty,
  requireAccount,
  TESTNET,
} from "./protocol";

export { type BrowserPasskeys, browserPasskeys };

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

/** What the account's own verifier reads: the device's answer as a map of three byte strings. */
export function packed({
  authenticatorData,
  clientDataJSON,
  signature,
}: AuthenticationResponseJSON["response"]): Buffer {
  const field = (name: string, bytes: Uint8Array) =>
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(name), val: xdr.ScVal.scvBytes(bytes) });
  const from = (text: string) => Uint8Array.from(Buffer.from(text, "base64"));
  return Buffer.from(
    xdr.ScVal.scvMap([
      field("authenticator_data", from(authenticatorData)),
      field("client_data", from(clientDataJSON)),
      field("signature", compact(from(signature))),
    ]).toXdr(),
  );
}

/** Asks the device once, for this company's passkey alone, to sign 32 bytes. */
export async function askPasskey(
  challenge: Uint8Array,
  { credentialId }: Pick<PasskeyOwner, "credentialId">,
  { origin, passkeys = browserPasskeys }: { origin: string; passkeys?: BrowserPasskeys },
): Promise<AuthenticationResponseJSON> {
  requireAccount(passkeys.supported(), "UNSUPPORTED");
  const result = await passkeys
    .assert({
      challenge: Buffer.from(challenge)
        .toString("base64")
        .replaceAll("+", "-")
        .replaceAll("/", "_")
        .replace(/=+$/, ""),
      rpId: relyingParty(origin).rpId,
      userVerification: "required",
      allowCredentials: [{ type: "public-key", id: credentialId }],
    })
    .catch((error: unknown) => {
      throw accountError(error);
    });
  requireAccount(result.id === credentialId && result.rawId === credentialId, "SIGN_IN");
  return result;
}

/** Asks the device to sign 32 bytes that no money hangs on, as for a report. The signature comes back as 64 bytes. */
export async function signChallenge(
  challenge: Uint8Array,
  owner: Pick<PasskeyOwner, "credentialId">,
  at: { origin: string; passkeys?: BrowserPasskeys },
) {
  const { authenticatorData, clientDataJSON, signature } = (await askPasskey(challenge, owner, at))
    .response;
  return {
    authenticatorData,
    clientDataJSON,
    signature: compact(Uint8Array.from(Buffer.from(signature, "base64"))),
  };
}

/**
 * Signs one authorization as a passkey's company, with one prompt, and gives it back good until that ledger. Both are
 * base64 XDR. It needs only the public binding: no session, no connection and no network. The caller has compared the
 * call with its own before this. What comes back is checked here as the ledger will check it.
 */
export async function signEntry(
  entry: string,
  until: number,
  owner: PasskeyOwner,
  at: { origin: string; passkeys?: BrowserPasskeys },
): Promise<string> {
  try {
    const parsed = xdr.SorobanAuthorizationEntry.fromXdr(entry, "base64");
    requireAccount(
      parsed.credentials.type === "sorobanCredentialsAddressV2" &&
        Address.fromScAddress(credentialsOf(parsed).address).toString() === owner.address,
      "SCOPE",
    );
    const signed = await signAuthEntryWithSigners(
      entry,
      [
        {
          signer: ownerSigner(owner),
          signAuthDigest: async (digest) => packed((await askPasskey(digest, owner, at)).response),
        },
      ],
      {
        networkPassphrase: TESTNET.networkPassphrase,
        expiration: until,
        contextRuleIds: rulesFor(parsed, owner.ruleId),
        authDigestScheme: "preimage-v1",
      },
    );
    await verifyOwnerAuthorization(
      xdr.SorobanAuthorizationEntry.fromXdr(signed, "base64"),
      owner,
      at.origin,
    );
    return signed;
  } catch (error) {
    // The kit's own refusals, as for a call that would change the account, are about what was asked.
    throw error instanceof AccountError ? error : new AccountError("SCOPE");
  }
}
