import type { AuthenticationResponseJSON } from "@simplewebauthn/browser";
import { Address, xdr } from "@stellar/stellar-sdk";
import { Buffer } from "buffer";
import { signAuthEntryWithSigners } from "smart-account-kit";
import { compact, ownerSigner, rulesFor, verifyOwnerAuthorization } from "./owner";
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

export { type BrowserPasskeys, browserPasskeys, compact };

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
  extensions?: AuthenticationExtensionsClientInputs,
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
      ...(extensions && { extensions }),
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
 * Asks the device once for a signature over 32 bytes and for its secret answer to 32 other bytes (WebAuthn's PRF
 * extension). The answer is the same each time on this device, and only a new prompt gives it. secret: 64 hex digits,
 * or null where the device or the browser has none. away: the passkey is on another device or on a security key.
 * Never use it for a prompt whose answer goes to Stellar or to a server.
 */
export async function askSecret(
  input: Uint8Array,
  owner: Pick<PasskeyOwner, "credentialId">,
  {
    challenge = crypto.getRandomValues(new Uint8Array(32)),
    ...at
  }: { origin: string; passkeys?: BrowserPasskeys; challenge?: Uint8Array },
) {
  const extensions = { prf: { eval: { first: Uint8Array.from(input) } } };
  const result = await askPasskey(challenge, owner, at, extensions);
  const { prf } = result.clientExtensionResults as { prf?: { results?: { first?: BufferSource } } };
  const first = prf?.results?.first;
  // The secret leaves this function in one value only.
  result.clientExtensionResults = {};
  const bytes =
    first instanceof ArrayBuffer
      ? new Uint8Array(first)
      : first && new Uint8Array(first.buffer, first.byteOffset, first.byteLength);
  const { authenticatorData, clientDataJSON, signature } = result.response;
  return {
    secret: bytes?.length === 32 ? Buffer.from(bytes).toString("hex") : null,
    away: result.authenticatorAttachment === "cross-platform",
    said: {
      authenticatorData,
      clientDataJSON,
      signature: compact(Uint8Array.from(Buffer.from(signature, "base64"))),
    },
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
