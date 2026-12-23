import { expect, test } from "bun:test";
import { createSteedAccounts, PROBLEMS } from "@steed/accounts";
import type { Ceremony } from "@steed/accounts/wire";
import { SQL } from "bun";
import { testDatabase } from "../../db/test/database";
import { AccountStore } from "../src";
import type { Challenge } from "../src/store";
import { SyntheticAuthenticator } from "./authenticator";
import { authHarness, ORIGIN } from "./harness";
import { simulatedRpc } from "./simulated-rpc";

function database() {
  const db = new SQL(testDatabase().postgresUrl ?? "sqlite://:memory:");
  const epoch = crypto.randomUUID();
  const store = new AccountStore(db, `${ORIGIN}|testnet|${epoch}`);
  return { store, epoch, db, [Symbol.asyncDispose]: () => db.close() };
}

const consent = { acceptFullOwnership: true as const };

test.serial(
  "a relay lost before delivery is cleared only by an expired unused owner challenge",
  async () => {
    await using fixture = database();
    const rpc = simulatedRpc();
    try {
      let now = Math.floor(Date.now() / 1000);
      const { profile } = authHarness({
        store: fixture.store,
        epoch: fixture.epoch,
        now: () => now,
        sponsor: rpc.sponsor,
      });
      const session = profile();
      const passkeys = new SyntheticAuthenticator();
      let drop: "request" | "response" | "check" | undefined;
      let packet: unknown;
      let relays = 0;
      const controller = createSteedAccounts({
        origin: ORIGIN,
        passkeys,
        fetch: async (url, init) => {
          if (url.endsWith("/auth/relay")) {
            relays++;
            if (drop === "request") {
              packet = JSON.parse(String(init.body));
              throw Error("Interrupted before delivery");
            }
          }
          const response = await session.fetch(url, init);
          if (drop === "check" && url.endsWith("/auth/reconcile")) throw Error("Lost check");
          if (drop === "response" && response.ok && url.endsWith("/auth/relay"))
            throw Error("Lost commit");
          return response;
        },
      });

      const { address } = await controller.createPasskey();
      const first = passkeys.chosen;
      const original = session.session()!;
      drop = "request";
      await expect(controller.addBackup(consent)).rejects.toThrow(PROBLEMS.PENDING);
      const operationId = controller.pendingOperationId!;
      expect(operationId).toBeTruthy();
      expect(controller.pendingOwnerAddress).toBe(address);
      now += 119;
      await expect(controller.reconcile()).rejects.toThrow(PROBLEMS.PENDING);
      await expect(controller.addBackup(consent)).rejects.toThrow(PROBLEMS.PENDING);
      expect(controller.pendingOperationId).toBe(operationId);
      expect(relays).toBe(2);
      expect(rpc.txs.size).toBe(1);

      // A new challenge after expiry must not destroy the only evidence.
      await controller.disconnect();
      now++;
      passkeys.chosen = first;
      await controller.signIn();
      expect(session.session()?.workspaceId).toBe(original.workspaceId);
      expect(session.session()?.csrfToken).not.toBe(original.csrfToken);
      const stranger = profile();
      stranger.start();
      expect(await (await stranger.post("reconcile", { operationId })).json()).toEqual({
        code: "SCOPE",
      });
      drop = "check";
      await expect(controller.reconcile()).rejects.toThrow(PROBLEMS.UNAVAILABLE);
      expect(controller.pendingOperationId).toBe(operationId);
      drop = undefined;
      await expect(controller.reconcile()).rejects.toThrow(PROBLEMS.UNSUBMITTED);
      expect(controller.pendingOperationId).toBeNull();
      expect(controller.confirmedChange).toBeUndefined();
      expect(controller.account?.address).toBe(address);
      expect(await (await session.post("relay", packet)).json()).toEqual({ code: "EXPIRED" });
      expect(relays).toBe(2);
      expect([...rpc.rules.keys()]).toEqual([0]);

      // Explicitly begin a fresh change, this time losing the reply after commit.
      drop = "response";
      await expect(controller.addBackup(consent)).rejects.toThrow(PROBLEMS.PENDING);
      const committedId = controller.pendingOperationId!;
      expect(committedId).not.toBe(operationId);
      now += 120;
      await controller.signIn();
      expect(await controller.reconcile()).toMatchObject({
        operationId: committedId,
        type: "add",
        ruleId: 1,
      });
      expect(rpc.txs.size).toBe(2);

      drop = "request";
      await expect(controller.revokePasskey(0)).rejects.toThrow(PROBLEMS.PENDING);
      now += 120;
      await expect(controller.reconcile()).rejects.toThrow(PROBLEMS.UNSUBMITTED);
      expect(controller.pendingOperationId).toBeNull();
      expect(await (await session.post("relay", packet)).json()).toEqual({ code: "EXPIRED" });
      expect([...rpc.rules.keys()]).toEqual([0, 1]);
      expect(rpc.txs.size).toBe(2);
      drop = undefined;
      await controller.revokePasskey(0);
      expect([...rpc.rules.keys()]).toEqual([1]);
      expect(rpc.txs.size).toBe(3);
      expect(relays).toBe(5);
    } finally {
      rpc.stop();
    }
  },
);

test("unused owner evidence is scoped, single-use and bounded, including legacy challenges", async () => {
  await using fixture = database();
  const { store, db } = fixture;
  const sessionId = "original-session";
  const workspaceId = "owner-workspace";
  const owner = "owner";
  const afterExpiry = { sessionId, principalId: owner, now: 120 };
  const replacement = { purpose: "replacement", address: owner, ruleId: 0 } as const;
  const issue = async (ceremony: Ceremony = replacement, legacy = false) => {
    const challenge: Challenge = {
      ...ceremony,
      workspaceId: legacy ? undefined : workspaceId,
      challengeId: crypto.randomUUID(),
      nonce: crypto.randomUUID(),
      expires: 120,
    };
    await store.challenge(sessionId, challenge, 0);
    return challenge.challengeId;
  };

  const id = await issue();
  const check = (operationId: string) => store.action(workspaceId, operationId, afterExpiry);
  await expect(store.action("other", id, afterExpiry)).rejects.toThrow(PROBLEMS.SCOPE);
  await expect(store.action(workspaceId, id, { ...afterExpiry, principalId: "other" })).rejects.toThrow(
    PROBLEMS.SCOPE,
  );
  await expect(check(crypto.randomUUID())).rejects.toThrow(PROBLEMS.SCOPE);
  await expect(check(await issue({ purpose: "login", address: owner }))).rejects.toThrow(PROBLEMS.SCOPE);
  await expect(check(await issue({ purpose: "create" }))).rejects.toThrow(PROBLEMS.SCOPE);
  const consumed = await issue();
  await store.consume(sessionId, consumed, 119);
  await expect(check(consumed)).rejects.toThrow(PROBLEMS.SCOPE);
  await expect(store.consume(sessionId, consumed, 119)).rejects.toThrow(PROBLEMS.EXPIRED);
  await expect(store.consume(sessionId, id, 120)).rejects.toThrow(PROBLEMS.EXPIRED);
  await expect(check(id)).rejects.toThrow(PROBLEMS.UNSUBMITTED);
  // Even a relay with a stale timestamp cannot consume a retired request.
  await expect(store.consume(sessionId, id, 119)).rejects.toThrow(PROBLEMS.EXPIRED);
  await expect(check(id)).rejects.toThrow(PROBLEMS.UNSUBMITTED);
  const legacy = await issue(replacement, true);
  await expect(
    store.action(workspaceId, legacy, { ...afterExpiry, sessionId: "other" }),
  ).rejects.toThrow(PROBLEMS.SCOPE);
  await expect(check(legacy)).rejects.toThrow(PROBLEMS.UNSUBMITTED);

  // A relay that arrived just before the deadline competes with the expiry
  // check. Only one may claim the original challenge.
  const racing = await issue();
  const [checked, relay] = await Promise.allSettled([
    check(racing),
    store.consume(sessionId, racing, 119),
  ]);
  expect(checked).toMatchObject({
    status: "rejected",
    reason: { code: relay.status === "fulfilled" ? "SCOPE" : "UNSUBMITTED" },
  });
  if (relay.status === "rejected") expect(relay.reason.code).toBe("EXPIRED");
  await expect(store.consume(sessionId, racing, 119)).rejects.toThrow(PROBLEMS.EXPIRED);

  // Even a conflicting reservation in a different workspace rules out a
  // negative verdict. Neither the action nor the other workspace is disclosed.
  const conflict = await issue();
  await db`INSERT INTO steed_auth_actions(scope, id, workspace_id, address, state, action, created_at)
    VALUES (${store.scope}, ${conflict}, 'another', 'address', 'pending', '{}', 119)`;
  await expect(check(conflict)).rejects.toThrow(PROBLEMS.SCOPE);

  const stale = await issue();
  await expect(store.action(workspaceId, stale, { ...afterExpiry, now: 3720 })).rejects.toThrow(
    PROBLEMS.SCOPE,
  );
  await store.challenge(
    sessionId,
    {
      challengeId: crypto.randomUUID(),
      nonce: "login",
      purpose: "login",
      expires: 3840,
    },
    3720,
  );
  const remaining = await db`SELECT id FROM steed_auth_challenges WHERE scope=${store.scope}`;
  expect(remaining).toHaveLength(1);
});
