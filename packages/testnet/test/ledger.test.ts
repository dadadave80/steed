import { expect, test } from "bun:test";
import { unsignedApproval, unsignedRevocation } from "@steed/accounts/protocol";
import {
  type Action,
  asHex,
  type ChainJob,
  type JobSpec,
  jobId,
  paymentTicket,
  termsHash,
} from "@steed/chain";
import type { Attempt, ExecutionInput } from "@steed/db";
import { type Call, createEngine, derive, releaseDir, type SavedState } from "@steed/engine";
import { missionWitness, REFERENCE } from "@steed/mission";
import {
  missionEvidenceRoot,
  missionPolicyRoot,
  type ProofRequest,
  paymentEvidenceRoot,
  paymentPolicyRoot,
  validBundle,
} from "@steed/prover";
import { prove, verifyProof } from "@steed/prover/engine";
import { proofBundle, type Source, statement, TERMS, TESTNET, XLM } from "@steed/schema";
import { checkReceipt } from "@steed/sdk";
import { gatewayFundingEffects, invocationEffects, testnetRpc } from "@steed/sdk/rpc";
import {
  Address,
  authorizeEntry,
  Keypair,
  Networks,
  type rpc,
  scValToNative,
  Transaction,
  xdr,
} from "@stellar/stellar-sdk";
import { createTestnetLedger } from "../src/index.ts";
import { contextFor, externalRefund, type Fixture, scenario } from "./fixture.ts";
import { admission, gateway, upgraded } from "./gateway.ts";

function proposal(f: Fixture, source: Source, owner = f.options.deployment.sponsor) {
  const { deployment: d, authorities: a } = f.options;
  const nonce = asHex(crypto.getRandomValues(new Uint8Array(32)));
  const id = jobId(d.core, d.sponsor, nonce);
  const salt = (index: number) => derive(a.secret, "ticket", id, String(index));
  const tickets =
    source === "simulator"
      ? []
      : a.recipients.map((to, index) => paymentTicket(id, index, to, salt(index)));
  const policySalt = derive(a.secret, source === "simulator" ? "route" : "roster", id);
  const policyRoot =
    source === "simulator"
      ? missionPolicyRoot(REFERENCE, policySalt)
      : paymentPolicyRoot(tickets, policySalt);
  const plan: JobSpec = {
    owner,
    source,
    nonce,
    tickets,
    policyRoot,
    sponsor: d.sponsor,
    operator: d.payee,
    worker: d.worker,
    workSeconds: TERMS.workSeconds,
    filingSeconds: TERMS.filingSeconds,
  };
  const fund: Call = { action: { method: "fund", plan } };
  function payment(index: number): Call {
    return { action: { method: "pay_once", id, index, to: a.recipients[index]!, salt: salt(index) } };
  }
  const terms = termsHash(id, plan);
  function seal(deviation = true) {
    const at = f.controls.now;
    const witness = missionWitness(deviation, policySalt, derive(a.secret, "flight", id));
    const root = missionEvidenceRoot(witness.samples, witness.evidenceSalt);
    const message = (domain: "flight" | "dock") =>
      Buffer.from(
        statement(
          domain,
          { id, termsHash: terms },
          {
            count: 1,
            root,
            observedAt: at,
          },
        ),
        "hex",
      );
    const action: Action = {
      method: "seal",
      id,
      root,
      at,
      sensor: asHex(a.sensor.sign(message("flight"))),
      dock: asHex(a.dock.sign(message("dock"))),
    };
    return { action, witness };
  }
  function observe(count: number) {
    const at = f.controls.now;
    const root = paymentEvidenceRoot(tickets.slice(0, count));
    const message = statement("observer", { id, termsHash: terms }, { count, root, observedAt: at });
    const action: Action = {
      method: "observe",
      id,
      root,
      count,
      at,
      signature: asHex(a.observer.sign(Buffer.from(message, "hex"))),
    };
    return { action };
  }
  async function claim(
    job: ChainJob,
    witness: ProofRequest["witness"] = {
      policy: "payments",
      tickets,
      policySalt,
      records: tickets.slice(0, job.count),
    },
  ): Promise<Call> {
    const load = (suffix: string) => Bun.file(`${releaseDir}/${witness.policy}.${suffix}`).bytes();
    const bundle = proofBundle.parse(
      await prove(
        { witness, context: contextFor(id, job) },
        {
          vk: f.options.keys[witness.policy],
          wasm: await load("wasm"),
          zkey: await load("zkey"),
        },
      ),
    );
    return { action: { method: "claim", id, prior: job.revision, bundle } };
  }
  return { id, plan, fund, payment, seal, observe, claim, terms };
}

test("Find a permissionless close by immutable row ledger and exact settlement topics only", () =>
  scenario(async (f) => {
    const { id, fund } = proposal(f, "simulator");
    const original = await f.perform(id, fund);
    const { server, deployment } = f.options;
    const rpc = testnetRpc(server, deployment);
    f.controls.now = Number(original.job.claim_end);
    const { indexed, page, requests, hash } = await externalRefund(f, id);
    const result = await rpc.findClose(id, 1);
    expect(result.confirmed).toEqual({
      hash,
      ledger: indexed.ledger,
      closedAt: f.controls.now,
      eventIndex: 1,
    });
    expect(result.row.refunded).toBe(100n * XLM);
    expect(requests).toEqual([
      {
        startLedger: indexed.ledger,
        endLedger: indexed.ledger + 1,
        limit: 2,
        filters: [
          {
            type: "contract",
            contractIds: [deployment.core],
            topics: [
              [
                xdr.ScVal.scvSymbol("settled"),
                xdr.ScVal.scvBytes(Buffer.from(id, "hex")),
                xdr.ScVal.scvU32(1),
              ].map((v) => v.toXdr("base64")),
            ],
          },
        ],
      },
    ]);
    const absent = { code: "HISTORY_UNAVAILABLE" };
    const mismatch = { code: "SETTLEMENT_MISMATCH" };
    page.events = [];
    await expect(rpc.findClose(id, 1)).rejects.toMatchObject(absent);
    for (const events of [
      [indexed, indexed],
      [{ ...indexed, ledger: indexed.ledger - 1 }],
      [{ ...indexed, contractId: undefined }],
      [{ ...indexed, topic: indexed.topic.slice(0, 2) }],
      [{ ...indexed, value: xdr.ScVal.scvVoid() }],
      [{ ...indexed, inSuccessfulContractCall: false }],
      [{ ...indexed, txHash: original.effects[0]!.confirmed!.hash }],
    ]) {
      page.events = events;
      await expect(rpc.findClose(id, 1)).rejects.toMatchObject(mismatch);
    }
    page.events = [indexed];
    f.controls.hidden = true;
    await expect(rpc.findClose(id, 1)).rejects.toMatchObject(absent);
    f.controls.hidden = false;
    f.controls.code = true;
    await expect(rpc.findClose(id, 1)).rejects.toMatchObject({ code: "ARTIFACT_MISMATCH" });
    f.controls.code = false;
    delete server.getEvents;
    await expect(rpc.findClose(id, 1)).rejects.toMatchObject(absent);
    expect(f.signed).toHaveLength(2);
  }));

test("An indexed refund with the wrong recipient balance delta cannot complete a fresh close", () =>
  scenario(async (f) => {
    const { id, fund } = proposal(f, "contract");
    const original = await f.perform(id, fund);
    f.advance(Number(original.job.claim_end));
    f.controls.credit = true;
    await externalRefund(f, id);
    f.swap(await f.start());
    const close = { action: { method: "close", id } } as const;
    await expect(f.perform(id, close)).rejects.toMatchObject({ code: "UNTRUSTED_EVIDENCE" });
    expect(await f.context().effects.progress!()).toEqual([]);
    expect(f.signed).toHaveLength(2);
  }));

test("gateway · an explicit policy wraps only funding and preserves direct core action history", async () => {
  await scenario(async (f) => {
    const a = admission(f);
    const { id, fund, payment } = proposal(f, "contract");
    if (fund.action.method !== "fund") throw Error("Expected fund");
    await a.ledger.verifyDeployment();
    expect(a.controls.reads).toBe(0);
    const result = await a.perform(id, fund);
    expect(result.history[0]?.method).toBe("fund");
    expect(result.history[0]?.args).toHaveLength(1);
    expect(result.effects[0]?.confirmed?.eventIndex).toBe(1);
    const tx = f.transactions.get(asHex(f.signed[0]!.hash()))!;
    const pin = f.options.deployment;
    const action = fund.action;
    const op = f.signed[0]!.operations[0]!;
    if (op.type !== "invokeHostFunction" || op.func.type !== "hostFunctionTypeInvokeContract")
      throw Error("Expected contract");
    const root = op.func.invokeContract;
    expect(Address.fromScAddress(root.contractAddress).toString()).toBe(gateway.address);
    expect(root.args[0]?.toXdr("hex")).toBe(result.history[0]!.args[0]!);
    expect(asHex(scValToNative(root.args[1]!))).toBe(gateway.policyHash);
    const nested = op.auth![0]!.rootInvocation.subInvocations[0]!;
    const paymentGrant = nested.subInvocations[0]!.function;
    if (
      nested.function.type !== "sorobanAuthorizedFunctionTypeContractFn" ||
      paymentGrant.type !== "sorobanAuthorizedFunctionTypeContractFn"
    )
      throw Error("Expected transfer grant");
    expect(Address.fromScAddress(nested.function.contractFn.contractAddress).toString()).toBe(pin.core);
    expect(paymentGrant.contractFn.args.map((v) => scValToNative(v))).toEqual([
      pin.sponsor,
      pin.core,
      44n * XLM,
    ]);
    expect(gatewayFundingEffects(tx, pin, action, gateway).events).toHaveLength(3);
    expect(() => gatewayFundingEffects(tx, pin, action, upgraded)).toThrow();
    expect(() =>
      gatewayFundingEffects(tx, pin, { ...action, plan: { ...action.plan, workSeconds: 42 } }, gateway),
    ).toThrow();
    expect(() => invocationEffects(tx, pin, action)).toThrow();
    expect(a.controls.reads).toBe(1);
    a.controls.offline = true;
    expect((await a.perform(id, payment(0))).job.count).toBe(1);
    expect(a.controls.reads).toBe(1);
  });
});

test("gateway · malformed and aliased pins cannot silently authorize a direct call", async () => {
  await scenario(async (f) => {
    const a = admission(f);
    const { id, fund } = proposal(f, "simulator");
    const d = f.options.deployment;
    for (const patch of [
      ...[d.core, d.mission.verifier, d.payments.verifier, d.asset, d.payee, "bad"].map((address) => ({
        address,
      })),
      { wasmHash: d.coreHash },
      { wasmHash: "00".repeat(32) },
      { wasmHash: "a".repeat(63) },
      { policyHash: gateway.wasmHash },
      { policyHash: d.verifierHash },
      { policyHash: "FF".repeat(32) },
    ]) {
      const broken = a.withPin({ ...gateway, ...patch });
      await expect(broken.perform(id, fund)).rejects.toMatchObject({ code: "ARTIFACT_MISMATCH" });
    }
    expect(a.controls.reads).toBe(0);
    expect(f.controls.simulated).toBe(0);
    expect(f.signed).toHaveLength(0);
  });
});

test("gateway · direct Wasm, tag, policy bytes, TTL, grants and footprint are enforced before signing", async () => {
  await scenario(async (f) => {
    const a = admission(f);
    const { id, fund } = proposal(f, "observer");
    for (const flag of [
      "wrongCode",
      "wrongPolicy",
      "reference",
      "wrongInstance",
      "wrongTag",
      "expired",
      "missing",
      "upgraded",
    ] as const) {
      a.controls[flag] = true;
      await expect(a.perform(id, fund)).rejects.toMatchObject({ code: "ARTIFACT_MISMATCH" });
      a.controls[flag] = false;
    }
    expect(f.controls.simulated).toBe(0);
    a.controls.incompleteFootprint = true;
    await expect(a.perform(id, fund)).rejects.toMatchObject({ code: "ARTIFACT_MISMATCH" });
    a.controls.incompleteFootprint = false;
    f.controls.extraAuth = true;
    await expect(a.perform(id, fund)).rejects.toMatchObject({ code: "NOT_AUTHORIZED" });
    f.controls.extraAuth = false;
    f.controls.rejectSimulation = true;
    await expect(a.perform(id, fund)).rejects.toMatchObject({ code: "UNTRUSTED_EVIDENCE" });
    expect(f.signed).toHaveLength(0);
    await expect(f.perform(id, fund)).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
    f.controls.rejectSimulation = false;
    a.controls.upgraded = true;
    await a.withPin(upgraded).perform(id, fund);
    expect(f.signed).toHaveLength(1);
  });
});

test("gateway · a mismatched admission event or transfer remains pending without a second debit", async () => {
  for (const fault of ["wrongAdmission", "credit", "event"] as const) {
    await scenario(async (f) => {
      const a = admission(f);
      const { id, fund } = proposal(f, "contract");
      f.controls[fault] = true;
      await expect(a.perform(id, fund)).rejects.toMatchObject({ code: "PENDING_CHAIN" });
      await f.reclaim();
      await expect(a.withPin(upgraded).perform(id, fund)).rejects.toMatchObject({
        code: "PENDING_CHAIN",
      });
      expect(f.signed).toHaveLength(1);
      expect(a.controls.reads).toBe(1);
    });
  }
});

test("gateway · recovery binds the original envelope across policy rotation and opt-in", async () => {
  for (const legacy of [false, true]) {
    await scenario(async (f) => {
      const a = admission(f);
      const { id, fund } = proposal(f, "simulator");
      f.controls.hidden = true;
      f.controls.drop = true;
      await expect((legacy ? f : a).perform(id, fund)).rejects.toMatchObject({ code: "PENDING_CHAIN" });
      const original = f.signed[0]!;
      expect(await f.context().effects.progress!()).toMatchObject([
        { name: `core.${id}.fund`, phase: "broadcast" },
      ]);
      await f.reclaim();
      f.controls.hidden = false;
      f.controls.now += 175;
      a.controls.upgraded = true;
      a.controls.offline = true;
      const current = a.withPin(upgraded);
      const snapshot = await current.perform(id, fund);
      expect(snapshot.effects[0]?.confirmed?.hash).toBe(asHex(original.hash()));
      expect(await current.perform(id, fund)).toEqual(snapshot);
      expect(f.controls.simulated).toBe(1);
      expect(f.signed).toHaveLength(1);
      expect(a.controls.reads).toBe(legacy ? 0 : 1);
    });
  }
});

test("T20 · only a worker with the queued sponsorship settings may start funding", async () => {
  await scenario(async (f) => {
    const a = admission(f);
    const { id, fund } = proposal(f, "contract");
    expect(f.context().fundingRoute).toBeNull();
    await expect(a.queued(id, fund)).rejects.toMatchObject({ code: "SPONSOR_PAUSED" });
    f.swap(await f.start(gateway));
    expect(f.context().fundingRoute).toEqual(gateway);
    for (const perform of [
      f.perform,
      a.withPin(upgraded).queued,
      a.withPin({ ...gateway, wasmHash: "ef".repeat(32) }).queued,
    ]) {
      await expect(perform(id, fund)).rejects.toMatchObject({ code: "SPONSOR_PAUSED" });
    }
    const other = await external(f);
    await expect(f.perform(other.id, other.approve, other.fund)).rejects.toMatchObject({
      code: "SPONSOR_PAUSED",
    });
    expect(await f.context().effects.progress!()).toEqual([]);
    expect(f.controls.simulated).toBe(0);
    expect(f.signed).toHaveLength(0);
    expect(a.controls.reads).toBe(0);
    await f.reclaim();
    const authorized = await a.queued(id, fund);
    expect(authorized.effects[0]?.confirmed?.hash).toBe(asHex(f.signed[0]!.hash()));
    expect(f.signed).toHaveLength(1);
  });
});

test("T20 · a changed sponsor can recover sent gateway work using only its original route", async () => {
  for (const newPin of [undefined, upgraded, { ...gateway, wasmHash: "ef".repeat(32) }]) {
    await scenario(async (f) => {
      const a = admission(f);
      f.swap(await f.start(gateway));
      const { id, fund } = proposal(f, "simulator");
      f.controls.hidden = true;
      f.controls.drop = true;
      await expect(a.queued(id, fund)).rejects.toMatchObject({ code: "PENDING_CHAIN" });
      const hash = asHex(f.signed[0]!.hash());
      await f.reclaim();
      expect(f.context().fundingRoute).toEqual(gateway);
      f.controls.hidden = false;
      f.controls.now += 150;
      a.controls.offline = true;
      const resume = newPin ? a.withPin(newPin).queued : f.perform;
      const result = await resume(id, fund);
      expect(result.effects[0]?.confirmed?.hash).toBe(hash);
      await f.reclaim();
      // Crash after the confirmed checkpoint but before the job was committed.
      expect(await resume(id, fund)).toEqual(result);
      expect(f.controls.simulated).toBe(1);
      expect(f.signed).toHaveLength(1);
      expect(a.controls.reads).toBe(1);
    });
  }
});

test("T20 · a pinned worker can still reconcile a direct broadcast queued before opt-in", async () => {
  await scenario(async (f) => {
    const a = admission(f);
    const { id, fund } = proposal(f, "contract");
    f.controls.hidden = true;
    await expect(f.perform(id, fund)).rejects.toMatchObject({ code: "PENDING_CHAIN" });
    await f.reclaim();
    f.controls.hidden = false;
    a.controls.offline = true;
    const result = await a.queued(id, fund);
    expect(result.effects[0]?.confirmed?.hash).toBe(asHex(f.signed[0]!.hash()));
    expect(f.signed).toHaveLength(1);
    expect(a.controls.reads).toBe(0);
  });
});

test("T20 · no funding after a recovered owner approval with different sponsorship settings", async () => {
  await scenario(async (f) => {
    const a = admission(f);
    f.swap(await f.start(gateway));
    const { id, approve, fund } = await external(f);
    f.controls.hidden = true;
    await expect(a.queued(id, approve, fund)).rejects.toMatchObject({ code: "PENDING_CHAIN" });
    await f.reclaim();
    f.controls.hidden = false;
    await expect(f.perform(id, approve, fund)).rejects.toMatchObject({ code: "SPONSOR_PAUSED" });
    expect(await f.context().effects.progress!()).toMatchObject([
      { name: `core.${id}.approve`, phase: "confirmed" },
    ]);
    expect(f.signed).toHaveLength(1);
    expect(f.controls.simulated).toBe(1);
  });
});

test("T20 · a queued preparation is never sent on a downgraded or rotated worker", async () => {
  await scenario(async (f) => {
    const a = admission(f);
    const original = await f.start(gateway);
    f.swap({ ...original, effects: { ...original.effects, beginBroadcast: async () => false } });
    const { id, fund } = proposal(f, "contract");
    await expect(a.queued(id, fund)).rejects.toMatchObject({ code: "PENDING_CHAIN" });
    await f.reclaim();
    for (const perform of [f.perform, a.withPin(upgraded).queued]) {
      await expect(perform(id, fund)).rejects.toMatchObject({ code: "SPONSOR_PAUSED" });
    }
    expect(await f.context().effects.progress!()).toMatchObject([{ phase: "prepared" }]);
    expect(f.signed).toHaveLength(0);
    await a.queued(id, fund);
    expect(f.signed).toHaveLength(1);
    expect(f.controls.simulated).toBe(1);
  });
});

test("gateway · a damaged journal or changed gateway cannot redirect an already sent effect", async () => {
  await scenario(async (f) => {
    const a = admission(f);
    const { id, fund } = proposal(f, "contract");
    const configured = { ...gateway };
    const fixed = a.withPin(configured);
    configured.policyHash = upgraded.policyHash;
    f.controls.hidden = true;
    await expect(fixed.perform(id, fund)).rejects.toMatchObject({ code: "PENDING_CHAIN" });
    await f.reclaim();
    f.controls.hidden = false;
    const ctx = f.context();
    const original = f.signed[0]!;
    const changed = a.withPin({ ...gateway, wasmHash: "ef".repeat(32) });
    await expect(changed.perform(id, fund)).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
    const lookup = f.options.server.getTransaction;
    let lookups = 0;
    f.options.server.getTransaction = async (hash) => {
      lookups++;
      return lookup(hash);
    };
    const copy = new Transaction(original.toXdr(), TESTNET);
    copy.signatures.splice(0);
    copy.sign(f.options.worker);
    for (const patch of [{ reference: "ab".repeat(32) }, { material: copy.toXdr() }]) {
      f.swap({
        ...ctx,
        effects: {
          ...ctx.effects,
          async reserve(effect) {
            const state = await ctx.effects.reserve(effect);
            return { ...state, attempt: { ...state.attempt!, ...patch } };
          },
        },
      });
      await expect(a.withPin(upgraded).perform(id, fund)).rejects.toMatchObject({
        code: "PENDING_CHAIN",
      });
    }
    expect(lookups).toBe(0);
    f.swap(ctx);
    const result = await a.withPin(upgraded).perform(id, fund);
    expect(result.effects[0]?.confirmed?.hash).toBe(asHex(original.hash()));
    expect(lookups).toBe(1);
    expect(f.signed).toHaveLength(1);
  });
});

test("gateway · enabling policy never sends an unsent direct attempt", async () => {
  await scenario(async (f) => {
    const a = admission(f);
    const { id, fund } = proposal(f, "contract");
    const ctx = f.context();
    f.swap({ ...ctx, effects: { ...ctx.effects, beginBroadcast: async () => false } });
    await expect(f.perform(id, fund)).rejects.toMatchObject({ code: "PENDING_CHAIN" });
    await f.reclaim();
    await expect(a.perform(id, fund)).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
    expect(f.controls.simulated).toBe(1);
    expect(f.signed).toHaveLength(0);
  });
});

test("gateway · a prepared envelope can only resume unchanged with its original live policy", async () => {
  await scenario(async (f) => {
    const a = admission(f);
    const { id, fund } = proposal(f, "contract");
    const ctx = f.context();
    const attempts: Attempt[] = [];
    f.swap({
      ...ctx,
      effects: {
        ...ctx.effects,
        prepare(effect, attempt) {
          attempts.push(attempt);
          return ctx.effects.prepare(effect, attempt);
        },
        beginBroadcast: async () => false,
      },
    });
    await expect(a.perform(id, fund)).rejects.toMatchObject({ code: "PENDING_CHAIN" });
    await f.reclaim();
    a.controls.upgraded = true;
    await expect(a.withPin(upgraded).perform(id, fund)).rejects.toMatchObject({
      code: "NOT_AUTHORIZED",
    });
    await expect(a.perform(id, fund)).rejects.toMatchObject({ code: "ARTIFACT_MISMATCH" });
    expect(f.signed).toHaveLength(0);
    a.controls.upgraded = false;
    const result = await a.perform(id, fund);
    expect(f.signed).toHaveLength(1);
    expect(f.signed[0]?.toXdr()).toBe(attempts[0]?.material);
    expect(result.effects[0]?.confirmed?.hash).toBe(attempts[0]?.reference);
    expect(f.controls.simulated).toBe(1);
  });
});

test("gateway · external approvals stay on core and a stale pin cannot interrupt an existing revocation", async () => {
  await scenario(async (f) => {
    const a = admission(f);
    const { id, fund, approve, revoke } = await external(f);
    a.controls.upgraded = true;
    await expect(a.perform(id, approve, fund)).rejects.toMatchObject({ code: "ARTIFACT_MISMATCH" });
    expect(f.signed).toHaveLength(0);
    a.controls.upgraded = false;
    const result = await a.perform(id, approve, fund);
    expect(result.history.map((h) => h.method)).toEqual(["approve", "fund"]);
    const reads = a.controls.reads;
    a.controls.offline = true;
    expect((await a.perform(id, revoke)).job.revoked).toBeTrue();
    expect(a.controls.reads).toBe(reads);
    expect(
      f.signed.map((tx) => {
        const op = tx.operations[0]!;
        if (op.type === "invokeHostFunction" && op.func.type === "hostFunctionTypeInvokeContract")
          return Address.fromScAddress(op.func.invokeContract.contractAddress).toString();
        throw Error("Expected contract call");
      }),
    ).toEqual([f.options.deployment.core, gateway.address, f.options.deployment.core]);
  });
});

test("gateway · old jobs and direct settlement receipts are independent of future admission", async () => {
  await scenario(async (f) => {
    const a = admission(f);
    const { id, fund, seal, claim } = proposal(f, "simulator");
    const launch = await f.perform(id, fund);
    f.controls.now += 18;
    a.controls.upgraded = true;
    a.controls.offline = true;
    await a.ledger.verifyDeployment();
    const evidence = seal(true);
    const active = await a.perform(id, evidence);
    const proof = await claim(active.job, evidence.witness);
    const paid = await a.perform(id, proof);
    expect(paid.row?.paid).toBe(75n * XLM);
    f.controls.now = Number(launch.job.claim_end);
    const close = await a.perform(id, { action: { method: "close", id } });
    expect(close.row?.refunded).toBe(25n * XLM);
    const read = await a.perform(id, { action: { method: "receipt", id, revision: 1 } });
    expect(read.row).toEqual(paid.row);
    if (proof.action.method !== "claim") throw Error("Expected direct claim");
    const confirmed = await testnetRpc(f.options.server, f.options.deployment).confirmSettlement(
      paid.effects[0]!.confirmed!.hash,
      proof.action,
    );
    expect(confirmed.row).toEqual(paid.row!);
    expect(a.controls.reads).toBe(0);
  });
}, 30000);

test("T01 / T20 · scoped funding, exact source grant and historical payment snapshots", async () => {
  await scenario(async (f) => {
    const { id, fund, payment } = proposal(f, "contract");
    const first = await f.perform(id, fund);
    expect(first.job.count).toBe(0);
    expect(first.effects[0]?.confirmed?.eventIndex).toBe(1);
    expect(f.signed[0]?.source).toBe(f.options.deployment.sponsor);
    const op = f.signed[0]?.operations[0];
    if (op?.type !== "invokeHostFunction") throw Error("Expected fund");
    const auth = op.auth![0]!;
    expect(auth.credentials.type).toBe("sorobanCredentialsSourceAccount");
    expect(auth.rootInvocation.subInvocations).toHaveLength(1);
    const transfer = auth.rootInvocation.subInvocations[0]!.function;
    if (transfer.type !== "sorobanAuthorizedFunctionTypeContractFn")
      throw Error("Missing token authority");
    expect(Address.fromScAddress(transfer.contractFn.contractAddress).toString()).toBe(
      f.options.deployment.asset,
    );
    expect(transfer.contractFn.functionName.toString()).toBe("transfer");
    expect(transfer.contractFn.args.map((v) => scValToNative(v))).toEqual([
      f.options.deployment.sponsor,
      f.options.deployment.core,
      44n * XLM,
    ]);
    const paid = await f.perform(id, payment(0));
    expect(paid.job.count).toBe(1);
    expect(paid.effects[0]?.confirmed?.eventIndex).toBe(0);
    expect(f.signed[1]?.source).toBe(f.options.deployment.worker);
    expect((await f.perform(id, payment(1))).job.count).toBe(2);
    await f.reclaim();
    expect(await f.perform(id, payment(0))).toEqual(paid);
    expect((await f.perform(id)).job.count).toBe(2);
    expect(f.signed).toHaveLength(3);
  });
});

test("T16 · a proof with an altered outcome is rejected before signing", async () => {
  await scenario(async (f) => {
    const { id, fund, seal, claim } = proposal(f, "simulator");
    const first = await f.perform(id, fund);
    f.controls.now += 18;
    const flight = seal(true);
    const sealed = await f.perform(id, flight);
    expect(sealed.job.count).toBe(1);
    expect(f.signed.at(-1)?.source).toBe(f.options.relayer.publicKey());
    const filing = await claim(sealed.job, flight.witness);
    const invalid = structuredClone(filing);
    if (invalid.action.method !== "claim") throw Error("Missing claim");
    invalid.action.bundle.publicSignals[0] = "1";
    await expect(f.perform(id, invalid)).rejects.toMatchObject({ code: "INVALID_PROOF" });
    expect(f.signed).toHaveLength(2);
    expect(first.job.observed).toBe(0n);
  });
}, 30000);

test("BAL-M2 / BAL-M4 · a signed deviation earns 75, then the sponsor recovers 25", async () => {
  await scenario(async (fresh) => {
    const draft = proposal(fresh, "simulator");
    const launch = await fresh.perform(draft.id, draft.fund);
    fresh.controls.now += 18;
    const evidence = draft.seal(true);
    const active = await fresh.perform(draft.id, evidence);
    const proof = await draft.claim(active.job, evidence.witness);
    const paid = await fresh.perform(draft.id, proof);
    expect(paid.row).toMatchObject({ delta: 75n * XLM, paid: 75n * XLM, closed: false, revision: 1 });
    expect(paid.effects[0]?.confirmed?.eventIndex).toBe(1);
    const read = await fresh.perform(draft.id, {
      action: { method: "receipt", id: draft.id, revision: 1 },
    });
    expect(read.row).toEqual(paid.row);
    expect(read.effects).toHaveLength(0);
    fresh.controls.now = Number(launch.job.claim_end);
    const close: Call = { action: { method: "close", id: draft.id } };
    const refund = await fresh.perform(draft.id, close);
    expect(refund.row).toMatchObject({
      paid: 75n * XLM,
      refunded: 25n * XLM,
      closed: true,
      revision: 2,
    });
    expect(await fresh.perform(draft.id, proof)).toEqual(paid);
    expect(await fresh.perform(draft.id, close)).toEqual(refund);
    expect(fresh.signed).toHaveLength(4);
  });
}, 30000);

for (const source of ["contract", "observer"] as const) {
  test(`BAL-D1 / BAL-D2 · ${source} evidence settles 3 plus 1 with two real proofs`, async () => {
    await scenario(async (f) => {
      const { id, fund, payment, observe, claim } = proposal(f, source);
      const submitted = await f.perform(id, fund);
      expect(submitted.job.plan.source).toBe(source === "contract" ? 2 : 3);
      f.controls.now += 2;
      if (source === "contract") {
        await f.perform(id, payment(0));
        await f.perform(id, payment(1));
      }
      const first = await f.perform(id, source === "contract" ? payment(2) : observe(3));
      const partial = await f.perform(id, await claim(first.job));
      expect(partial.row).toMatchObject({
        revision: 1,
        paid: 3n * XLM,
        delta: 3n * XLM,
        closed: false,
        principal: source === "contract" ? 30n * XLM : 0n,
      });
      f.controls.now += 5;
      const repaired = await f.perform(id, source === "contract" ? payment(3) : observe(4));
      const proof = await claim(repaired.job);
      const final = await f.perform(id, proof);
      expect(final.row).toMatchObject({
        revision: 2,
        paid: 4n * XLM,
        delta: XLM,
        closed: true,
        principal: source === "contract" ? 40n * XLM : 0n,
      });
      expect(final.effects[0]?.confirmed?.ledger).toBe(f.controls.ledger);
      expect(await f.perform(id, proof)).toEqual(final);
      expect(f.signed).toHaveLength(source === "contract" ? 7 : 5);
    });
  }, 30000);
}

async function external(f: Fixture, network: string = TESTNET) {
  const signer = Keypair.random();
  const owner = signer.publicKey();
  const { id, fund, terms } = proposal(f, "simulator", owner);
  const { core } = f.options.deployment;
  const expires = f.controls.now + 100;
  const ledger = f.controls.ledger;
  const sign = async (input: ReturnType<typeof unsignedApproval>) => {
    const signed = await authorizeEntry(input.entry, signer, ledger + 50, network);
    return { func: input.func.toXdr("base64"), auth: [signed.toXdr("base64")] as [string] };
  };
  const approve: Call = {
    action: { method: "approve", mandate: terms, owner, expires },
    auth: await sign(unsignedApproval({ owner, core, mandateHash: terms, expires }, ledger)),
  };
  const revoke: Call = {
    action: { method: "revoke", id },
    auth: await sign(unsignedRevocation({ core, id, owner }, ledger)),
  };
  return { id, fund, approve, revoke, expires };
}

test("T13 / T16 · exact owner approval precedes sponsor funding, and only the owner can revoke", async () => {
  await scenario(async (f) => {
    const { id, fund, approve, revoke, expires } = await external(f);
    await expect(f.perform(id, fund)).rejects.toMatchObject({ code: "NOT_AUTHORIZED" });
    await expect(f.perform(id, approve)).rejects.toMatchObject({ code: "NOT_AUTHORIZED" });
    await expect(f.perform(id, { ...approve, auth: revoke.auth }, fund)).rejects.toMatchObject({
      code: "NOT_AUTHORIZED",
    });
    expect(f.controls.simulated).toBe(0);
    const result = await f.perform(id, approve, fund);
    expect(result.effects.map((e) => e.method)).toEqual(["approve", "fund"]);
    const first = result.effects[0]!;
    expect(first.confirmed).toBeNull();
    expect(first.approval).toEqual({
      hash: asHex(f.signed[0]!.hash()),
      ledger: 641,
      closedAt: f.controls.now,
    });
    expect(f.signed.map((tx) => tx.source)).toEqual([
      f.options.relayer.publicKey(),
      f.options.sponsor.publicKey(),
    ]);
    await expect(f.perform(id, { action: revoke.action })).rejects.toMatchObject({
      code: "NOT_AUTHORIZED",
    });
    const revoked = await f.perform(id, revoke);
    expect(revoked.job.revoked).toBeTrue();
    expect(revoked.effects[0]?.confirmed?.eventIndex).toBe(0);
    f.controls.now = expires + 10;
    f.controls.ledger += 100;
    await f.reclaim();
    expect(await f.perform(id, approve, fund)).toEqual(result);
    expect(await f.perform(id, revoke)).toEqual(revoked);
    expect(f.signed).toHaveLength(3);
  });
});

test("T13 / T16 · an invalid grant or mismatched temporary slot never releases sponsor funds", async () => {
  await scenario(async (f) => {
    const { id, fund, approve } = await external(f, Networks.PUBLIC);
    await expect(f.perform(id, approve, fund)).rejects.toMatchObject({ code: "NOT_AUTHORIZED" });
    expect(f.signed).toHaveLength(0);
  });
  await scenario(async (f) => {
    const { id, fund, approve } = await external(f);
    f.controls.ledger += 60;
    await expect(f.perform(id, approve, fund)).rejects.toMatchObject({ code: "EXPIRED" });
    expect(f.signed).toHaveLength(0);
  });
  await scenario(async (f) => {
    const { id, fund, approve } = await external(f);
    f.controls.approval = true;
    await expect(f.perform(id, approve, fund)).rejects.toMatchObject({ code: "PENDING_CHAIN" });
    expect(f.signed.map((tx) => tx.source)).toEqual([f.options.relayer.publicKey()]);
    expect(f.jobs.size).toBe(0);
  });
});

test("T20 · lost response blocks the same signing source until the original hash is recovered", async () => {
  await scenario(async (f) => {
    const a = proposal(f, "contract"),
      b = proposal(f, "simulator");
    const first = f.context(),
      second = await f.start();
    f.controls.hidden = true;
    f.controls.drop = true;
    await expect(f.perform(a.id, a.fund)).rejects.toMatchObject({ code: "PENDING_CHAIN" });
    f.swap(second);
    await expect(f.perform(b.id, b.fund)).rejects.toMatchObject({ code: "OPERATION_PENDING" });
    f.swap(first);
    await f.reclaim();
    f.controls.drop = false;
    f.controls.hidden = false;
    f.controls.now += 175;
    const result = await f.perform(a.id, a.fund);
    expect(result.effects[0]?.confirmed?.hash).toBe(asHex(f.signed[0]!.hash()));
    expect(f.signed).toHaveLength(1);
    f.swap(second);
    await f.reclaim();
    expect((await f.perform(b.id, b.fund)).job.count).toBe(0);
    expect(f.signed).toHaveLength(2);
  });
});

test("T20 · corrupted event or balance metadata never produces a receipt or replacement debit", async () => {
  for (const flag of ["credit", "event"] as const) {
    await scenario(async (f) => {
      const a = proposal(f, "contract");
      f.controls[flag] = true;
      await expect(f.perform(a.id, a.fund)).rejects.toMatchObject({ code: "PENDING_CHAIN" });
      await f.reclaim();
      await expect(f.perform(a.id, a.fund)).rejects.toMatchObject({ code: "PENDING_CHAIN" });
      expect(f.signed).toHaveLength(1);
    });
  }
});

test("T16 · the exact Testnet signature covers the simulated resource fee and bounded inclusion bid", () =>
  scenario(async (f) => {
    const { id, fund } = proposal(f, "contract");
    let observed = 0;
    f.options.server.getFeeStats = async () => {
      observed++;
      return {
        latestLedger: f.controls.ledger,
        sorobanInclusionFee: { p95: "450000" },
      } as rpc.Api.GetFeeStatsResponse;
    };
    await f.perform(id, fund);
    expect(observed).toBe(1);
    expect(f.signed[0]?.fee).toBe(String(f.controls.fee + 200_000));
    expect(f.signed[0]?.operations).toHaveLength(1);
    expect(f.signed[0]?.signatures).toHaveLength(1);
    await f.perform(id, fund);
    expect(f.signed).toHaveLength(1);
    expect(observed).toBe(1);
  }));

test("T16 / T21 · role identity, policy, pinned bytecode, simulation and fee checks run before signing", async () => {
  await scenario(async (f) => {
    expect(() => createTestnetLedger({ ...f.options, worker: f.options.sponsor })).toThrow();
    expect(() => createTestnetLedger({ ...f.options, relayer: f.options.worker })).toThrow();
    const changed = structuredClone(f.options.keys);
    changed.mission = changed.payments;
    expect(() => createTestnetLedger({ ...f.options, keys: changed })).toThrow();
    expect(() => createTestnetLedger({ ...f.options, maxFeeStroops: 1n })).toThrow();
    const a = proposal(f, "contract");
    for (const patch of [
      { sponsor: f.options.deployment.worker },
      { worker: f.options.deployment.payee },
      { operator: Keypair.random().publicKey() },
      { workSeconds: 601 },
      { filingSeconds: 0 },
      { policyRoot: "1" },
      { tickets: a.plan.tickets.toReversed() },
    ]) {
      await expect(
        f.perform(a.id, { action: { method: "fund", plan: { ...a.plan, ...patch } } }),
      ).rejects.toMatchObject({ code: "NOT_AUTHORIZED" });
    }
    f.controls.network = Networks.PUBLIC;
    await expect(f.perform(a.id, a.fund)).rejects.toMatchObject({ code: "WRONG_NETWORK" });
    f.controls.network = TESTNET;
    f.controls.code = true;
    await expect(f.perform(a.id, a.fund)).rejects.toMatchObject({ code: "ARTIFACT_MISMATCH" });
    expect(f.controls.simulated).toBe(0);
    f.controls.code = false;
    f.controls.extraAuth = true;
    await expect(f.perform(a.id, a.fund)).rejects.toMatchObject({ code: "NOT_AUTHORIZED" });
    f.controls.extraAuth = false;
    f.controls.fee = 2_000_000;
    await expect(f.perform(a.id, a.fund)).rejects.toMatchObject({ code: "LIMIT_EXCEEDED" });
    f.controls.fee = 1000;
    f.controls.rejectSimulation = true;
    await expect(f.perform(a.id, a.fund)).rejects.toMatchObject({ code: "UNTRUSTED_EVIDENCE" });
    expect(f.signed).toHaveLength(0);
  });
});

test("T01 · a leased guest flight becomes an independently readable, proved receipt", async () => {
  await scenario(async (f) => {
    const engine = createEngine(f.ledger, { clock: f.options.clock });
    const { actor } = await f.store.createSession();
    let runId: string | undefined;
    async function step(command: ExecutionInput) {
      const operation = await f.store.enqueue(actor, { ...command, key: crypto.randomUUID(), runId });
      runId = operation.runId;
      const leased = await f.store.take<SavedState>(operation.operationId);
      if (!leased) throw Error("Lease unavailable");
      const result = await engine.execute(leased.context);
      await f.store.complete(leased.lease, result);
      return result;
    }
    const start = await step({ kind: "start", input: { kind: "mission" } });
    f.advance(start.state.mission!.endsAt);
    const finished = await step({ kind: "finish", input: {} });
    const request = finished.state.request!;
    const proof = proofBundle.parse(
      await prove(request, {
        vk: f.options.keys.mission,
        wasm: await Bun.file(`${releaseDir}/mission.wasm`).bytes(),
        zkey: await Bun.file(`${releaseDir}/mission.zkey`).bytes(),
      }),
    );
    const settled = await step({
      kind: "claims",
      input: {
        proof: proof.proof,
        publicSignals: proof.publicSignals,
        revision: 0,
      },
    });
    expect(settled.state.stage).toBe("paid");
    expect(settled.state.fees.paid).toBe(String(100n * XLM));
    expect(settled.state.history.map(({ method }) => method)).toEqual(["fund", "seal", "claim"]);
    const receipt = await f.store.getReceipt(settled.receipt!.publicId);
    const client = testnetRpc(f.options.server, f.options.deployment);
    const checked = await checkReceipt(receipt, {
      pin: f.options.deployment,
      settlement: client.settlement,
      proof: async (kind, bundle) => validBundle(bundle) && verifyProof(bundle, f.options.keys[kind]),
    });
    expect(checked).toEqual({
      source: "pinned",
      ledger: "confirmed",
      economics: "valid",
      proof: "valid",
      freshness: "latest",
    });
    const json = JSON.stringify(receipt);
    expect(json).not.toContain(f.options.deployment.worker);
    expect(json).not.toContain(request.witness.policySalt);
    expect(json).not.toContain("internal");
    expect(json).not.toContain("samples");
  });
}, 30000);

test("T16 · altered recipient, missing fourth approval and revoked mandates cannot spend principal", async () => {
  await scenario(async (f) => {
    const plan = proposal(f, "contract");
    await f.perform(plan.id, plan.fund);
    const wrong = plan.payment(0);
    if (wrong.action.method !== "pay_once") throw Error("Missing ticket");
    wrong.action.to = f.options.authorities.recipients[2]!;
    await expect(f.perform(plan.id, wrong)).rejects.toMatchObject({ code: "NOT_AUTHORIZED" });
    expect(f.signed).toHaveLength(1);
  });
  await scenario(async (f) => {
    const plan = proposal(f, "contract");
    await f.perform(plan.id, plan.fund);
    for (let i = 0; i < 3; i++) await f.perform(plan.id, plan.payment(i));
    await expect(f.perform(plan.id, plan.payment(3))).rejects.toMatchObject({ code: "NOT_AUTHORIZED" });
    expect(f.signed).toHaveLength(4);
  });
  await scenario(async (f) => {
    const plan = proposal(f, "contract");
    await f.perform(plan.id, plan.fund);
    const revoked = await f.perform(plan.id, { action: { method: "revoke", id: plan.id } });
    expect(revoked.job.revoked).toBeTrue();
    expect(f.signed.at(-1)?.source).toBe(f.options.deployment.sponsor);
    await expect(f.perform(plan.id, plan.payment(0))).rejects.toMatchObject({ code: "REVOKED" });
    expect(f.signed).toHaveLength(2);
  });
});

test("T20 · a lagging ledger defers handoff and refund before any simulation or broadcast", async () => {
  await scenario(async (f) => {
    const { id, fund, seal } = proposal(f, "simulator");
    const launch = await f.perform(id, fund);
    f.controls.now += 18;
    const evidence = seal();
    f.controls.lag = 2;
    await expect(f.perform(id, evidence)).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
    expect(f.controls.simulated).toBe(1);
    f.controls.lag = 0;
    await f.perform(id, evidence);
    const close: Call = { action: { method: "close", id } };
    f.controls.now = Number(launch.job.claim_end);
    f.controls.lag = 1;
    await expect(f.perform(id, close)).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
    expect(f.signed).toHaveLength(2);
    f.controls.lag = 0;
    expect((await f.perform(id, close)).row?.refunded).toBe(100n * XLM);
    expect(f.signed).toHaveLength(3);
  });
});
