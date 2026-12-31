import { sql } from "drizzle-orm";
import type { Query } from "./connection.ts";
import { digest, opaque } from "./private.ts";
import type { Scope } from "./scope.ts";
import { type Actor, ServiceError, type Session } from "./types.ts";

export function sessionMethods(scope: Scope) {
  const { epoch, db, vault, limits, now } = scope;

  function session(token: string, actor: Actor): Session {
    const { workspaceId, principalId, expiresAt, sessionId } = actor;
    return {
      token,
      actor,
      view: { workspaceId, principalId, expiresAt, csrfToken: vault.csrf(sessionId) },
    };
  }

  async function issue(q: Query, workspaceId: string, principalId: string | null): Promise<Session> {
    const token = opaque();
    const sessionId = digest(token);
    const opened = now();
    const expiresAt = opened + scope.sessionSeconds;
    await q(sql`INSERT INTO steed_session(epoch, id, workspace_id, created_at, expires_at)
      VALUES (${epoch}, ${sessionId}, ${workspaceId}, ${opened}, ${expiresAt})`);
    return session(token, { sessionId, workspaceId, principalId, expiresAt });
  }

  async function capacity(q: Query, time: number) {
    const [count] = await q<{ total: string | number }>(
      sql`SELECT COUNT(*) AS total FROM steed_workspace WHERE epoch = ${epoch} AND created_at > ${time - 60}`,
    );
    if (Number(count?.total) >= limits.sessionsPerMinute) throw new ServiceError("LIMIT_EXCEEDED");
  }

  return {
    createSession(): Promise<Session> {
      return scope.write(async (q) => {
        const opened = now();
        await capacity(q, opened);
        const id = crypto.randomUUID();
        await q(
          sql`INSERT INTO steed_workspace(epoch, id, created_at) VALUES (${epoch}, ${id}, ${opened})`,
        );
        return issue(q, id, null);
      });
    },

    async getSession(token?: string): Promise<Session | null> {
      if (!token || !/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
      const actor = await db.read((q) => scope.actor(q, digest(token)));
      return actor && session(token, actor);
    },

    async logout(actor: Actor): Promise<void> {
      await scope.write(async (q) => {
        await q(sql`DELETE FROM steed_session WHERE epoch = ${epoch} AND id = ${actor.sessionId}`);
      });
    },

    /** Only callable from a trusted verifier after a fresh challenge proves ownership. */
    upgradeSession(actor: Actor, principalId: string): Promise<Session> {
      if (!/^[CG][A-Z2-7]{55}$/.test(principalId)) throw new ServiceError("NOT_AUTHORIZED");
      return scope.write(async (q) => {
        await scope.authorize(q, actor);
        const [existing] = await q<{ id: string }>(
          sql`SELECT id FROM steed_workspace WHERE epoch = ${epoch} AND principal = ${principalId}`,
        );
        let target = existing?.id;
        if (!target && actor.principalId === null) {
          target = actor.workspaceId;
          await q(sql`UPDATE steed_workspace SET principal = ${principalId}
            WHERE epoch = ${epoch} AND id = ${target} AND principal IS NULL`);
        } else if (!target) {
          await capacity(q, now());
          target = crypto.randomUUID();
          await q(sql`INSERT INTO steed_workspace(epoch, id, principal, created_at)
            VALUES (${epoch}, ${target}, ${principalId}, ${now()})`);
        }
        await q(sql`DELETE FROM steed_session WHERE epoch = ${epoch} AND id = ${actor.sessionId}`);
        return issue(q, target, principalId);
      });
    },

    async revokeSessions(principal: string, exceptSession = ""): Promise<void> {
      await scope.write(async (q) => {
        await q(sql`DELETE FROM steed_session WHERE epoch = ${epoch} AND id <> ${exceptSession}
          AND workspace_id IN (SELECT id FROM steed_workspace
            WHERE epoch = ${epoch} AND principal = ${principal})`);
      });
    },
  };
}
