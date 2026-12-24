import { sql } from "drizzle-orm";
import { type Connection, lockEpoch, pgConnection, type Query, sqliteConnection } from "./connection.ts";
import { migrate } from "./migrations.ts";
import { equalToken, localKey, vault } from "./private.ts";
import { checkedSponsorship, type Sponsorship, tightenSponsorship } from "./sponsorship.ts";
import { type Actor, type Limits, ServiceError } from "./types.ts";

export interface StoreOptions {
  sqlitePath?: string;
  postgresUrl?: string;
  encryptionKey?: Uint8Array;
  epoch?: string;
  network?: "local" | "testnet";
  clock?: () => number;
  sessionSeconds?: number;
  leaseSeconds?: number;
  limits?: Partial<Limits>;
  sponsorship?: Sponsorship;
}

export const defaults: Limits = {
  sessionsPerMinute: 120,
  activePerWorkspace: 6,
  activeGlobal: 60,
  startsPerHour: 30,
  globalStartsPerHour: 600,
  commandsPerMinute: 60,
};

export class Scope {
  readonly epoch: string;
  readonly network: "local" | "testnet";
  readonly db: Connection;
  readonly vault: ReturnType<typeof vault>;
  readonly limits: Limits;
  readonly sponsorship?: Sponsorship;
  readonly sessionSeconds: number;
  readonly leaseSeconds: number;
  readonly now: () => number;

  constructor(options: StoreOptions) {
    this.network = options.network ?? "local";
    this.epoch = options.epoch ?? "local-v1";
    if (!/^[a-zA-Z0-9:_.-]{1,96}$/.test(this.epoch)) throw new Error("Invalid deployment epoch");
    if (options.postgresUrl && options.sqlitePath) throw new Error("Choose one database");
    if (this.network === "testnet" && (!options.epoch || !options.encryptionKey)) {
      throw new Error("A Testnet deployment requires an explicit epoch and encryption key");
    }
    if (options.postgresUrl && !options.encryptionKey) {
      throw new Error("PostgreSQL requires an external data key");
    }
    this.limits = { ...defaults, ...options.limits };
    if (options.sponsorship !== undefined) {
      if (this.network !== "testnet") throw Error("Public sponsorship requires Testnet");
      this.sponsorship = checkedSponsorship(options.sponsorship);
    }
    this.sessionSeconds = options.sessionSeconds ?? 3600;
    this.leaseSeconds = options.leaseSeconds ?? 45;
    for (const limit of [this.sessionSeconds, this.leaseSeconds, ...Object.values(this.limits)]) {
      if (!Number.isSafeInteger(limit) || limit <= 0) throw new Error("Invalid service limit");
    }
    this.now = options.clock ?? (() => Math.floor(Date.now() / 1000));
    const localPath = options.sqlitePath ?? ".steed/steed.sqlite";
    this.vault = vault(options.encryptionKey ?? localKey(localPath), this.epoch);
    this.db = options.postgresUrl ? pgConnection(options.postgresUrl) : sqliteConnection(localPath);
  }

  async initialize(): Promise<void> {
    try {
      await migrate(this.db);
      await this.db.write(async (q) => {
        await q(sql`INSERT INTO steed_epoch(epoch, network, key_check)
          VALUES (${this.epoch}, ${this.network}, ${this.vault.keyCheck})
          ON CONFLICT(epoch) DO NOTHING`);
        const [saved] = await q<{ network: string; key_check: string }>(
          sql`SELECT network, key_check FROM steed_epoch WHERE epoch = ${this.epoch}`,
        );
        if (
          !saved ||
          saved.network !== this.network ||
          !equalToken(saved.key_check, this.vault.keyCheck)
        ) {
          throw new Error("Network or data key does not match this deployment");
        }
        if (this.sponsorship) {
          const { sponsorship } = await lockEpoch(q, this.epoch);
          const policy = JSON.stringify(tightenSponsorship(sponsorship, this.sponsorship));
          if (policy !== sponsorship)
            await q(sql`UPDATE steed_epoch SET sponsorship = ${policy} WHERE epoch = ${this.epoch}`);
        }
      });
    } catch (error) {
      await this.db.close();
      throw error;
    }
  }

  write<T>(work: (query: Query, paused: boolean, sponsorship: string | null) => Promise<T>): Promise<T> {
    return this.db.write(async (query) => {
      const { paused, sponsorship } = await lockEpoch(query, this.epoch);
      return work(query, paused, sponsorship);
    });
  }

  async actor(q: Query, sessionId: string): Promise<Actor | null> {
    const [row] = await q<{
      workspace_id: string;
      principal: string | null;
      expires_at: string | number;
    }>(
      sql`SELECT s.workspace_id, s.expires_at, w.principal FROM steed_session s
      JOIN steed_workspace w ON w.epoch = s.epoch AND w.id = s.workspace_id
      WHERE s.epoch = ${this.epoch} AND s.id = ${sessionId} AND s.expires_at > ${this.now()}`,
    );
    if (!row) return null;
    return {
      workspaceId: row.workspace_id,
      principalId: row.principal,
      sessionId,
      expiresAt: Number(row.expires_at),
    };
  }

  async authorize(q: Query, actor: Actor): Promise<void> {
    const actual = await this.actor(q, actor.sessionId);
    if (
      !actual ||
      actor.workspaceId !== actual.workspaceId ||
      actor.principalId !== actual.principalId
    ) {
      throw new ServiceError("NO_SESSION");
    }
  }
}
