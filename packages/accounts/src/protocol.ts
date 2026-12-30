import {
  Address,
  buildAuthorizationEntryPreimage,
  hash,
  Keypair,
  Networks,
  nativeToScVal,
  StrKey,
  xdr,
} from "@stellar/stellar-sdk";

// The Smart Account Kit 0.11.1 v0.8.0 deployment uses the existing WebAuthn verifier.
// https://github.com/stellar/smart-account-kit/tree/main/docs
export const TESTNET = {
  networkPassphrase: Networks.TESTNET,
  rpcUrl: "https://soroban-testnet.stellar.org",
  accountWasmHash: "c514d35ea67eaea9bfc1fb3327854c0c06111bc1ddebd4fe217c504c1004b9e1",
  webauthnVerifierAddress: "CC7EKIHQP3TN4CARQDND6CEOY2UXLWWC2X5GHTD5NLAT7BG5GPZIOM3F",
  verifierWasmHash: "e63a030d0f1a1481e36059a4837c433083b33e704c1f9625b7314795b6d72b76",
  deployer: "GAAH4OT36RRCCAGKARGPN2HLHT2NOBVFHO4GUHA6CF7UKQ4MMV24WQ4N",
} as const;

export const OWNER_WARNING =
  "Either passkey can control this entire Testnet account. Use another authenticator or security key. A synced copy cannot serve as an independent backup. Losing both keys locks you out.";
export const OWNER_RULE_NAME = "Steed owner";
export const MAX_AUTH_LEDGERS = 60;
export const PROBLEMS = {
  UNSUPPORTED: "This browser cannot use passkeys. Continue as a guest or connect a wallet.",
  ORIGIN: "Return to the original Steed address for this passkey.",
  CANCELLED: "Approval cancelled. Your existing access is unchanged.",
  WALLET_UNAVAILABLE: "Open the Varial extension, formerly Freighter, or continue as a guest.",
  WRONG_NETWORK: "Switch your wallet to Stellar Testnet and try again.",
  ACCOUNT_CHANGED: "The active wallet changed. Reconnect before approving anything.",
  SIGN_IN: "Sign in again with an active owner credential.",
  WRONG_OWNER: "Steed answered with an account that this passkey does not own. Do not send it anything.",
  SCOPE: "The request differs from the approved Testnet action.",
  EXPIRED: "This request expired. Start a fresh request.",
  REVOKED: "That owner credential is no longer active.",
  DUPLICATE: "Choose a different authenticator for a second owner passkey.",
  LAST_OWNER: "Keep an independently verified owner before removing an old passkey.",
  CONFIRM_OWNER: "Confirm that the new passkey will have full owner authority.",
  INVALID: "Steed could not verify this request. Try again from the account screen.",
  DISABLED: "Testnet sponsorship is unavailable. You can continue as a guest.",
  PENDING: "This change isn’t confirmed. Check again in two minutes before trying a new change.",
  UNSUBMITTED:
    "The passkey request expired before submission. Review your passkeys before trying again.",
  UNAVAILABLE: "Account verification is unavailable. Try again or continue as a guest.",
  BUSY: "Steed is busy with another account action. Nothing was sent. Try again in a minute.",
} as const;
export type AccountErrorCode = keyof typeof PROBLEMS;
export class AccountError extends Error {
  constructor(public readonly code: AccountErrorCode) {
    super(PROBLEMS[code]);
    this.name = "AccountError";
  }
}

export function requireAccount(value: unknown, code: AccountErrorCode = "INVALID"): asserts value {
  if (!value) throw new AccountError(code);
}

/** What went wrong while a device or a wallet was asked, as one of Steed's own codes. */
export function accountError(error: unknown): AccountError {
  if (error instanceof AccountError) return error;
  if (error instanceof Error && error.cause instanceof DOMException) return accountError(error.cause);
  if (
    error instanceof Error &&
    (error.name === "NotAllowedError" ||
      error.name === "AbortError" ||
      (error instanceof DOMException && error.name === "TimeoutError") ||
      ("code" in error && String(error.code) === "ERROR_CEREMONY_ABORTED"))
  )
    return new AccountError("CANCELLED");
  if (error instanceof Error && error.name === "InvalidStateError") return new AccountError("DUPLICATE");
  if (error instanceof Error && error.name === "SecurityError") return new AccountError("ORIGIN");
  return new AccountError("UNAVAILABLE");
}

/** Configure a single RP host per deployment. The origin is never derived from request headers. */
export function relyingParty(origin: string) {
  const parsed = new URL(origin);
  requireAccount(parsed.origin === origin && !parsed.username && !parsed.password, "ORIGIN");
  const local = parsed.protocol === "http:" && parsed.hostname === "localhost";
  const secure =
    parsed.protocol === "https:" &&
    parsed.hostname.split(".").length >= 2 &&
    !["vercel.app", "onrender.com"].includes(parsed.hostname);
  requireAccount(local || secure, "ORIGIN");
  return { rpId: parsed.hostname, rpName: "Steed", allowedOrigins: [origin] };
}

export type OwnerRole = "primary" | "backup" | "replacement";
export type OwnerSummary = { ruleId: number; role: OwnerRole; verified: boolean };
export type Account = {
  mode: "passkey" | "external";
  address: string;
  ruleId?: number;
  owners: OwnerSummary[];
};
export type Session = {
  workspaceId: string;
  principalId: string | null;
  csrfToken: string;
  expiresAt: number;
};
export type Enrollment = {
  credentialId: string;
  publicKey: string; // base64url of the uncompressed P-256 point
};
export type Birth = {
  creationTransactionHash: string;
  creationLedger: number;
  birthConstructorArgsHash: string;
};
/** The passkey that signs for an account, and the account's own rule for it. All of it is public. */
export type PasskeyOwner = Enrollment & { address: string; ruleId: number };
export type VerifiedOwner = PasskeyOwner & Birth;
export type AccountResult = {
  account: Account;
  session: Session;
  binding?: VerifiedOwner;
};
export type Capabilities = { passkey: boolean; sponsorship: boolean; external: boolean; origin: string };
export type ApprovalIntent = { core: string; owner: string; mandateHash: string; expires: number };
export type RevocationIntent = { core: string; owner: string; id: string };
export type RelayPayload = { func: string; auth: [string] };

export function walletMessage(origin: string, address: string, challenge: string, expires: number) {
  return [
    "Sign in to Steed on Stellar Testnet",
    "This message grants no transfer authority.",
    "Origin " + origin,
    "Account " + address,
    "Challenge " + challenge,
    "Expires " + new Date(expires * 1000).toISOString(),
  ].join("\n");
}

/**
 * What a passkey signs to sign in, in place of the challenge the server sent. The account's money is moved by a
 * signature over a hash too, so a server that sent the hash of a transfer as its challenge would have got that
 * transfer signed. No hash of a transfer starts from these words.
 */
export function loginChallenge(origin: string, challenge: string) {
  const bytes = hash(new TextEncoder().encode(`steed/passkey/login/1\n${origin}\n${challenge}`));
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

export function hostInvocation(address: string, method: string, args: xdr.ScVal[]) {
  return xdr.HostFunction.hostFunctionTypeInvokeContract(
    new xdr.InvokeContractArgs({
      contractAddress: Address.fromString(address).toScAddress(),
      functionName: method,
      args,
    }),
  );
}

export function approvalCall(intent: ApprovalIntent, now = Math.floor(Date.now() / 1000)) {
  requireAccount(
    StrKey.isValidContract(intent.core) &&
      (StrKey.isValidContract(intent.owner) || StrKey.isValidEd25519PublicKey(intent.owner)) &&
      /^[0-9a-f]{64}$/.test(intent.mandateHash),
    "SCOPE",
  );
  requireAccount(
    Number.isSafeInteger(intent.expires) && intent.expires > now && intent.expires <= now + 900,
    "EXPIRED",
  );
  return hostInvocation(intent.core, "approve", [
    Address.fromString(intent.owner).toScVal(),
    xdr.ScVal.scvBytes(xdr.decodeBytes(intent.mandateHash, "hex")),
    nativeToScVal(BigInt(intent.expires), { type: "u64" }),
  ]);
}

function invocationFor(func: xdr.HostFunction) {
  const fn =
    func.type === "hostFunctionTypeInvokeContract"
      ? xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(func.invokeContract)
      : func.type === "hostFunctionTypeCreateContractV2"
        ? xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeCreateContractV2HostFn(
            func.createContractV2,
          )
        : undefined;
  requireAccount(fn, "SCOPE");
  return new xdr.SorobanAuthorizedInvocation({ function: fn, subInvocations: [] });
}

export function revocationCall(intent: RevocationIntent) {
  requireAccount(
    StrKey.isValidContract(intent.core) &&
      (StrKey.isValidContract(intent.owner) || StrKey.isValidEd25519PublicKey(intent.owner)) &&
      /^[0-9a-f]{64}$/.test(intent.id),
    "SCOPE",
  );
  return hostInvocation(intent.core, "revoke", [xdr.ScVal.scvBytes(xdr.decodeBytes(intent.id, "hex"))]);
}

/** Construct one local call from explicit terms. No server-provided envelope is accepted. */
export function unsignedApproval(intent: ApprovalIntent, currentLedger: number) {
  return unsigned(approvalCall(intent), intent.owner, currentLedger);
}

export function unsignedRevocation(intent: RevocationIntent, currentLedger: number) {
  return unsigned(revocationCall(intent), intent.owner, currentLedger);
}

function unsigned(func: xdr.HostFunction, owner: string, currentLedger: number) {
  requireAccount(Number.isSafeInteger(currentLedger) && currentLedger > 0, "EXPIRED");
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  const nonce = new DataView(bytes.buffer).getBigInt64(0);
  const identity = new xdr.SorobanAddressCredentials({
    address: Address.fromString(owner).toScAddress(),
    nonce,
    signatureExpirationLedger: currentLedger + MAX_AUTH_LEDGERS,
    signature: xdr.ScVal.scvVoid(),
  });
  // Classic signers use V1. Contract signers use the address-bound V2 preimage.
  const entry = new xdr.SorobanAuthorizationEntry({
    rootInvocation: invocationFor(func),
    credentials: StrKey.isValidContract(owner)
      ? xdr.SorobanCredentials.sorobanCredentialsAddressV2(identity)
      : xdr.SorobanCredentials.sorobanCredentialsAddress(identity),
  });
  return { func, entry };
}

export function credentialsOf(entry: xdr.SorobanAuthorizationEntry) {
  const creds = entry.credentials;
  if (creds.type === "sorobanCredentialsAddress") return creds.address;
  if (creds.type === "sorobanCredentialsAddressV2") return creds.addressV2;
  throw new AccountError("SCOPE");
}

function assertClassicSignature(entry: xdr.SorobanAuthorizationEntry, owner: string) {
  const { signature, signatureExpirationLedger } = credentialsOf(entry);
  requireAccount(signature.type === "scvVec" && signature.vec?.length === 1, "SCOPE");
  const item = signature.vec[0];
  requireAccount(item?.type === "scvMap" && item.map?.length === 2, "SCOPE");
  const [key, sig] = item.map;
  requireAccount(
    key?.key.type === "scvSymbol" &&
      key.key.sym.toString() === "public_key" &&
      key.val.type === "scvBytes" &&
      StrKey.encodeEd25519PublicKey(key.val.bytes.toBytes()) === owner &&
      sig?.key.type === "scvSymbol" &&
      sig.key.sym.toString() === "signature" &&
      sig.val.type === "scvBytes",
    "SCOPE",
  );
  const preimage = buildAuthorizationEntryPreimage(entry, signatureExpirationLedger, Networks.TESTNET);
  requireAccount(
    Keypair.fromPublicKey(owner).verify(hash(preimage.toXdr()), sig.val.bytes.toBytes()),
    "SCOPE",
  );
}

/** Check full XDR equality and signer scope before simulation. Only Soroban can settle the call. */
export function assertAuthorizedCall(
  func: xdr.HostFunction,
  owner: string,
  payload: RelayPayload,
  currentLedger: number,
  maxAge = MAX_AUTH_LEDGERS,
) {
  requireAccount(
    Number.isSafeInteger(currentLedger) &&
      currentLedger > 0 &&
      payload.func === func.toXdr("base64") &&
      payload.auth.length === 1 &&
      payload.auth[0].length < 16384,
    "SCOPE",
  );
  const entry = xdr.SorobanAuthorizationEntry.fromXdr(payload.auth[0], "base64");
  requireAccount(
    entry.toXdr("base64") === payload.auth[0] &&
      entry.rootInvocation.toXdr("base64") === invocationFor(func).toXdr("base64"),
    "SCOPE",
  );
  const creds = credentialsOf(entry);
  requireAccount(Address.fromScAddress(creds.address).toString() === owner, "SCOPE");
  requireAccount(
    creds.signatureExpirationLedger > currentLedger &&
      creds.signatureExpirationLedger <= currentLedger + maxAge,
    "EXPIRED",
  );
  if (StrKey.isValidEd25519PublicKey(owner)) {
    requireAccount(entry.credentials.type === "sorobanCredentialsAddress", "SCOPE");
    assertClassicSignature(entry, owner);
  } else {
    requireAccount(
      entry.credentials.type === "sorobanCredentialsAddressV2" &&
        creds.signature.type === "scvMap" &&
        creds.signature.map?.length === 2,
      "SCOPE",
    );
  }
  return entry;
}

export function assertRevocation(
  intent: RevocationIntent,
  payload: RelayPayload,
  currentLedger: number,
) {
  return assertAuthorizedCall(revocationCall(intent), intent.owner, payload, currentLedger);
}

export function assertApproval(intent: ApprovalIntent, payload: RelayPayload, currentLedger: number) {
  return assertAuthorizedCall(approvalCall(intent), intent.owner, payload, currentLedger);
}
