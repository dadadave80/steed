import { rpc } from "@stellar/stellar-sdk";
import { type AccountTransport, SessionApi } from "./http";
import { type BrowserPasskeys, browserPasskeys, Passkeys } from "./passkey";
import {
  type Account,
  AccountError,
  type ApprovalIntent,
  assertApproval,
  assertRevocation,
  MAX_AUTH_LEDGERS,
  type RelayPayload,
  type RevocationIntent,
  relyingParty,
  requireAccount,
  type Session,
  TESTNET,
  unsignedApproval,
  unsignedRevocation,
} from "./protocol";
import {
  connectWallet,
  requireWallet,
  type StellarWallet,
  signLogin,
  signWithWallet,
  varial,
} from "./wallet";
import type { ConfirmedChange, RelayRequest } from "./wire";

export type AccountStep = "enroll" | "sign-in" | "wallet" | "authorize" | "confirm" | "revoke" | "ready";
export type SignInOptions = { address?: string; ruleId?: number };
export type ConfirmOwnership = { acceptFullOwnership: true };

export type AccountOptions = {
  /** Must be the exact origin that serves Steed. Defaults to the active browser origin. */
  origin?: string;
  /** Pin the settlement contract. Authorization is disabled until configured. */
  core?: string;
  onSession?: (session: Session | null) => void;
  onStep?: (step: AccountStep) => void;
  fetch?: AccountTransport;
  wallet?: StellarWallet;
  passkeys?: BrowserPasskeys;
  latestLedger?: () => Promise<number>;
};

async function latestLedger() {
  const server = new rpc.Server(TESTNET.rpcUrl, { timeout: 10_000 });
  const [network, ledger] = await Promise.all([server.getNetwork(), server.getLatestLedger()]);
  requireAccount(network.passphrase === TESTNET.networkPassphrase, "WRONG_NETWORK");
  return ledger.sequence;
}

function normalize(error: unknown) {
  if (error instanceof AccountError) return error;
  if (error instanceof Error && error.cause instanceof DOMException) return normalize(error.cause);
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

export class SteedAccounts {
  private readonly origin: string;
  private readonly api: SessionApi;
  private readonly passkeys: Passkeys;
  private readonly latest: () => Promise<number>;
  private readonly core?: string;
  private current?: Account;
  private extension?: StellarWallet;
  private pending?: string;
  private completed?: Pick<ConfirmedChange, "type" | "ruleId">;
  private busy = false;

  constructor(private readonly options: AccountOptions) {
    const origin = options.origin ?? globalThis.location?.origin;
    requireAccount(origin && (!globalThis.location || globalThis.location.origin === origin), "ORIGIN");
    relyingParty(origin);
    this.origin = origin;
    this.core = options.core;
    this.api = new SessionApi(
      origin,
      options.fetch ?? ((url, init) => fetch(url, init)),
      options.onSession,
    );
    this.latest = options.latestLedger ?? latestLedger;
    this.passkeys = new Passkeys(origin, options.passkeys ?? browserPasskeys, this.latest);
  }

  get account() {
    return this.current ? structuredClone(this.current) : null;
  }
  get pendingOperationId() {
    return this.pending ?? null;
  }
  /** A confirmed change survives a cancelled follow-up login during this operation. */
  get confirmedChange() {
    return this.completed && { ...this.completed };
  }
  get isBusy() {
    return this.busy;
  }

  private async clearLocal() {
    this.current = undefined;
    const wallet = this.extension;
    this.extension = undefined;
    await Promise.allSettled([this.passkeys.disconnect(), wallet?.disconnect()]);
  }

  private async perform<T>(fn: () => Promise<T>) {
    requireAccount(!this.busy, "BUSY");
    this.busy = true;
    this.completed = undefined;
    try {
      return await fn();
    } catch (error) {
      const failure = normalize(error);
      if (["ACCOUNT_CHANGED", "WRONG_NETWORK", "REVOKED", "SIGN_IN"].includes(failure.code)) {
        const hadAccess = this.current !== undefined;
        await this.clearLocal();
        if (hadAccess) await this.api.logout().catch(() => {});
      }
      throw failure;
    } finally {
      this.busy = false;
    }
  }

  async capabilities() {
    return this.perform(async () => {
      const result = await this.api.capabilities();
      return { ...result, passkey: result.passkey && this.passkeys.browser.supported() };
    });
  }

  async signIn(options: SignInOptions = {}) {
    return this.perform(() => this.login(options));
  }

  private async login({ address, ruleId }: SignInOptions, credentialId?: string) {
    requireAccount(this.passkeys.browser.supported(), "UNSUPPORTED");
    this.options.onStep?.("sign-in");
    const challenge = await this.api.challenge({ purpose: "login", address, ruleId });
    requireAccount(challenge.purpose === "login", "SCOPE");
    const assertion = await this.passkeys.authenticate(challenge.authentication, credentialId);
    const { account, binding } = await this.api.verify({
      challengeId: challenge.challengeId,
      assertion,
    });
    requireAccount(
      account.mode === "passkey" &&
        binding?.credentialId === assertion.id &&
        binding.address === account.address &&
        binding.ruleId === account.ruleId &&
        (!address || address === account.address) &&
        (ruleId === undefined || ruleId === account.ruleId),
      "SIGN_IN",
    );
    await this.clearLocal();
    try {
      await this.passkeys.connect(binding);
    } catch (error) {
      await this.api.logout();
      throw error;
    }
    this.current = account;
    this.options.onStep?.("ready");
    return structuredClone(account);
  }

  async createPasskey() {
    return this.perform(async () => {
      requireAccount(this.passkeys.browser.supported(), "UNSUPPORTED");
      requireAccount(!this.pending, "PENDING");
      const challenge = await this.api.challenge({ purpose: "create" });
      requireAccount(challenge.purpose === "create", "SCOPE");
      this.options.onStep?.("enroll");
      const request = await this.passkeys.register(challenge);
      const result = await this.relay(request);
      requireAccount(result.type === "create" && result.ruleId === 0, "SCOPE");
      return this.login({ address: result.address, ruleId: 0 }, request.registration?.id);
    });
  }

  private async relay(request: RelayRequest) {
    this.options.onStep?.("confirm");
    this.pending = request.challengeId;
    try {
      const result = await this.api.relay(request);
      requireAccount(result?.operationId === request.challengeId, "SCOPE");
      this.pending = undefined;
      this.completed = { type: result.type, ruleId: result.ruleId };
      return result;
    } catch (error) {
      if (error instanceof AccountError && error.code !== "PENDING" && error.code !== "UNAVAILABLE") {
        this.pending = undefined;
        throw error;
      }
      throw new AccountError("PENDING");
    }
  }

  /** Check a delayed or interrupted transaction without resubmitting any action. */
  async reconcile(operationId = this.pending) {
    return this.perform(async () => {
      requireAccount(operationId, "INVALID");
      try {
        const result = await this.api.reconcile(operationId);
        requireAccount(result.operationId === operationId, "SCOPE");
        this.pending = undefined;
        await this.clearLocal();
        return result;
      } catch (error) {
        if (error instanceof AccountError && ["INVALID", "SCOPE"].includes(error.code))
          this.pending = undefined;
        throw error;
      }
    });
  }

  async addBackup(consent: ConfirmOwnership) {
    return this.perform(() => this.enrollOwner("backup", consent));
  }

  private async enrollOwner(purpose: "backup" | "replacement", consent: ConfirmOwnership) {
    requireAccount(consent?.acceptFullOwnership === true, "CONFIRM_OWNER");
    requireAccount(!this.pending, "PENDING");
    const { owner } = this.passkeys.active;
    const { address, ruleId } = owner;
    const challenge = await this.api.challenge({ purpose, address, ruleId });
    requireAccount(challenge.purpose === purpose, "SCOPE");
    this.options.onStep?.("enroll");
    const request = await this.passkeys.register(challenge);
    const result = await this.relay(request);
    requireAccount(
      result.type === "add" && result.address === address && result.ruleId !== ruleId,
      "SCOPE",
    );
    await this.clearLocal();
    this.api.forget();
    // Fresh session and fresh proof with the new credential, independent of the first one.
    return this.login({ address, ruleId: result.ruleId }, request.registration?.id);
  }

  async replacePasskey(lostRuleId: number, consent: ConfirmOwnership) {
    return this.perform(async () => {
      this.requireRemovable(lostRuleId);
      const replacement = await this.enrollOwner("replacement", consent);
      requireAccount(
        replacement.owners.some(
          (owner) =>
            owner.verified && owner.ruleId === replacement.ruleId && owner.role === "replacement",
        ),
        "SIGN_IN",
      );
      return this.remove(lostRuleId);
    });
  }

  async revokePasskey(targetRuleId: number) {
    return this.perform(() => this.remove(targetRuleId));
  }

  private requireRemovable(targetRuleId: number) {
    const { owner } = this.passkeys.active;
    requireAccount(
      targetRuleId !== owner.ruleId &&
        this.current?.owners.some((o) => o.ruleId === owner.ruleId && o.verified),
      "LAST_OWNER",
    );
    requireAccount(
      this.current?.owners.some((o) => o.ruleId === targetRuleId),
      "REVOKED",
    );
  }

  private async remove(targetRuleId: number) {
    this.requireRemovable(targetRuleId);
    requireAccount(!this.pending, "PENDING");
    const { address, ruleId, credentialId } = this.passkeys.active.owner;
    const challenge = await this.api.challenge({ purpose: "remove", address, ruleId, targetRuleId });
    requireAccount(challenge.purpose === "remove", "SCOPE");
    this.options.onStep?.("revoke");
    const payload = await this.passkeys.remove(targetRuleId);
    const result = await this.relay({ challengeId: challenge.challengeId, payload });
    requireAccount(
      result.type === "remove" && result.address === address && result.ruleId === targetRuleId,
      "SCOPE",
    );
    await this.clearLocal();
    this.api.forget();
    return this.login({ address, ruleId }, credentialId);
  }

  /** Check an existing connection without an access prompt. A confirmed change ends the session. */
  async checkWallet() {
    if (this.current?.mode !== "external") return;
    const { address } = this.current;
    return this.perform(async () => {
      const wallet = this.extension;
      requireAccount(wallet, "SIGN_IN");
      await requireWallet(wallet, address);
    });
  }

  async connectVarial(expectedAddress?: string) {
    return this.perform(async () => {
      this.options.onStep?.("wallet");
      const wallet = this.options.wallet ?? (await varial());
      const address = await connectWallet(wallet);
      requireAccount(!expectedAddress || address === expectedAddress, "ACCOUNT_CHANGED");
      const challenge = await this.api.challenge({ purpose: "external", address });
      requireAccount(challenge.purpose === "external", "SCOPE");
      const signature = await signLogin(
        wallet,
        this.origin,
        address,
        challenge.nonce,
        challenge.expires,
      );
      const { account } = await this.api.verify({ challengeId: challenge.challengeId, signature });
      requireAccount(account.mode === "external" && account.address === address, "ACCOUNT_CHANGED");
      await requireWallet(wallet, address);
      await this.passkeys.disconnect();
      this.extension = wallet;
      this.current = account;
      this.options.onStep?.("ready");
      return structuredClone(account);
    });
  }

  connectFreighter() {
    return this.connectVarial();
  }

  async signIntent(intent: ApprovalIntent) {
    return this.perform(() =>
      this.sign({
        core: intent.core,
        owner: intent.owner,
        mandateHash: intent.mandateHash,
        expires: intent.expires,
      }),
    );
  }

  async signRevocation(intent: RevocationIntent) {
    return this.perform(() => this.sign({ core: intent.core, owner: intent.owner, id: intent.id }));
  }

  private async sign(intent: ApprovalIntent | RevocationIntent): Promise<RelayPayload> {
    requireAccount(this.current && this.current.address === intent.owner, "SIGN_IN");
    requireAccount(this.core && intent.core === this.core, "SCOPE");
    await this.api.requirePrincipal(intent.owner);
    this.options.onStep?.("authorize");
    const latest = await this.latest();
    const expiration = latest + MAX_AUTH_LEDGERS;
    const { func, entry } =
      "id" in intent ? unsignedRevocation(intent, latest) : unsignedApproval(intent, latest);
    const signed = this.extension
      ? await signWithWallet(this.extension, intent.owner, entry, expiration)
      : await this.passkeys.sign(entry, expiration);
    const payload: RelayPayload = { func: func.toXdr("base64"), auth: [signed.toXdr("base64")] };
    await this.api.requirePrincipal(intent.owner);
    const currentLedger = await this.latest();
    if ("id" in intent) assertRevocation(intent, payload, currentLedger);
    else assertApproval(intent, payload, currentLedger);
    return payload;
  }

  async disconnect() {
    return this.perform(async () => {
      await this.clearLocal();
      await this.api.logout();
    });
  }
}

export function createSteedAccounts(options: AccountOptions = {}) {
  return new SteedAccounts(options);
}
