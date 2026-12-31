import {
  AccountError,
  type Birth,
  type Enrollment,
  type OwnerRole,
  requireAccount,
  type VerifiedOwner,
} from "@steed/accounts/protocol";
import type { Ceremony } from "@steed/accounts/wire";
import type { SQL } from "bun";

export type Candidate = Enrollment & { cose: string; counter: number; role: OwnerRole };
export type StoredOwner = Candidate & VerifiedOwner & { verified: boolean };

export type Challenge = Ceremony & {
  challengeId: string;
  nonce: string;
  expires: number;
  possession?: string;
  workspaceId?: string;
};

type Recovery = { principalId: string | null; sessionId: string; now: number };
const recoveryWindow = 3600;
const preparationWindow = 120;
/** Longer than anything takes from its turn to its last ledger. An older one has no answer yet, and is in nobody's way. */
const flightWindow = 300;
const relaySession = (sessionId: string) => `relay:${sessionId}`;
const retiredSetup = (sessionId: string) => `retired:${sessionId}`;
/** No challenge has an id like this, and with no session of its own the row can never be used as one. */
const keptId = (workspaceId: string, credentialId: string) => `kept:${workspaceId}:${credentialId}`;

/** Public facts from the exact prepared envelope. No signed payload is retained. */
export type SubmissionWindow = {
  ledger: number;
  maxTime: number;
  payer: string;
  sequence: string;
};

export type PendingAction = {
  operationId: string;
  workspaceId: string;
  contractId: string;
  payloadHash: string;
  expiryLedger: number;
  prepared?: SubmissionWindow;
} & (
  | { type: "create"; candidate: Candidate; birthConstructorArgsHash: string; setupSession?: string }
  | { type: "add"; candidate: Candidate; birth: Birth }
  | { type: "remove"; targetRuleId: number; survivor: VerifiedOwner }
);

export type ActionStatus = {
  action: PendingAction;
  hash?: string;
  state: "pending" | "confirmed" | "failed";
  ruleId?: number;
};

export type Limits = {
  /** Every change to a passkey, for everybody together. */
  globalPerDay: number;
  /** New accounts within that. What is left over is for the owners of the accounts that exist. */
  createPerDay: number;
  perNetworkPerDay: number;
  perWorkspacePerDay: number;
  concurrent: number;
};
export const DEFAULT_LIMITS: Limits = {
  globalPerDay: 48,
  createPerDay: 32,
  perNetworkPerDay: 12,
  perWorkspacePerDay: 8,
  concurrent: 3,
};

/** What one change counts against. The shared counter is first, so that its row puts requests in a queue. */
function buckets(
  type: PendingAction["type"],
  workspaceId: string,
  network: string | null,
  limits: Limits,
): [bucket: string, cap: number][] {
  return [
    ["global", limits.globalPerDay],
    ...(type === "create" ? [["create", limits.createPerDay] as [string, number]] : []),
    ...(network ? [[`net|${network}`, limits.perNetworkPerDay] as [string, number]] : []),
    [`workspace-${workspaceId}`, limits.perWorkspacePerDay],
  ];
}

type OwnerRow = { binding: string; counter: number; verified: number };

function ownerFromRow(row: OwnerRow): StoredOwner {
  return { ...JSON.parse(row.binding), counter: Number(row.counter), verified: row.verified === 1 };
}

export function publicBinding(owner: StoredOwner): VerifiedOwner {
  const {
    address,
    credentialId,
    publicKey,
    ruleId,
    creationTransactionHash,
    creationLedger,
    birthConstructorArgsHash,
  } = owner;
  return {
    address,
    credentialId,
    publicKey,
    ruleId,
    creationTransactionHash,
    creationLedger,
    birthConstructorArgsHash,
  };
}

const schemas = new WeakMap<SQL, Promise<void>>();

/** Share a single schema check per pool and wait for it before announcing account support. */
export function prepareAccountSchema(pool: SQL): Promise<void> {
  const pending = schemas.get(pool);
  if (pending) return pending;
  const ready = pool
    .begin(async (db) => {
      // Other replicas can start before the first DDL transaction is visible.
      if (pool.options.adapter === "postgres") await db`SELECT pg_advisory_xact_lock(2038851613)`;
      await db`CREATE TABLE IF NOT EXISTS steed_auth_challenges (
        scope TEXT NOT NULL, id TEXT NOT NULL, session_id TEXT NOT NULL,
        expires BIGINT NOT NULL, challenge TEXT NOT NULL, PRIMARY KEY (scope, id)
      )`;
      await db`CREATE TABLE IF NOT EXISTS steed_auth_owners (
        scope TEXT NOT NULL, credential_id TEXT NOT NULL, public_key TEXT NOT NULL, address TEXT NOT NULL,
        rule_id BIGINT NOT NULL, binding TEXT NOT NULL, counter BIGINT NOT NULL,
        verified INTEGER NOT NULL DEFAULT 0, revoked INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (scope, credential_id), UNIQUE (scope, public_key), UNIQUE (scope, address, rule_id)
      )`;
      await db`CREATE TABLE IF NOT EXISTS steed_auth_actions (
        scope TEXT NOT NULL, id TEXT NOT NULL, workspace_id TEXT NOT NULL, address TEXT NOT NULL,
        state TEXT NOT NULL, action TEXT NOT NULL, tx_hash TEXT, rule_id BIGINT, created_at BIGINT NOT NULL,
        PRIMARY KEY (scope, id), UNIQUE (scope, tx_hash)
      )`;
      await db`CREATE UNIQUE INDEX IF NOT EXISTS steed_auth_pending
        ON steed_auth_actions(scope, address) WHERE state = 'pending'`;
      await db`CREATE TABLE IF NOT EXISTS steed_auth_limits (
        scope TEXT NOT NULL, bucket TEXT NOT NULL, day BIGINT NOT NULL, spent INTEGER NOT NULL,
        PRIMARY KEY (scope, bucket, day)
      )`;
    })
    .catch((error) => {
      schemas.delete(pool);
      throw error;
    });
  schemas.set(pool, ready);
  return ready;
}

/**
 * Bun SQL over SQLite or PostgreSQL. Only public credential data and hashes of
 * submissions are retained. An epoch change isolates a Stellar Testnet reset.
 */
export class AccountStore {
  constructor(
    private readonly db: SQL,
    readonly scope: string,
  ) {
    requireAccount(scope.length > 0);
  }

  async challenge(sessionId: string, data: Challenge, now: number) {
    await prepareAccountSchema(this.db);
    const db = this.db;
    // Retain evidence of unused and interrupted relays for one session after
    // expiry. Neither a claimed nor an expired challenge can be used to sign in.
    await db`DELETE FROM steed_auth_challenges WHERE scope=${this.scope} AND expires<=${now - recoveryWindow}`;
    await db`INSERT INTO steed_auth_challenges(scope, id, session_id, expires, challenge)
      VALUES (${this.scope}, ${data.challengeId}, ${sessionId}, ${data.expires}, ${JSON.stringify(data)})`;
  }

  async consume(sessionId: string, challengeId: string, now: number): Promise<Challenge> {
    await prepareAccountSchema(this.db);
    const [row] = await this.db`DELETE FROM steed_auth_challenges WHERE
      scope=${this.scope} AND id=${challengeId} AND session_id=${sessionId}
      AND session_id<>'' AND expires>${now} RETURNING challenge`;
    requireAccount(row, "EXPIRED");
    return JSON.parse(row.challenge);
  }

  /** A consumed relay cannot be replayed. Its marker survives interruption during validation. */
  async beginRelay(sessionId: string, challengeId: string, now: number): Promise<Challenge> {
    await prepareAccountSchema(this.db);
    const [row] = await this.db`UPDATE steed_auth_challenges SET session_id=${relaySession(sessionId)}
      WHERE scope=${this.scope} AND id=${challengeId} AND session_id=${sessionId}
      AND session_id<>'' AND expires>${now} RETURNING challenge`;
    requireAccount(row, "EXPIRED");
    return JSON.parse(row.challenge);
  }

  /**
   * Remembers a new passkey whose account was never sent for, so that its owner can ask again with the same one. Its
   * registration was checked, and it opens nothing until the device proves again that it holds it.
   */
  async keep(workspaceId: string, candidate: Candidate, now: number) {
    await prepareAccountSchema(this.db);
    await this.db`INSERT INTO steed_auth_challenges(scope, id, session_id, expires, challenge)
      VALUES (${this.scope}, ${keptId(workspaceId, candidate.credentialId)}, '', ${now + recoveryWindow},
        ${JSON.stringify(candidate)})
      ON CONFLICT (scope, id) DO UPDATE SET expires=excluded.expires, challenge=excluded.challenge`;
  }

  async kept(workspaceId: string, credentialId: string, now: number): Promise<Candidate> {
    await prepareAccountSchema(this.db);
    const [row] = await this.db`SELECT challenge FROM steed_auth_challenges
      WHERE scope=${this.scope} AND id=${keptId(workspaceId, credentialId)} AND expires>${now}`;
    requireAccount(row, "EXPIRED");
    return JSON.parse(row.challenge);
  }

  async find(credentialId: string) {
    await prepareAccountSchema(this.db);
    const [row] = await this.db`SELECT binding, counter, verified FROM steed_auth_owners
      WHERE scope=${this.scope} AND credential_id=${credentialId} AND revoked=0`;
    requireAccount(row, "SIGN_IN");
    return ownerFromRow(row);
  }

  async owners(address: string): Promise<StoredOwner[]> {
    await prepareAccountSchema(this.db);
    const rows = await this.db`SELECT binding, counter, verified FROM steed_auth_owners
      WHERE scope=${this.scope} AND address=${address} AND revoked=0 ORDER BY rule_id`;
    return rows.map(ownerFromRow);
  }

  async verify(owner: StoredOwner, newCounter: number) {
    await prepareAccountSchema(this.db);
    const [row] = await this.db`UPDATE steed_auth_owners SET counter=${newCounter}, verified=1
      WHERE scope=${this.scope} AND credential_id=${owner.credentialId}
      AND counter=${owner.counter} AND revoked=0 RETURNING credential_id`;
    requireAccount(row, "REVOKED");
  }

  /** Only new, explicitly fenced reservations can be retired without a ledger lookup.
   * A late sender must win the complementary update in submitted() before it can broadcast. */
  private async retirePreparations(now: number) {
    const rows = await this.db`SELECT id, action FROM steed_auth_actions
      WHERE scope=${this.scope} AND state='pending' AND tx_hash IS NULL
      AND created_at<=${now - preparationWindow}`;
    for (const row of rows) {
      if (JSON.parse(row.action).awaitingHash !== true) continue;
      await this.db`UPDATE steed_auth_actions SET state='unsubmitted'
        WHERE scope=${this.scope} AND id=${row.id} AND state='pending'
        AND action=${row.action} AND tx_hash IS NULL`;
    }
  }

  /** Whether today still has room for one more account. It counts nothing: reserve() does, and has the last word. */
  async room(
    workspaceId: string,
    limits: Limits,
    now: number,
    network: string | null,
  ): Promise<boolean> {
    await prepareAccountSchema(this.db);
    const day = Math.floor(now / 86400);
    for (const [bucket, cap] of buckets("create", workspaceId, network, limits)) {
      const [row] = await this.db`SELECT spent FROM steed_auth_limits
        WHERE scope=${this.scope} AND bucket=${bucket} AND day=${day}`;
      if (Number(row?.spent ?? 0) >= cap) return false;
    }
    return true;
  }

  /** network: the caller's network address as a digest, or null when no address came with the request. */
  async reserve(
    action: PendingAction,
    limits: Limits,
    now: number,
    network: string | null,
    sessionId?: string,
  ) {
    await prepareAccountSchema(this.db);
    await this.retirePreparations(now);
    const day = Math.floor(now / 86400);
    await this.db.begin(async (db) => {
      if (sessionId) {
        // Race an expired owner check on this very row. A stale timestamp cannot
        // resurrect the request after reconciliation retired it.
        const [marker] = await db`DELETE FROM steed_auth_challenges
          WHERE scope=${this.scope} AND id=${action.operationId}
          AND session_id=${relaySession(sessionId)} AND expires>${now} RETURNING id`;
        requireAccount(marker, "EXPIRED");
      }
      // Acquire the shared daily counter first, serializing concurrent budget checks.
      for (const [bucket, cap] of buckets(action.type, action.workspaceId, network, limits)) {
        requireAccount(Number.isSafeInteger(cap) && cap > 0, "DISABLED");
        const [spent] = await db`INSERT INTO steed_auth_limits(scope, bucket, day, spent)
          VALUES (${this.scope}, ${bucket}, ${day}, 1)
          ON CONFLICT (scope, bucket, day) DO UPDATE SET spent=steed_auth_limits.spent+1
          WHERE steed_auth_limits.spent<${cap} RETURNING spent`;
        requireAccount(spent, "DISABLED");
      }
      const [total] = await db`SELECT count(*) AS amount FROM steed_auth_actions
        WHERE scope=${this.scope} AND state='pending' AND created_at>${now - flightWindow}`;
      requireAccount(Number(total.amount) < limits.concurrent, "BUSY");
      if (action.type !== "remove") {
        const { credentialId, publicKey } = action.candidate;
        const [used] = await db`SELECT 1 FROM steed_auth_owners WHERE scope=${this.scope}
          AND (credential_id=${credentialId} OR public_key=${publicKey})`;
        requireAccount(!used, "DUPLICATE");
        const pending = await db`SELECT action FROM steed_auth_actions
          WHERE scope=${this.scope} AND state='pending'`;
        for (const row of pending) {
          const prior: PendingAction = JSON.parse(row.action);
          requireAccount(
            prior.type === "remove" ||
              (prior.candidate.credentialId !== credentialId && prior.candidate.publicKey !== publicKey),
            "DUPLICATE",
          );
        }
      }
      const [claimed] =
        await db`INSERT INTO steed_auth_actions(scope, id, workspace_id, address, state, action, created_at)
        VALUES (${this.scope}, ${action.operationId}, ${action.workspaceId}, ${action.contractId},
          'pending', ${JSON.stringify(sessionId ? { ...action, awaitingHash: true } : action)}, ${now})
        ON CONFLICT DO NOTHING RETURNING id`;
      requireAccount(claimed, "BUSY");
    });
  }

  private async checkUnused(workspaceId: string, operationId: string, recovery: Recovery) {
    const { principalId, sessionId, now } = recovery;
    const [row] = await this.db`SELECT session_id, expires, challenge FROM steed_auth_challenges
      WHERE scope=${this.scope} AND id=${operationId} AND expires>${now - recoveryWindow}`;
    requireAccount(row, "SCOPE");
    const challenge: Challenge = JSON.parse(row.challenge);
    const setup = challenge.purpose === "create";
    requireAccount(
      challenge.challengeId === operationId &&
        challenge.expires === Number(row.expires) &&
        (setup
          ? principalId === null &&
            challenge.workspaceId === workspaceId &&
            [sessionId, relaySession(sessionId), retiredSetup(sessionId)].includes(row.session_id)
          : (challenge.purpose === "backup" ||
              challenge.purpose === "replacement" ||
              challenge.purpose === "remove") &&
            challenge.address === principalId) &&
        // Before workspace binding was added only the original session can attest to ownership.
        (challenge.workspaceId === undefined
          ? row.session_id === sessionId
          : challenge.workspaceId === workspaceId),
      "SCOPE",
    );
    requireAccount(challenge.expires <= now, "PENDING");
    // Compete with relay preparation on the very same row. Retiring its session
    // also blocks a late relay that captured a pre-expiry timestamp. A missing
    // row alone is never evidence, even when there is no reservation yet.
    const [retired] = await this.db`UPDATE steed_auth_challenges
      SET session_id=${setup ? retiredSetup(sessionId) : ""}, challenge=${JSON.stringify({ ...challenge, workspaceId })}
      WHERE scope=${this.scope} AND id=${operationId} AND expires=${challenge.expires}
        AND challenge=${row.challenge} AND session_id=${row.session_id}
        AND NOT EXISTS (SELECT 1 FROM steed_auth_actions WHERE scope=${this.scope} AND id=${operationId})
      RETURNING id`;
    if (retired) throw new AccountError("UNSUBMITTED");
  }

  async action(workspaceId: string, operationId: string, recovery?: Recovery): Promise<ActionStatus> {
    await prepareAccountSchema(this.db);
    if (recovery) await this.retirePreparations(recovery.now);
    const [row] = await this.db`SELECT action, state, tx_hash, rule_id FROM steed_auth_actions
      WHERE scope=${this.scope} AND workspace_id=${workspaceId} AND id=${operationId}`;
    if (!row && recovery) await this.checkUnused(workspaceId, operationId, recovery);
    requireAccount(row, "SCOPE");
    const action: PendingAction = JSON.parse(row.action);
    if (recovery && action.type !== "create")
      requireAccount(recovery.principalId === action.contractId, "SCOPE");
    if (recovery && action.type === "create" && action.setupSession)
      requireAccount(
        recovery.principalId === null && recovery.sessionId === action.setupSession,
        "SCOPE",
      );
    if (row.state === "unsubmitted") throw new AccountError("UNSUBMITTED");
    return {
      action,
      state: row.state,
      hash: row.tx_hash ?? undefined,
      ruleId: row.rule_id == null ? undefined : Number(row.rule_id),
    };
  }

  async submitted(operationId: string, hash: string, prepared?: PendingAction) {
    await prepareAccountSchema(this.db);
    requireAccount(/^[0-9a-f]{64}$/.test(hash), "INVALID");
    if (prepared) {
      requireAccount(prepared.operationId === operationId && prepared.prepared, "SCOPE");
      const { prepared: window, ...original } = prepared;
      const [row] = await this.db`UPDATE steed_auth_actions
        SET tx_hash=${hash}, action=${JSON.stringify({ ...original, prepared: window })}
        WHERE scope=${this.scope} AND id=${operationId} AND state='pending'
        AND tx_hash IS NULL AND workspace_id=${prepared.workspaceId}
        AND action=${JSON.stringify({ ...original, awaitingHash: true })}
        AND address=${prepared.contractId} RETURNING id`;
      requireAccount(row, "SCOPE");
      return;
    }
    const [row] = await this.db`UPDATE steed_auth_actions SET tx_hash=${hash}
      WHERE scope=${this.scope} AND id=${operationId} AND state='pending'
      AND (tx_hash IS NULL OR tx_hash=${hash}) RETURNING id`;
    requireAccount(row, "SCOPE");
  }

  async fail(operationId: string, expectedHash?: string) {
    await prepareAccountSchema(this.db);
    const [failed] = await this.db`UPDATE steed_auth_actions SET state='failed'
      WHERE scope=${this.scope} AND id=${operationId} AND state='pending'
      AND COALESCE(tx_hash, '')=${expectedHash ?? ""} RETURNING id`;
    requireAccount(failed, "PENDING");
  }

  async complete(action: PendingAction, owner?: StoredOwner) {
    await prepareAccountSchema(this.db);
    const ruleId = action.type === "remove" ? action.targetRuleId : owner?.ruleId;
    requireAccount(ruleId !== undefined);
    await this.db.begin(async (db) => {
      const [claimed] = await db`UPDATE steed_auth_actions SET state='confirmed', rule_id=${ruleId}
        WHERE scope=${this.scope} AND id=${action.operationId}
        AND state='pending' AND tx_hash IS NOT NULL RETURNING id`;
      if (!claimed) {
        const [prior] = await db`SELECT 1 FROM steed_auth_actions
          WHERE scope=${this.scope} AND id=${action.operationId} AND state='confirmed'
          AND address=${action.contractId} AND workspace_id=${action.workspaceId}
          AND rule_id=${ruleId}`;
        requireAccount(prior, "PENDING");
        return;
      }
      if (action.type === "remove") {
        const [removed] = await db`UPDATE steed_auth_owners SET revoked=1
          WHERE scope=${this.scope} AND address=${action.contractId} AND rule_id=${ruleId}
          AND revoked=0 RETURNING credential_id`;
        requireAccount(removed, "REVOKED");
        return;
      }
      requireAccount(owner && owner.address === action.contractId);
      const { verified, counter, ...binding } = owner;
      await db`INSERT INTO steed_auth_owners(scope, credential_id, public_key, address, rule_id, binding, counter)
        VALUES (${this.scope}, ${owner.credentialId}, ${owner.publicKey}, ${owner.address},
          ${ruleId}, ${JSON.stringify(binding)}, ${counter})`;
    });
  }
}
