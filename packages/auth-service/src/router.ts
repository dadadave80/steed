import { deploymentFor } from "@steed/accounts/owner";
import {
  type Account,
  AccountError,
  type AccountResult,
  type Birth,
  credentialsOf,
  relyingParty,
  requireAccount,
  type Session,
  walletMessage,
} from "@steed/accounts/protocol";
import type { Ceremony, ConfirmedChange, RelayRequest } from "@steed/accounts/wire";
import { Keypair, StrKey, xdr } from "@stellar/stellar-sdk";
import { SQL } from "bun";
import { type Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { type Sponsor, sponsorRequest } from "./sponsor";
import { type AccountLedger, payloadHash, testnetLedger, validateChange } from "./stellar";
import {
  AccountStore,
  type Candidate,
  type Challenge,
  DEFAULT_LIMITS,
  type Limits,
  type PendingAction,
  publicBinding,
  type StoredOwner,
  type SubmissionWindow,
} from "./store";
import { authenticate, issueChallenge, verifyCandidate } from "./webauthn";

type Actor = { workspaceId: string; principalId: string | null; expiresAt: number; sessionId: string };
export type AuthEnv = {
  Variables: {
    actor: Actor;
    upgradeSession: (principalId: string) => Promise<Omit<Session, "principalId">>;
    revokeSessions: (principalId: string) => Promise<void>;
  };
};

export type AuthOptions = {
  origin: string;
  /** Pass a durable SQL connection when enabling sponsorship. */
  db?: SQL;
  /** Use a new epoch after a Stellar Testnet reset. */
  epoch?: string;
  store?: AccountStore;
  ledger?: AccountLedger;
  sponsor?: Sponsor;
  limits?: Partial<Limits>;
  paused?: () => boolean;
  /** Gate new primary accounts independently of an existing owner's backup or replacement. */
  canCreate?: () => Promise<boolean>;
  /** The caller's network address as a digest, made from the X-Forwarded-For header. Null when there is none. */
  network?: (forwarded: string | undefined) => string | null;
  now?: () => number;
};

const address = z.string().refine((value) => StrKey.isValidContract(value));
const ruleId = z.int().min(0).max(0xffff_ffff);
const challengeId = z.uuid();
const ceremonySchema = z.discriminatedUnion("purpose", [
  z.strictObject({ purpose: z.literal("create") }),
  z.strictObject({
    purpose: z.literal("login"),
    address: address.optional(),
    ruleId: ruleId.optional(),
  }),
  z.strictObject({
    purpose: z.literal("external"),
    address: z.string().refine((value) => StrKey.isValidEd25519PublicKey(value)),
  }),
  z.strictObject({ purpose: z.enum(["backup", "replacement"]), address, ruleId }),
  z.strictObject({ purpose: z.literal("remove"), address, ruleId, targetRuleId: ruleId }),
]);
const publicKeyResponse = z.object({
  id: z.string().min(1).max(256),
  rawId: z.string().min(1).max(256),
  type: z.literal("public-key"),
  clientExtensionResults: z.object({}),
});
const clientDataJSON = z.string().min(1).max(4096);
const registration = publicKeyResponse.extend({
  response: z.object({ clientDataJSON, attestationObject: z.string().min(1).max(32768) }),
});
const assertion = publicKeyResponse.extend({
  response: z.object({
    clientDataJSON,
    authenticatorData: z.string().min(1).max(4096),
    signature: z.string().min(1).max(256),
    userHandle: z.string().max(128).optional(),
  }),
});
const verifySchema = z.union([
  z.strictObject({ challengeId, assertion }),
  z.strictObject({ challengeId, signature: z.string().length(88).base64() }),
]);
const relaySchema = z.strictObject({
  challengeId,
  registration: registration.optional(),
  possession: assertion.optional(),
  payload: z.strictObject({
    func: z.string().min(1).max(8192).base64(),
    auth: z.tuple([z.string().min(1).max(16384).base64()]),
  }),
});

function knownOwner(owners: StoredOwner[], activeRuleId: number) {
  const owner = owners.find((o) => o.ruleId === activeRuleId);
  requireAccount(owner?.verified, "SIGN_IN");
  return owner;
}

async function resolveOwner(store: AccountStore, actor: Actor, ceremony: Ceremony) {
  requireAccount(
    ceremony.purpose === "backup" || ceremony.purpose === "replacement" || ceremony.purpose === "remove",
    "SCOPE",
  );
  requireAccount(actor.principalId === ceremony.address, "SIGN_IN");
  const owners = await store.owners(ceremony.address);
  const owner = knownOwner(owners, ceremony.ruleId);
  if (ceremony.purpose === "remove") {
    requireAccount(ceremony.targetRuleId !== owner.ruleId && owners.length >= 2, "LAST_OWNER");
    requireAccount(
      owners.some((o) => o.ruleId === ceremony.targetRuleId),
      "REVOKED",
    );
  }
  return { owner, owners };
}

async function prepare(
  origin: string,
  store: AccountStore,
  ledger: AccountLedger,
  actor: Actor,
  challenge: Challenge,
  body: RelayRequest,
  now: number,
): Promise<PendingAction> {
  const { payload } = body;
  const base = {
    operationId: challenge.challengeId,
    workspaceId: actor.workspaceId,
    payloadHash: payloadHash(payload),
    expiryLedger: credentialsOf(xdr.SorobanAuthorizationEntry.fromXdr(payload.auth[0], "base64"))
      .signatureExpirationLedger,
  };
  if (challenge.purpose === "remove") {
    requireAccount(!body.registration && !body.possession, "SCOPE");
    const { owner } = await resolveOwner(store, actor, challenge);
    const survivor = publicBinding(owner);
    const contractId = await validateChange(
      { type: "remove", owner: survivor, ruleId: challenge.targetRuleId },
      payload,
      origin,
      ledger,
    );
    return { ...base, type: "remove", contractId, targetRuleId: challenge.targetRuleId, survivor };
  }
  requireAccount(
    challenge.purpose === "create" ||
      challenge.purpose === "backup" ||
      challenge.purpose === "replacement",
    "SCOPE",
  );
  requireAccount(body.possession && challenge.possession);
  if (challenge.purpose === "create") {
    let candidate: Candidate;
    if (body.registration)
      candidate = await verifyCandidate(
        origin,
        challenge,
        body.registration,
        body.possession,
        "primary",
      );
    else {
      // Steed was busy when this passkey was made. The device answers a new challenge with it all the same.
      candidate = await store.kept(actor.workspaceId, body.possession.id, now);
      candidate.counter = await authenticate(candidate, body.possession, challenge.possession, origin);
    }
    const contractId = await validateChange(
      { type: "create", enrollment: candidate },
      payload,
      origin,
      ledger,
    );
    const { birthConstructorArgsHash } = deploymentFor(candidate);
    return {
      ...base,
      type: "create",
      contractId,
      candidate,
      birthConstructorArgsHash,
      ...(actor.principalId === null ? { setupSession: actor.sessionId } : {}),
    };
  }
  requireAccount(body.registration);
  const candidate = await verifyCandidate(
    origin,
    challenge,
    body.registration,
    body.possession,
    challenge.purpose,
  );
  const { owner } = await resolveOwner(store, actor, challenge);
  const contractId = await validateChange(
    { type: "add", owner: publicBinding(owner), enrollment: candidate },
    payload,
    origin,
    ledger,
  );
  const { creationLedger, creationTransactionHash, birthConstructorArgsHash } = owner;
  return {
    ...base,
    type: "add",
    contractId,
    candidate,
    birth: { creationLedger, creationTransactionHash, birthConstructorArgsHash },
  };
}

/** Mount below Steed's session, CSRF, idempotency and rate middleware at /api/v1/auth. */
export function createAuthRouter(options: AuthOptions) {
  const { origin, sponsor } = options;
  relyingParty(origin);
  const scope = origin + "|testnet|" + (options.epoch ?? "1");
  const store = options.store ?? new AccountStore(options.db ?? new SQL("sqlite://:memory:"), scope);
  requireAccount(store.scope === scope, "ORIGIN");
  const now = options.now ?? (() => Math.floor(Date.now() / 1000));
  const ledger = options.ledger ?? testnetLedger();
  const limits = { ...DEFAULT_LIMITS, ...options.limits };
  const enabled = () => Boolean(sponsor) && !options.paused?.();
  const networkOf = (c: Context) => options.network?.(c.req.header("x-forwarded-for")) ?? null;
  /** Asked before the person's device makes a passkey, so that a full day leaves no useless one behind. */
  const creationOpen = async (c: Context<AuthEnv>) => {
    try {
      if (!(await store.room(c.get("actor").workspaceId, limits, now(), networkOf(c)))) return false;
      return !options.canCreate || (await options.canCreate()) === true;
    } catch {
      // No relay has been reserved yet, so return a definitive refusal, never a pending result.
      return false;
    }
  };
  const app = new Hono<AuthEnv>();
  app.use("*", bodyLimit({ maxSize: 65536, onError: (c) => c.json({ code: "INVALID" }, 413) }));
  app.use("*", async (c, next) => {
    c.header("Cache-Control", "private, no-store");
    const actor = c.get("actor");
    requireAccount(actor?.sessionId && actor.workspaceId && actor.expiresAt > now(), "SIGN_IN");
    if (c.req.method === "POST") {
      requireAccount(c.req.header("Origin") === origin, "ORIGIN");
      requireAccount(
        c.req.header("Content-Type")?.split(";")[0] === "application/json" &&
          c.req.header("X-CSRF-Token") &&
          c.req.header("Idempotency-Key"),
        "SCOPE",
      );
    }
    await next();
  });

  app.onError((error, c) => {
    const code =
      error instanceof AccountError
        ? error.code
        : error instanceof z.ZodError || error instanceof SyntaxError
          ? "INVALID"
          : "UNAVAILABLE";
    const status =
      code === "SIGN_IN" || code === "ORIGIN" || code === "REVOKED"
        ? 403
        : code === "UNAVAILABLE" || code === "DISABLED"
          ? 503
          : code === "PENDING" || code === "BUSY" || code === "DUPLICATE"
            ? 409
            : 400;
    return c.json({ code }, status);
  });

  app.get("/capabilities", async (c) =>
    c.json({
      origin,
      passkey: true,
      sponsorship: enabled() && (await creationOpen(c)),
      external: true,
    }),
  );

  app.post("/challenges", async (c) => {
    const actor = c.get("actor");
    const ceremony: Ceremony = ceremonySchema.parse(await c.req.json());
    const enrolled: string[] = [];
    if (ceremony.purpose !== "login" && ceremony.purpose !== "external") {
      requireAccount(enabled(), "DISABLED");
      if (ceremony.purpose === "create") requireAccount(await creationOpen(c), "DISABLED");
      else {
        const { owner, owners } = await resolveOwner(store, actor, ceremony);
        await ledger.verifyOwner(publicBinding(owner));
        enrolled.push(...owners.map((o) => o.credentialId));
      }
    }
    const { stored, response } = await issueChallenge(ceremony, origin, now(), enrolled);
    if (ceremony.purpose !== "login" && ceremony.purpose !== "external")
      stored.workspaceId = actor.workspaceId;
    await store.challenge(actor.sessionId, stored, now());
    return c.json(response);
  });

  app.post("/verify", async (c) => {
    const actor = c.get("actor");
    const data = verifySchema.parse(await c.req.json());
    const challenge = await store.consume(actor.sessionId, data.challengeId, now());
    let account: Account;
    let binding: AccountResult["binding"];
    if (challenge.purpose === "external") {
      requireAccount("signature" in data, "SCOPE");
      const message = walletMessage(origin, challenge.address, challenge.nonce, challenge.expires);
      requireAccount(
        Keypair.fromPublicKey(challenge.address).verifyMessage(
          message,
          Buffer.from(data.signature, "base64"),
        ),
        "SIGN_IN",
      );
      account = { mode: "external", address: challenge.address, owners: [] };
    } else {
      requireAccount(challenge.purpose === "login" && "assertion" in data, "SCOPE");
      const assertion = data.assertion;
      // Resolve only after consuming the session-bound challenge. An explicit account
      // uses its active owner rows directly, even if credential discovery is unavailable.
      const owner = challenge.address
        ? (await store.owners(challenge.address)).find((row) => row.credentialId === assertion.id)
        : await store.find(assertion.id);
      requireAccount(
        owner &&
          (!challenge.address || challenge.address === owner.address) &&
          (challenge.ruleId === undefined || challenge.ruleId === owner.ruleId),
        "SIGN_IN",
      );
      const counter = await authenticate(owner, assertion, challenge.nonce, origin);
      binding = publicBinding(owner);
      await ledger.verifyOwner(binding);
      await store.verify(owner, counter);
      const current = await store.owners(owner.address);
      requireAccount(
        current.some(
          (row) =>
            row.verified &&
            row.credentialId === owner.credentialId &&
            row.address === owner.address &&
            row.ruleId === owner.ruleId &&
            row.publicKey === owner.publicKey,
        ),
        "REVOKED",
      );
      const owners = current.map(({ ruleId, verified, role }) => ({ ruleId, verified, role }));
      account = { mode: "passkey", address: owner.address, ruleId: owner.ruleId, owners };
    }
    requireAccount(challenge.expires > now() && actor.expiresAt > now(), "EXPIRED");
    const session = await c.get("upgradeSession")(account.address);
    return c.json({
      account,
      binding,
      session: { ...session, principalId: account.address },
    } satisfies AccountResult);
  });

  async function confirm(c: Context<AuthEnv>, operationId: string): Promise<ConfirmedChange> {
    const actor = c.get("actor");
    const { action, hash, state, ruleId } = await store.action(actor.workspaceId, operationId, {
      principalId: actor.principalId,
      sessionId: actor.sessionId,
      now: now(),
    });
    requireAccount(state !== "failed", "INVALID");
    requireAccount(hash, "PENDING");
    const { contractId: address, type } = action;
    const result = { operationId, address, type, hash };
    if (state === "confirmed" && ruleId !== undefined) return { ...result, ruleId };
    let receipt: Awaited<ReturnType<AccountLedger["confirm"]>>;
    try {
      receipt = await ledger.confirm({
        contractId: address,
        hash,
        type,
        payloadHash: action.payloadHash,
        prepared: action.prepared,
      });
    } catch (e) {
      if (e instanceof AccountError && e.code === "INVALID") {
        await store.fail(operationId, hash);
        throw new AccountError("INVALID");
      }
      throw new AccountError("PENDING");
    }
    if (action.type === "remove") {
      await c.get("revokeSessions")(address);
      await store.complete(action);
      return { ...result, ruleId: action.targetRuleId };
    }
    const birth: Birth =
      action.type === "create"
        ? {
            creationTransactionHash: hash,
            creationLedger: receipt.ledger,
            birthConstructorArgsHash: action.birthConstructorArgsHash,
          }
        : action.birth;
    const added = action.type === "create" ? 0 : receipt.ruleId;
    requireAccount(added !== undefined, "INVALID");
    const owner = { ...action.candidate, ...birth, address, ruleId: added, verified: false };
    await ledger.verifyOwner(publicBinding(owner));
    if (action.type === "add") await c.get("revokeSessions")(address);
    await store.complete(action, owner);
    return { ...result, ruleId: added };
  }

  app.post("/relay", async (c) => {
    const actor = c.get("actor");
    const body = relaySchema.parse(await c.req.json());
    const challenge = await store.beginRelay(actor.sessionId, body.challengeId, now());
    requireAccount(sponsor && enabled(), "DISABLED");
    const action = await prepare(origin, store, ledger, actor, challenge, body, now());
    // A valid challenge may predate a pause. Preserve the daily quota for existing owners.
    if (action.type === "create") requireAccount(await creationOpen(c), "DISABLED");
    requireAccount(challenge.expires > now() && actor.expiresAt > now(), "EXPIRED");
    const { operationId, workspaceId, contractId, type } = action;
    /** Nothing was sent. A new passkey that is refused only because Steed is busy stays good for the next try. */
    const refused = async (error: AccountError) => {
      if (error.code === "BUSY" && action.type === "create")
        await store.keep(workspaceId, action.candidate, now());
      return error;
    };
    try {
      await store.reserve(action, limits, now(), networkOf(c), actor.sessionId);
    } catch (error) {
      throw error instanceof AccountError ? await refused(error) : error;
    }
    const recordHash = (hash: string, prepared?: SubmissionWindow) =>
      store.submitted(operationId, hash, prepared && { ...action, prepared });
    try {
      const result = await sponsor(
        sponsorRequest({
          ...body.payload,
          operationId,
          workspaceId,
          contractId,
          type,
          recordHash,
        }),
      );
      // The sponsor must have durably claimed the exact hash before broadcasting.
      const saved = await store.action(workspaceId, operationId);
      requireAccount(saved.hash && saved.hash === result.hash, "PENDING");
    } catch (error) {
      if ((await store.action(workspaceId, operationId)).hash) throw new AccountError("PENDING");
      await store.fail(operationId);
      // From here on nothing can be sent for this request, whatever went wrong. "Unavailable" would leave the person
      // waiting for Stellar to confirm it.
      throw await refused(error instanceof AccountError ? error : new AccountError("BUSY"));
    }
    return c.json(await confirm(c, operationId));
  });

  app.post("/reconcile", async (c) => {
    const { operationId } = z.strictObject({ operationId: z.uuid() }).parse(await c.req.json());
    return c.json(await confirm(c, operationId));
  });

  return app;
}
