import { expect, test } from "bun:test";
import { createSteedAccounts, PROBLEMS } from "@steed/accounts";
import type { Ceremony } from "@steed/accounts/wire";
import { Address, rpc as sdkRpc, type xdr } from "@stellar/stellar-sdk";
import { SQL } from "bun";
import { testDatabase } from "../../db/test/database";
import { AccountStore, testnetLedger } from "../src";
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

for (const interruption of ["challenge", "reservation"] as const) {
  test.serial(
    `retiring a stalled ${interruption} fences the late sender and preserves quota`,
    async () => {
      await using fixture = database();
      const rpc = simulatedRpc();
      const stalled = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      try {
        const start = Math.floor(Date.now() / 1000);
        // Keep both ends of the test within the same quota day.
        let now = start % 86400 >= 86280 ? start + 120 : start;
        let interrupt = false;
        const wait = async () => {
          stalled.resolve();
          await resume.promise;
        };
        const reserve = fixture.store.reserve.bind(fixture.store);
        fixture.store.reserve = async (...args) => {
          if (interrupt && interruption === "challenge") await wait();
          return reserve(...args);
        };
        const { profile } = authHarness({
          store: fixture.store,
          epoch: fixture.epoch,
          now: () => now,
          limits: { concurrent: 1, globalPerDay: interruption === "reservation" ? 3 : 2 },
          sponsor: async (request) => {
            if (interrupt && interruption === "reservation") await wait();
            return rpc.sponsor(request);
          },
        });
        const session = profile();
        let late: Promise<Response> | undefined;
        const controller = createSteedAccounts({
          origin: ORIGIN,
          passkeys: new SyntheticAuthenticator(),
          fetch: async (url, init) => {
            if (interrupt && url.endsWith("/auth/relay")) {
              late = session.fetch(url, init);
              await stalled.promise;
              throw Error("Connection lost");
            }
            return session.fetch(url, init);
          },
        });
        await controller.createPasskey();
        interrupt = true;
        await expect(controller.addBackup(consent)).rejects.toThrow(PROBLEMS.PENDING);
        const operationId = controller.pendingOperationId!;
        expect(operationId).toBeTruthy();
        const stranger = profile();
        stranger.start();
        expect(await (await stranger.post("reconcile", { operationId })).json()).toEqual({
          code: "SCOPE",
        });
        now += 119;
        await expect(controller.reconcile()).rejects.toThrow(PROBLEMS.PENDING);
        now++;
        await expect(controller.reconcile()).rejects.toThrow(PROBLEMS.UNSUBMITTED);
        expect(controller.pendingOperationId).toBeNull();
        interrupt = false;
        resume.resolve();
        expect((await late!)?.ok).toBe(false);
        expect(rpc.txs.size).toBe(1);
        expect([...rpc.rules.keys()]).toEqual([0]);
        await controller.addBackup(consent);
        expect([...rpc.rules.keys()]).toEqual([0, 1]);
        await expect(controller.revokePasskey(0)).rejects.toThrow(PROBLEMS.DISABLED);
        expect(rpc.txs.size).toBe(2);
      } finally {
        resume.resolve();
        rpc.stop();
      }
    },
  );
}

test.serial(
  "a lost successful submission reconciles by exact envelope only, without a second relay",
  async () => {
    await using fixture = database();
    const rpc = simulatedRpc();
    try {
      const send = rpc.server.sendTransaction.bind(rpc.server);
      let sends = 0;
      rpc.server.sendTransaction = async (envelope) => {
        sends++;
        const result = await send(envelope);
        if (sends === 2) throw Error("Connection lost after submission");
        return result;
      };
      const { profile } = authHarness({
        store: fixture.store,
        epoch: fixture.epoch,
        sponsor: rpc.sponsor,
        ledger: testnetLedger(rpc.server),
      });
      const session = profile();
      const controller = createSteedAccounts({
        origin: ORIGIN,
        passkeys: new SyntheticAuthenticator(),
        fetch: session.fetch,
      });
      const { address } = await controller.createPasskey();
      await expect(controller.addBackup(consent)).rejects.toThrow(PROBLEMS.PENDING);
      const operationId = controller.pendingOperationId!;
      const record = await fixture.store.action(session.session()!.workspaceId, operationId);
      const submitted = rpc.txs.get(record.hash!);
      if (submitted?.status !== sdkRpc.Api.GetTransactionStatus.SUCCESS) throw Error("Expected success");
      const initial = [...rpc.txs.values()][0];
      if (initial?.status !== sdkRpc.Api.GetTransactionStatus.SUCCESS) throw Error("Expected setup");
      expect(record.action.prepared?.ledger).toBe(initial.ledger);
      expect((await fixture.store.owners(address)).length).toBe(1);
      for (const mutation of [
        { txHash: initial.txHash },
        { ledger: initial.ledger },
        { feeBump: true },
        { envelopeXdr: initial.envelopeXdr },
        { returnValue: undefined },
        { status: sdkRpc.Api.GetTransactionStatus.FAILED },
        {
          status: sdkRpc.Api.GetTransactionStatus.FAILED,
          envelopeXdr: initial.envelopeXdr,
          resultXdr: { result: { type: "txFailed" } },
        },
      ]) {
        rpc.server.pollTransaction = async () =>
          ({ ...submitted, ...mutation }) as sdkRpc.Api.GetTransactionResponse;
        await expect(controller.reconcile()).rejects.toThrow(PROBLEMS.PENDING);
        expect(controller.pendingOperationId).toBe(operationId);
        expect((await fixture.store.owners(address)).length).toBe(1);
      }
      rpc.server.pollTransaction = async () => submitted;
      expect(await controller.reconcile()).toMatchObject({
        hash: record.hash,
        operationId,
        address,
        ruleId: 1,
      });
      expect(controller.pendingOperationId).toBeNull();
      expect(await fixture.store.owners(address)).toHaveLength(2);
      expect(sends).toBe(2);
      await controller.signIn();
      expect(controller.account?.address).toBe(address);
    } finally {
      rpc.stop();
    }
  },
);

test.serial(
  "a saved hash with uncertain finality stays pending until Testnet proves it expired unused or never made",
  async () => {
    await using fixture = database();
    const rpc = simulatedRpc();
    try {
      const send = rpc.server.sendTransaction.bind(rpc.server);
      let sends = 0;
      rpc.server.sendTransaction = async (envelope) => {
        if (++sends === 1) throw Error("Stopped before reaching the ledger");
        return send(envelope);
      };
      let now = Math.floor(Date.now() / 1000);
      const ledger = testnetLedger(rpc.server, () => now);
      const { profile } = authHarness({
        store: fixture.store,
        epoch: fixture.epoch,
        limits: { concurrent: 1 },
        sponsor: rpc.sponsor,
        ledger,
      });
      const session = profile();
      const controller = createSteedAccounts({
        origin: ORIGIN,
        passkeys: new SyntheticAuthenticator(),
        fetch: session.fetch,
      });
      await expect(controller.createPasskey()).rejects.toThrow(PROBLEMS.PENDING);
      const operationId = controller.pendingOperationId!;
      const workspaceId = session.session()!.workspaceId;
      const { action, hash } = await fixture.store.action(workspaceId, operationId);
      if (!action.prepared || !hash) throw Error("Missing preparation");
      if (action.type !== "create" || !action.setupSession) throw Error("Missing guest binding");
      await expect(
        fixture.store.action(workspaceId, operationId, {
          principalId: null,
          sessionId: "different-guest",
          now,
        }),
      ).rejects.toThrow(PROBLEMS.SCOPE);
      const prepared = action.prepared;
      now = prepared.maxTime + 60;
      const missing: sdkRpc.Api.GetMissingTransactionResponse = {
        status: sdkRpc.Api.GetTransactionStatus.NOT_FOUND,
        txHash: hash,
        oldestLedger: prepared.ledger,
        latestLedger: prepared.ledger + 15,
        oldestLedgerCloseTime: prepared.maxTime - 50,
        latestLedgerCloseTime: prepared.maxTime + 1,
      };
      rpc.state.ledger = action.expiryLedger + 1;
      let sequence = BigInt(prepared.sequence) - 1n;
      let latestLedger = missing.latestLedger;
      /** Whether Testnet holds the company's own contract. null: it does not say. */
      let there: boolean | null = null;
      rpc.server.getLedgerEntries = async (key) => {
        if (key?.type === "contractData") {
          if (there === null) throw Error("No answer");
          expect(Address.fromScAddress(key.contractData.contract).toString()).toBe(action.contractId);
          return { entries: there ? [{ key } as sdkRpc.Api.LedgerEntryResult] : [], latestLedger };
        }
        if (key?.type !== "account") throw Error("Expected payer");
        const entry = {
          key,
          val: { type: "account", account: { accountId: key.account.accountId, seqNum: sequence } },
          lastModifiedLedgerSeq: prepared.ledger,
        } as sdkRpc.Api.LedgerEntryResult;
        return { entries: [entry], latestLedger };
      };
      const pending = async () => {
        await expect(controller.reconcile()).rejects.toThrow(PROBLEMS.PENDING);
        expect(controller.pendingOperationId).toBe(operationId);
        expect(sends).toBe(1);
        expect(rpc.txs.size).toBe(0);
      };
      for (const mutation of [
        { oldestLedger: prepared.ledger + 1 },
        { latestLedgerCloseTime: prepared.maxTime },
        { latestLedgerCloseTime: now + 1 },
        { txHash: "0".repeat(64) },
        { oldestLedgerCloseTime: Number.NaN },
      ]) {
        rpc.server.pollTransaction = async () => ({ ...missing, ...mutation });
        await pending();
      }
      rpc.server.pollTransaction = async () => missing;
      await expect(ledger.confirm({ ...action, hash, prepared: undefined })).rejects.toThrow(
        PROBLEMS.PENDING,
      );
      // Another transaction took its number. Then only the company itself says whether it was made.
      sequence++;
      await pending();
      there = true;
      await pending();
      there = false;
      latestLedger--;
      await pending();
      latestLedger++;
      await expect(ledger.confirm({ ...action, type: "add", hash })).rejects.toThrow(PROBLEMS.PENDING);
      await expect(ledger.confirm({ ...action, hash })).rejects.toThrow(PROBLEMS.INVALID);
      there = null;
      sequence--;
      latestLedger--;
      await pending();
      latestLedger++;
      await expect(controller.reconcile()).rejects.toThrow(PROBLEMS.INVALID);
      expect(controller.pendingOperationId).toBeNull();
      expect((await fixture.store.action(workspaceId, operationId)).state).toBe("failed");
      expect(sends).toBe(1);
      expect(rpc.txs.size).toBe(0);
      rpc.server.pollTransaction = async (id) => rpc.txs.get(id)!;
      await controller.createPasskey();
      expect(sends).toBe(2);
      expect(rpc.txs.size).toBe(1);
    } finally {
      rpc.stop();
    }
  },
);

test.serial(
  "a matching failed ledger result releases only the original hash and creates no owner",
  async () => {
    await using fixture = database();
    const rpc = simulatedRpc();
    try {
      let envelopeXdr: xdr.TransactionEnvelope | undefined;
      rpc.server.sendTransaction = async (envelope) => {
        envelopeXdr = envelope.toEnvelope();
        throw Error("Lost response");
      };
      const { profile } = authHarness({
        store: fixture.store,
        epoch: fixture.epoch,
        sponsor: rpc.sponsor,
        ledger: testnetLedger(rpc.server),
      });
      const session = profile();
      const controller = createSteedAccounts({
        origin: ORIGIN,
        passkeys: new SyntheticAuthenticator(),
        fetch: session.fetch,
      });
      await expect(controller.createPasskey()).rejects.toThrow(PROBLEMS.PENDING);
      const operationId = controller.pendingOperationId!;
      const workspaceId = session.session()!.workspaceId;
      const { action, hash } = await fixture.store.action(workspaceId, operationId);
      expect(envelopeXdr).toBeDefined();
      expect(hash).toBeTruthy();
      await expect(fixture.store.fail(operationId)).rejects.toThrow(PROBLEMS.PENDING);
      await expect(fixture.store.fail(operationId, "0".repeat(64))).rejects.toThrow(PROBLEMS.PENDING);
      rpc.server.pollTransaction = async () =>
        ({
          status: sdkRpc.Api.GetTransactionStatus.FAILED,
          ledger: rpc.state.ledger + 1,
          feeBump: false,
          txHash: hash,
          envelopeXdr,
          resultXdr: { result: { type: "txFailed" } },
        }) as sdkRpc.Api.GetTransactionResponse;
      await expect(controller.reconcile()).rejects.toThrow(PROBLEMS.INVALID);
      expect(controller.pendingOperationId).toBeNull();
      expect((await fixture.store.action(workspaceId, operationId)).state).toBe("failed");
      expect(await fixture.store.owners(action.contractId)).toHaveLength(0);
      expect(rpc.rules.size).toBe(0);
    } finally {
      rpc.stop();
    }
  },
);

test("interrupted registration stays guest-bound and pre-fence reservations never expire by age", async () => {
  await using fixture = database();
  const { store, db } = fixture;
  const workspaceId = "guest";
  const sessionId = "guest-session";
  const operationId = crypto.randomUUID();
  const registration: Challenge = {
    purpose: "create",
    workspaceId,
    challengeId: operationId,
    nonce: crypto.randomUUID(),
    expires: 120,
  };
  await store.challenge(sessionId, registration, 0);
  await store.beginRelay(sessionId, operationId, 10);
  await expect(store.beginRelay(sessionId, operationId, 11)).rejects.toThrow(PROBLEMS.EXPIRED);
  const recovery = { sessionId, principalId: null, now: 120 };
  await expect(
    store.action(workspaceId, operationId, { ...recovery, sessionId: "other" }),
  ).rejects.toThrow(PROBLEMS.SCOPE);
  await expect(store.action(workspaceId, operationId, recovery)).rejects.toThrow(PROBLEMS.UNSUBMITTED);
  await expect(store.action(workspaceId, operationId, recovery)).rejects.toThrow(PROBLEMS.UNSUBMITTED);
  await expect(
    store.action(workspaceId, operationId, { ...recovery, sessionId: "other" }),
  ).rejects.toThrow(PROBLEMS.SCOPE);
  await expect(store.beginRelay(sessionId, operationId, 11)).rejects.toThrow(PROBLEMS.EXPIRED);
  const legacy = crypto.randomUUID();
  await db`INSERT INTO steed_auth_actions(scope, id, workspace_id, address, state, action, created_at)
    VALUES (${store.scope}, ${legacy}, ${workspaceId}, 'address', 'pending', '{"type":"create"}', 0)`;
  const status = await store.action(workspaceId, legacy, { ...recovery, now: 3600 });
  expect(status.state).toBe("pending");
  expect(status.hash).toBeUndefined();
});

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
