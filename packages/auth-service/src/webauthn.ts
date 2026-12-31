import {
  type AuthenticationResponseJSON,
  generateAuthenticationOptions,
  generateRegistrationOptions,
  type RegistrationResponseJSON,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from "@simplewebauthn/server";
import { convertCOSEtoPKCS } from "@simplewebauthn/server/helpers";
import {
  AccountError,
  loginChallenge,
  type OwnerRole,
  relyingParty,
  requireAccount,
} from "@steed/accounts/protocol";
import type { Ceremony, ChallengeResponse } from "@steed/accounts/wire";
import type { Candidate, Challenge } from "./store";

const timeout = 120_000;

export async function issueChallenge(
  ceremony: Ceremony,
  origin: string,
  now: number,
  enrolled: string[] = [],
): Promise<{ stored: Challenge; response: ChallengeResponse }> {
  const { rpId, rpName } = relyingParty(origin);
  const base = { challengeId: crypto.randomUUID(), expires: now + timeout / 1000 };
  const { purpose } = ceremony;
  if (purpose === "external" || purpose === "remove") {
    const nonce = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
    return {
      stored: { ...ceremony, ...base, nonce },
      response: purpose === "remove" ? { ...base, purpose } : { ...base, purpose, nonce },
    };
  }
  const authentication = await generateAuthenticationOptions({
    rpID: rpId,
    userVerification: "required",
    timeout,
  });
  if (purpose === "login") {
    // Never enumerate credentials for an unauthenticated address lookup.
    return {
      stored: { ...ceremony, ...base, nonce: authentication.challenge },
      response: { ...base, purpose, authentication },
    };
  }
  // The device lists its passkeys by this name. The company has none yet, so it says when the passkey was made.
  const made = new Date(now * 1000).toUTCString().slice(5, 22);
  const registration = await generateRegistrationOptions({
    rpName,
    rpID: rpId,
    userName: `Steed ${purpose === "create" ? "company" : purpose}, ${made} UTC`,
    supportedAlgorithmIDs: [-7],
    timeout,
    attestationType: "none",
    authenticatorSelection: { residentKey: "required", userVerification: "required" },
    excludeCredentials: enrolled.map((id) => ({ id })),
  });
  return {
    stored: {
      ...ceremony,
      ...base,
      nonce: registration.challenge,
      possession: authentication.challenge,
    },
    response: { ...base, purpose, registration, possession: authentication },
  };
}

function validateClient(
  response: AuthenticationResponseJSON | RegistrationResponseJSON,
  origin: string,
) {
  const raw = Buffer.from(response.id, "base64url");
  requireAccount(
    response.type === "public-key" &&
      raw.length > 0 &&
      raw.length <= 191 &&
      response.id === response.rawId &&
      response.id === raw.toString("base64url"),
  );
  const data = JSON.parse(Buffer.from(response.response.clientDataJSON, "base64url").toString("utf8"));
  requireAccount(
    data?.origin === origin && (data.crossOrigin === undefined || data.crossOrigin === false),
    "ORIGIN",
  );
}

export async function authenticate(
  candidate: Candidate,
  response: AuthenticationResponseJSON,
  nonce: string,
  origin: string,
) {
  try {
    validateClient(response, origin);
    requireAccount(response.id === candidate.credentialId, "SIGN_IN");
    const result = await verifyAuthenticationResponse({
      response,
      expectedChallenge: loginChallenge(origin, nonce),
      expectedOrigin: origin,
      expectedRPID: relyingParty(origin).rpId,
      requireUserVerification: true,
      credential: {
        id: candidate.credentialId,
        publicKey: Uint8Array.from(Buffer.from(candidate.cose, "base64url")),
        counter: candidate.counter,
      },
    });
    requireAccount(result.verified && result.authenticationInfo.userVerified, "SIGN_IN");
    return result.authenticationInfo.newCounter;
  } catch (e) {
    if (e instanceof AccountError) throw e;
    throw new AccountError("SIGN_IN");
  }
}

export async function verifyCandidate(
  origin: string,
  challenge: Challenge,
  registration: RegistrationResponseJSON,
  possession: AuthenticationResponseJSON,
  role: OwnerRole,
): Promise<Candidate> {
  try {
    validateClient(registration, origin);
    const result = await verifyRegistrationResponse({
      response: registration,
      expectedChallenge: challenge.nonce,
      expectedOrigin: origin,
      expectedRPID: relyingParty(origin).rpId,
      requireUserVerification: true,
      requireUserPresence: true,
      supportedAlgorithmIDs: [-7],
    });
    requireAccount(result.verified && result.registrationInfo.userVerified && challenge.possession);
    const { credential } = result.registrationInfo;
    const key = convertCOSEtoPKCS(credential.publicKey);
    requireAccount(credential.id === registration.id && key.length === 65 && key[0] === 4);
    const candidate: Candidate = {
      credentialId: credential.id,
      publicKey: Buffer.from(key).toString("base64url"),
      cose: Buffer.from(credential.publicKey).toString("base64url"),
      counter: credential.counter,
      role,
    };
    // A "none" attestation carries no independent proof of key possession.
    candidate.counter = await authenticate(candidate, possession, challenge.possession, origin);
    return candidate;
  } catch (e) {
    if (e instanceof AccountError) throw e;
    throw new AccountError("INVALID");
  }
}
