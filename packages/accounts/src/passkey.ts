import {
  type AuthenticationResponseJSON,
  browserSupportsWebAuthn,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
  type RegistrationResponseJSON,
  startAuthentication,
  startRegistration,
} from "@simplewebauthn/browser";
import type { contract, xdr } from "@stellar/stellar-sdk";
import { Buffer } from "buffer";
import {
  createDefaultContext,
  createWebAuthnSigner,
  MemoryStorage,
  SmartAccountKit,
} from "smart-account-kit";
import { compact, deploymentFor, verifyAssertion, verifyOwnerAuthorization } from "./owner";
import {
  AccountError,
  accountError,
  assertAuthorizedCall,
  type Enrollment,
  loginChallenge,
  MAX_AUTH_LEDGERS,
  OWNER_RULE_NAME,
  type RelayPayload,
  relyingParty,
  requireAccount,
  TESTNET,
  type VerifiedOwner,
} from "./protocol";
import type { ChallengeResponse, RelayRequest } from "./wire";

export type BrowserPasskeys = {
  supported(): boolean;
  register(optionsJSON: PublicKeyCredentialCreationOptionsJSON): Promise<RegistrationResponseJSON>;
  assert(optionsJSON: PublicKeyCredentialRequestOptionsJSON): Promise<AuthenticationResponseJSON>;
};

export const browserPasskeys: BrowserPasskeys = {
  supported: () => typeof window !== "undefined" && window.isSecureContext && browserSupportsWebAuthn(),
  register: (optionsJSON) => startRegistration({ optionsJSON }),
  assert: (optionsJSON) => startAuthentication({ optionsJSON }),
};

export type EnrollmentChallenge = Extract<ChallengeResponse, { registration: unknown }>;
export type EnrollmentStep = "verify-new" | "approve-add";
/** A new passkey, and the request for its account that Steed was too busy to send. */
export type UnsentPasskey = { made: Enrollment; payload: RelayPayload };
type Connected = { kit: SmartAccountKit; owner: VerifiedOwner };

/**
 * How often each browser has ended a request for a passkey with a secret answer. A plain refusal counts twice, and a
 * closed window once, because a browser can call its own refusal that. From two on, it is asked for a passkey alone.
 */
const refusals = new WeakMap<BrowserPasskeys, number>();

function url64(value: Uint8Array) {
  return Buffer.from(value)
    .toString("base64")
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

export class Passkeys {
  private connected?: Connected;

  constructor(
    private readonly origin: string,
    readonly browser: BrowserPasskeys,
    private readonly latest: () => Promise<number>,
  ) {}

  private createKit(storage: MemoryStorage, register?: () => Promise<RegistrationResponseJSON>) {
    return new SmartAccountKit({
      networkPassphrase: TESTNET.networkPassphrase,
      accountWasmHash: TESTNET.accountWasmHash,
      webauthnVerifierAddress: TESTNET.webauthnVerifierAddress,
      rpcUrl: TESTNET.rpcUrl,
      ...relyingParty(this.origin),
      indexerUrl: false,
      storage,
      signatureExpirationLedgers: MAX_AUTH_LEDGERS,
      webAuthn: {
        startRegistration: async () => {
          requireAccount(register, "SCOPE");
          return register();
        },
        startAuthentication: ({ optionsJSON }) =>
          this.authenticate(optionsJSON, optionsJSON.allowCredentials?.[0]?.id),
      },
    });
  }

  async authenticate(options: PublicKeyCredentialRequestOptionsJSON, id?: string) {
    requireAccount(this.browser.supported(), "UNSUPPORTED");
    requireAccount(
      options.rpId === relyingParty(this.origin).rpId && options.userVerification === "required",
      "ORIGIN",
    );
    const result = await this.browser.assert({
      ...options,
      allowCredentials: id ? [{ type: "public-key", id }] : undefined,
    });
    requireAccount(result.id && result.id === result.rawId && (!id || result.id === id), "SIGN_IN");
    return result;
  }

  /** Proves who holds the passkey. The device signs the bound challenge, never the server's own bytes. */
  prove(options: PublicKeyCredentialRequestOptionsJSON, id?: string) {
    const challenge = loginChallenge(this.origin, options.challenge);
    return this.authenticate({ ...options, challenge }, id);
  }

  /**
   * Checks here that the key a server names for an account is the one that has just answered. The account's address says
   * nothing of the key, so without this a server could name an account that somebody else's key opens. made: the
   * passkey as this browser's own registration returned it.
   */
  async verify(
    options: PublicKeyCredentialRequestOptionsJSON,
    { id, response }: AuthenticationResponseJSON,
    owner: Enrollment,
    made?: Enrollment,
  ) {
    const from = (text: string) => Uint8Array.from(Buffer.from(text, "base64"));
    const said = {
      authData: from(response.authenticatorData),
      clientData: from(response.clientDataJSON),
      signature: compact(from(response.signature)),
    };
    const challenge = loginChallenge(this.origin, options.challenge);
    try {
      requireAccount(owner.credentialId === id && (!made || owner.publicKey === made.publicKey));
      await verifyAssertion(said, challenge, owner.publicKey, this.origin);
    } catch {
      throw new AccountError("WRONG_OWNER");
    }
  }

  async connect(owner: VerifiedOwner) {
    // Only the signed-in credential is hydrated, after server verification.
    // The Kit independently checks immutable birth and the active signer on Stellar.
    const storage = new MemoryStorage();
    await storage.save({
      credentialId: owner.credentialId,
      publicKey: Buffer.from(owner.publicKey, "base64"),
      contractId: owner.address,
      contextRuleId: owner.ruleId,
      createdAt: Date.now(),
      deploymentStatus: "deployed",
      birthWasmHash: TESTNET.accountWasmHash,
      creationLedger: owner.creationLedger,
      creationTransactionHash: owner.creationTransactionHash,
      birthConstructorArgsHash: owner.birthConstructorArgsHash,
      isPrimary: owner.ruleId === 0,
      associationVerified: owner.ruleId !== 0,
    });
    const kit = this.createKit(storage);
    const linked = await kit.connectWallet({
      credentialId: owner.credentialId,
      contractId: owner.address,
    });
    requireAccount(
      linked?.credentialId === owner.credentialId && linked.contractId === owner.address,
      "SIGN_IN",
    );
    this.connected = { kit, owner };
  }

  get active() {
    requireAccount(this.connected, "SIGN_IN");
    return this.connected;
  }

  async disconnect() {
    const current = this.connected;
    this.connected = undefined;
    await current?.kit.disconnect();
  }

  /**
   * Asks for the new passkey, and for one that can give a secret answer later (WebAuthn's PRF extension). Some devices
   * give that only to a passkey that was made with it. Nothing is asked of the secret here, and none comes back.
   */
  private async enroll(options: PublicKeyCredentialCreationOptionsJSON) {
    const ended = refusals.get(this.browser) ?? 0;
    if (ended > 1) return this.browser.register(options);
    const extensions = { ...options.extensions, prf: {} };
    try {
      return await this.browser.register({ ...options, extensions });
    } catch (error) {
      const { code } = accountError(error);
      // A passkey that is there already, or a wrong web address, says nothing about the extension.
      if (code === "CANCELLED") refusals.set(this.browser, ended + 1);
      else if (code === "UNAVAILABLE") refusals.set(this.browser, 2);
      throw error;
    }
  }

  async register(
    challenge: EnrollmentChallenge,
    onStep?: (step: EnrollmentStep) => void,
  ): Promise<{ request: RelayRequest; made: Enrollment }> {
    requireAccount(this.browser.supported(), "UNSUPPORTED");
    const { registration: options } = challenge;
    requireAccount(
      options.rp.id === relyingParty(this.origin).rpId &&
        options.authenticatorSelection?.residentKey === "required" &&
        options.authenticatorSelection.userVerification === "required" &&
        options.pubKeyCredParams.length === 1 &&
        options.pubKeyCredParams[0]?.alg === -7,
      "ORIGIN",
    );
    let registration: RegistrationResponseJSON | undefined;
    const enrollmentKit = this.createKit(new MemoryStorage(), async () => {
      registration = await this.enroll(options);
      onStep?.("verify-new");
      return registration;
    });
    const challengeId = challenge.challengeId;
    if (challenge.purpose === "create") {
      const wallet = await enrollmentKit.createWallet("Steed", "Owner", {
        autoSubmit: false,
        autoFund: false,
        authenticatorSelection: { residentKey: "required" },
      });
      const { relayerPayload, credentialId } = wallet;
      const made = { credentialId, publicKey: url64(wallet.publicKey) };
      const { address, func } = deploymentFor(made);
      requireAccount(
        wallet.contractId === address &&
          relayerPayload?.func === func.toXdr("base64") &&
          relayerPayload.auth.length === 1 &&
          relayerPayload.auth[0],
        "SCOPE",
      );
      return {
        request: {
          challengeId,
          registration: wallet.rawResponse,
          possession: await this.prove(challenge.possession, credentialId),
          payload: { func: relayerPayload.func, auth: [relayerPayload.auth[0]] },
        },
        made,
      };
    }
    const { owner, kit } = this.active;
    const key = await enrollmentKit.credentials.create({
      appName: "Steed",
      nickname: "Independent owner",
    });
    requireAccount(
      registration &&
        owner.credentialId !== key.credentialId &&
        owner.publicKey !== url64(key.publicKey),
      "DUPLICATE",
    );
    const possession = await this.prove(challenge.possession, key.credentialId);
    onStep?.("approve-add");
    const signer = createWebAuthnSigner(
      TESTNET.webauthnVerifierAddress,
      key.publicKey,
      key.credentialId,
    );
    const tx = await kit.rules.add(createDefaultContext(), OWNER_RULE_NAME, [signer], new Map());
    return {
      request: { challengeId, registration, possession, payload: await this.admin(tx) },
      made: { credentialId: key.credentialId, publicKey: url64(key.publicKey) },
    };
  }

  /** Asks again for the account of a passkey that is on the device already, with one prompt and nothing new made. */
  async again(
    challenge: EnrollmentChallenge,
    { made, payload }: UnsentPasskey,
    onStep?: (step: EnrollmentStep) => void,
  ): Promise<{ request: RelayRequest; made: Enrollment }> {
    onStep?.("verify-new");
    const possession = await this.prove(challenge.possession, made.credentialId);
    return { request: { challengeId: challenge.challengeId, possession, payload }, made };
  }

  async remove(targetRuleId: number) {
    const { owner, kit } = this.active;
    requireAccount(targetRuleId !== owner.ruleId, "LAST_OWNER");
    return this.admin(await kit.rules.remove(targetRuleId));
  }

  private async admin<T>(tx: contract.AssembledTransaction<T>): Promise<RelayPayload> {
    const { owner, kit } = this.active;
    const current = await this.latest();
    const signed = await kit.signAdmin(tx, {
      credentialId: owner.credentialId,
      expiration: current + MAX_AUTH_LEDGERS,
      resolveContextRuleIds: () => [owner.ruleId],
    });
    const op = signed.built?.operations[0];
    requireAccount(
      signed.built?.operations.length === 1 &&
        op?.type === "invokeHostFunction" &&
        !op.source &&
        op.auth?.length === 1 &&
        op.auth[0],
      "SCOPE",
    );
    const payload: RelayPayload = { func: op.func.toXdr("base64"), auth: [op.auth[0].toXdr("base64")] };
    const entry = assertAuthorizedCall(op.func, owner.address, payload, current);
    await verifyOwnerAuthorization(entry, owner, this.origin);
    return payload;
  }

  async sign(entry: xdr.SorobanAuthorizationEntry, expiration: number) {
    const { owner, kit } = this.active;
    const signed = await kit.signAuthEntry(entry, {
      credentialId: owner.credentialId,
      contextRuleIds: [owner.ruleId],
      expiration,
    });
    await verifyOwnerAuthorization(signed, owner, this.origin);
    return signed;
  }
}
