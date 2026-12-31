import { rpc, StrKey } from "@stellar/stellar-sdk";
import { type AccountTransport, SessionApi, type SessionScope } from "./http";
import {
  type BrowserPasskeys,
  browserPasskeys,
  type EnrollmentStep,
  Passkeys,
  type UnsentPasskey,
} from "./passkey";
import {
  type Account,
  AccountError,
  type ApprovalIntent,
  accountError,
  assertApproval,
  assertRevocation,
  type Enrollment,
  MAX_AUTH_LEDGERS,
  type PasskeyOwner,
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

export type AccountStep =
  | EnrollmentStep
  | "enroll"
  | "sign-in"
  | "sign-in-new"
  | "sign-in-remaining"
  | "wallet"
  | "authorize"
  | "confirm"
  | "reconcile"
  | "revoke"
  | "revoke-replaced"
  | "ready";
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
  /**
   * Asked at every sign-in with a passkey, before the account counts as signed in: whether this very passkey opens it.
   * "no" and "silent" both end the session, and only "silent" is worth another try.
   */
  owns?: (owner: PasskeyOwner) => Promise<"yes" | "no" | "silent">;
  /**
   * Holds a new passkey that Steed was too busy to use, for the next createPasskey(). Pass the same object to several
   * instances to share it. It is kept in memory only.
   */
  unsent?: { passkey?: UnsentPasskey };
  /** Optional, tab-local operation markers. Never persist a session or signed request. */
  recovery?: {
    read(scope: SessionScope): string | null;
    save(scope: SessionScope, operationId: string): void;
    clear(scope: SessionScope, operationId: string): void;
  };
};

async function latestLedger() {
  const server = new rpc.Server(TESTNET.rpcUrl, { timeout: 10_000 });
  const [network, ledger] = await Promise.all([server.getNetwork(), server.getLatestLedger()]);
  requireAccount(network.passphrase === TESTNET.networkPassphrase, "WRONG_NETWORK");
  return ledger.sequence;
}

type Change = { type: "create" } | { type: "add" | "remove"; address: string; ruleId: number };
type PendingChange = {
  id: string;
  scope: SessionScope;
  change: Change | { type: "owner"; address: string };
};

function matchesChange({ id, change }: PendingChange, result: ConfirmedChange) {
  if (
    result?.operationId !== id ||
    typeof result.address !== "string" ||
    !StrKey.isValidContract(result.address) ||
    typeof result.hash !== "string" ||
    !/^[a-f0-9]{64}$/.test(result.hash) ||
    !Number.isSafeInteger(result.ruleId) ||
    result.ruleId < 0 ||
    result.ruleId > 0xffff_ffff
  )
    return false;
  if (change.type === "owner")
    return (
      result.address === change.address &&
      ((result.type === "add" && result.ruleId > 0) || result.type === "remove")
    );
  if (result.type !== change.type) return false;
  if (change.type === "create") return result.ruleId === 0;
  return (
    result.address === change.address &&
    (change.type === "remove" ? result.ruleId === change.ruleId : result.ruleId !== change.ruleId)
  );
}

export class SteedAccounts {
  private readonly origin: string;
  private readonly api: SessionApi;
  private readonly passkeys: Passkeys;
  private readonly latest: () => Promise<number>;
  private readonly core?: string;
  private current?: Account;
  private extension?: StellarWallet;
  private pending?: PendingChange;
  private completed?: Pick<ConfirmedChange, "type" | "ruleId">;
  private made?: Enrollment;
  private busy = false;
  private readonly unsent: NonNullable<AccountOptions["unsent"]>;

  constructor(private readonly options: AccountOptions) {
    const origin = options.origin ?? globalThis.location?.origin;
    requireAccount(origin && (!globalThis.location || globalThis.location.origin === origin), "ORIGIN");
    relyingParty(origin);
    this.origin = origin;
    this.core = options.core;
    this.unsent = options.unsent ?? {};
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
  /** The public facts of the passkey that signed in. Throws when none did. */
  get owner() {
    return { ...this.passkeys.active.owner };
  }
  get pendingOperationId() {
    return this.pending?.id ?? null;
  }
  get pendingOwnerAddress() {
    const change = this.pending?.change;
    return change && change.type !== "create" ? change.address : null;
  }
  /** Restore only a reminder. No session, authority or submission is restored. */
  restorePending({ workspaceId, principalId }: SessionScope) {
    requireAccount(!this.busy, "BUSY");
    return this.readPending({ workspaceId, principalId });
  }

  private readPending(scope: SessionScope) {
    if (this.pending) {
      requireAccount(
        this.pending.scope.workspaceId === scope.workspaceId &&
          this.pending.scope.principalId === scope.principalId,
        "SCOPE",
      );
      return this.pending.id;
    }
    const owner = scope.principalId;
    if (!scope.workspaceId || (owner !== null && !StrKey.isValidContract(owner))) return null;
    if (this.current && this.current.address !== owner) return null;
    const id = this.options.recovery?.read(scope);
    if (!id || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id))
      return null;
    this.pending = {
      scope,
      id,
      change: owner ? { type: "owner", address: owner } : { type: "create" },
    };
    return id;
  }

  private clearPending() {
    const previous = this.pending;
    this.pending = undefined;
    if (previous) this.options.recovery?.clear(previous.scope, previous.id);
  }
  /** A confirmed change survives a cancelled follow-up login during this operation. */
  get confirmedChange() {
    return this.completed && { ...this.completed };
  }
  /** The passkey that this operation made for a confirmed change. It stays when the login after it is cancelled. */
  get addedPasskey() {
    return this.completed?.type === "add" && this.made
      ? { ...this.made, ruleId: this.completed.ruleId }
      : undefined;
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

  private async endSession() {
    const wallet = this.extension;
    this.extension = undefined;
    await this.clearLocal();
    // The extension may now belong to a different tab's connection.
    if ((await this.api.logout()) && wallet) await Promise.allSettled([wallet.disconnect()]);
  }

  private async perform<T>(fn: () => Promise<T>) {
    requireAccount(!this.busy, "BUSY");
    this.busy = true;
    this.completed = undefined;
    this.made = undefined;
    try {
      return await fn();
    } catch (error) {
      const failure = accountError(error);
      if (["ACCOUNT_CHANGED", "WRONG_NETWORK", "REVOKED", "SIGN_IN"].includes(failure.code)) {
        if (this.current) await this.endSession().catch(() => {});
        else {
          await this.clearLocal();
          this.api.forget();
        }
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
    return this.perform(async () => {
      if (!this.pending) return this.login(options);
      const address = this.pendingOwnerAddress;
      requireAccount(address, "PENDING");
      requireAccount(options.address === undefined || options.address === address, "SCOPE");
      // An owner change invalidates the old cookie. Authorize recovery for that
      // account alone, retaining the original operation and workspace throughout.
      await this.clearLocal();
      this.api.forget();
      return this.login({ ...options, address }, undefined, this.pending.scope);
    });
  }

  private async login({ address, ruleId }: SignInOptions, made?: Enrollment, recovery?: SessionScope) {
    requireAccount(this.passkeys.browser.supported(), "UNSUPPORTED");
    this.options.onStep?.("sign-in");
    if (made)
      this.options.onStep?.(this.completed?.type === "remove" ? "sign-in-remaining" : "sign-in-new");
    const challenge = await this.api.challenge({ purpose: "login", address, ruleId }, recovery);
    requireAccount(challenge.purpose === "login", "SCOPE");
    const assertion = await this.passkeys.prove(challenge.authentication, made?.credentialId);
    const { account, binding, session } = await this.api.verify({
      challengeId: challenge.challengeId,
      assertion,
    });
    requireAccount(
      (!recovery || recovery.workspaceId === session.workspaceId) &&
        account.mode === "passkey" &&
        binding?.address === account.address &&
        binding.ruleId === account.ruleId &&
        (!address || address === account.address) &&
        (ruleId === undefined || ruleId === account.ruleId),
      "SIGN_IN",
    );
    await this.clearLocal();
    try {
      await this.passkeys.verify(challenge.authentication, assertion, binding, made);
      const owns = (await this.options.owns?.(binding)) ?? "yes";
      requireAccount(owns !== "no", "WRONG_OWNER");
      requireAccount(owns === "yes", "UNAVAILABLE");
      await this.passkeys.connect(binding);
    } catch (error) {
      // Why it stopped counts, also when Steed does not answer the sign-out.
      await this.api.logout().catch(() => {});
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
      const { passkey } = this.unsent;
      // Used once. Only another "busy" keeps it, so a passkey that the device has lost is not asked for again.
      this.unsent.passkey = undefined;
      if (!passkey) this.options.onStep?.("enroll");
      const { request, made } = passkey
        ? await this.passkeys.again(challenge, passkey, this.options.onStep)
        : await this.passkeys.register(challenge, this.options.onStep);
      const result = await this.relay(request, { type: "create" }).catch((error) => {
        if (error instanceof AccountError && error.code === "BUSY")
          this.unsent.passkey = { made, payload: request.payload };
        throw error;
      });
      return this.login({ address: result.address, ruleId: 0 }, made);
    });
  }

  private async relay(request: RelayRequest, change: Change) {
    const pending = { id: request.challengeId, scope: this.api.scope, change };
    requireAccount(!this.readPending(pending.scope), "PENDING");
    this.options.onStep?.("confirm");
    this.pending = pending;
    // Save before starting the request. A page unload may prevent its promise from settling.
    this.options.recovery?.save(pending.scope, pending.id);
    let result: ConfirmedChange;
    try {
      result = await this.api.relay(request);
    } catch (error) {
      if (error instanceof AccountError && error.code !== "PENDING" && error.code !== "UNAVAILABLE") {
        this.clearPending();
        throw error;
      }
      throw new AccountError("PENDING");
    }
    requireAccount(matchesChange(pending, result), "SCOPE");
    this.clearPending();
    this.completed = { type: result.type, ruleId: result.ruleId };
    return result;
  }

  /** Check a delayed or interrupted transaction without resubmitting any action. */
  async reconcile(operationId = this.pending?.id) {
    return this.perform(async () => {
      requireAccount(operationId, "INVALID");
      const pending = this.pending;
      requireAccount(!pending || pending.id === operationId, "SCOPE");
      if (this.pendingOwnerAddress) {
        requireAccount(this.current?.address === this.pendingOwnerAddress, "SIGN_IN");
      }
      this.options.onStep?.("reconcile");
      let result: ConfirmedChange;
      try {
        result = await this.api.reconcile(operationId, pending?.scope);
      } catch (error) {
        if (
          error instanceof AccountError &&
          (error.code === "INVALID" || (error.code === "UNSUBMITTED" && pending))
        )
          this.clearPending();
        throw error;
      }
      requireAccount(
        pending ? matchesChange(pending, result) : result.operationId === operationId,
        "SCOPE",
      );
      this.clearPending();
      this.completed = { type: result.type, ruleId: result.ruleId };
      // A login after a lost response already includes the change. If confirmation
      // just occurred, discard the old owner list and require a fresh sign-in.
      const listed = this.current?.owners.some((owner) => owner.ruleId === result.ruleId);
      if (
        this.current?.address !== result.address ||
        result.type === "create" ||
        listed !== (result.type === "add")
      ) {
        await this.clearLocal();
        if (result.type !== "create") this.api.forget();
      }
      return result;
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
    const { request, made } = await this.passkeys.register(challenge, this.options.onStep);
    this.made = made;
    const result = await this.relay(request, { type: "add", address, ruleId });
    await this.clearLocal();
    this.api.forget();
    // Fresh session and fresh proof with the new credential, independent of the first one.
    return this.login({ address, ruleId: result.ruleId }, made);
  }

  async replacePasskey(lostRuleId: number, consent: ConfirmOwnership) {
    return this.perform(async () => {
      requireAccount(!this.pending, "PENDING");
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
    requireAccount(!this.pending, "PENDING");
    this.requireRemovable(targetRuleId);
    const { owner } = this.passkeys.active;
    const { address, ruleId } = owner;
    const challenge = await this.api.challenge({ purpose: "remove", address, ruleId, targetRuleId });
    requireAccount(challenge.purpose === "remove", "SCOPE");
    this.options.onStep?.(this.completed?.type === "add" ? "revoke-replaced" : "revoke");
    const payload = await this.passkeys.remove(targetRuleId);
    await this.relay(
      { challengeId: challenge.challengeId, payload },
      { type: "remove", address, ruleId: targetRuleId },
    );
    await this.clearLocal();
    this.api.forget();
    return this.login({ address, ruleId }, owner);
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
      requireAccount(!this.pending, "PENDING");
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
    requireAccount(!this.pending, "PENDING");
    requireAccount(this.current && this.current.address === intent.owner, "SIGN_IN");
    requireAccount(this.core && intent.core === this.core, "SCOPE");
    await this.api.requirePrincipal(intent.owner);
    requireAccount(!this.readPending(this.api.scope), "PENDING");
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
    return this.perform(() => this.endSession());
  }
}

export function createSteedAccounts(options: AccountOptions = {}) {
  return new SteedAccounts(options);
}
