import { expect, test } from "bun:test";
import { type Action, asHex, toInvocation, word } from "@steed/chain";
import { proofInputs } from "@steed/prover";
import { rawDigest, statement, TERMS } from "@steed/schema";
import { Asset, Keypair, Networks, Transaction, xdr } from "@stellar/stellar-sdk";
import { collectObserverPhase, type ObserverPhase } from "../src/example.ts";
import {
  createClassicPayer,
  createObserver,
  createObserverPlan,
  verifyObservation,
} from "../src/index.ts";
import { fixture } from "./fixture.ts";

type Context = Awaited<ReturnType<typeof fixture>>;
async function scenario(task: (context: Context) => Promise<void>) {
  const f = await fixture();
  try {
    await task(f);
  } finally {
    await f.store.close();
  }
}

test("T11 / T29 · signed classic payments A/B/C produce a private observer witness, then D extends the same funded set", async () => {
  await scenario(async (f) => {
    const { deployment, server, store, plan, effects, payer, observer, job, state, actor, operation } =
      f;
    const submitted: string[] = [];
    async function submit(action: Action) {
      submitted.push(action.method);
      expect(toInvocation(action).method).toBe(action.method);
      if (action.method !== "observe") return;
      job.count = action.count;
      job.root = word(action.root);
      job.observed = BigInt(action.at);
      const message = statement(
        "observer",
        { id: plan.id, termsHash: asHex(job.terms) },
        { root: action.root, count: action.count, observedAt: action.at },
      );
      expect(f.signer.verify(rawDigest(message), Buffer.from(action.signature, "hex"))).toBeTrue();
      job.attestation = rawDigest(message);
    }
    const input: ObserverPhase = { phase: "initial", plan, effects, payer, observer, submit };
    const first = await collectObserverPhase(input);
    expect(first.references.map((r) => r.index)).toEqual([0, 1, 2]);
    expect(first.observation.agreement.source).toBe("observer");
    expect(verifyObservation(first.observation, deployment)).toBeTrue();
    expect(first.observation.evidence.count).toBe(3);
    expect(proofInputs(first.observation).publicSignals[0]).toBe("3");
    expect(first.observation.witness.records).toEqual(plan.funding.plan.tickets.slice(0, 3));
    for (const ref of first.references) {
      const tx = new Transaction(f.txs.get(ref.hash)!.envelopeXdr, Networks.TESTNET);
      expect(tx.operations).toHaveLength(1);
      expect(tx.operations[0]).toMatchObject({
        type: "payment",
        amount: "10.0000000",
        destination: plan.recipients[ref.index],
      });
      expect(f.source.verify(tx.hash(), tx.signatures[0]!.signature)).toBeTrue();
      expect(asHex(tx.memo.value as Uint8Array)).toBe(plan.funding.plan.tickets[ref.index]!);
    }
    const restarted = createObserver({ deployment, signer: f.signer, server, store });
    expect(await restarted.observe({ plan, references: first.references.toReversed() })).toEqual(
      first.observation,
    );
    expect(await payer.pay({ plan, effects, index: 2 })).toEqual(first.references[2]!);
    expect(state.submits).toBe(3);
    await expect(payer.pay({ plan, effects, index: 3, judgeApproved: true })).rejects.toMatchObject({
      code: "EVIDENCE_INCOMPLETE",
    });
    // Reflect an accepted first claim from the simulated settlement adapter.
    await store.fail(f.work.lease, "SERVICE_UNAVAILABLE");
    const next = await f.reclaim();
    job.revision = 1;
    job.paid = 3n * TERMS.commission;
    const continuation: ObserverPhase = {
      ...input,
      effects: next,
      observer: restarted,
      phase: "repair",
      previous: first.references,
    };
    await expect(collectObserverPhase(continuation)).rejects.toMatchObject({ code: "NOT_AUTHORIZED" });
    const stale = structuredClone(first.references);
    stale[0]!.hash = "b".repeat(64);
    await expect(
      collectObserverPhase({ ...continuation, previous: stale, judgeApproved: true }),
    ).rejects.toMatchObject({ code: "UNTRUSTED_EVIDENCE" });
    expect(state.submits).toBe(3);
    const second = await collectObserverPhase({ ...continuation, judgeApproved: true });
    expect(submitted).toEqual(["fund", "observe", "observe"]);
    expect(verifyObservation(second.observation, deployment)).toBeTrue();
    expect(proofInputs(second.observation).publicSignals[0]).toBe("4");
    expect(second.observation.revision).toBe(2);
    expect(second.observation.records.slice(0, 3)).toEqual(first.observation.records);
    expect(state.submits).toBe(4);
    expect((await store.getOperation(actor, operation.operationId)).status).toBe("running");
    expect(verifyObservation({ ...second.observation, revision: 3 }, deployment)).toBeFalse();
    expect(verifyObservation({ ...second.observation, ledger: 4900 }, deployment)).toBeFalse();
    expect(
      verifyObservation(
        {
          ...second.observation,
          witness: { ...second.observation.witness, policySalt: "f".repeat(64) },
        },
        deployment,
      ),
    ).toBeFalse();
    await expect(observer.observe({ plan, references: first.references })).rejects.toThrow();
  });
});

test("T11 · a signature, invoice row or duplicate hash cannot substitute for the exact confirmed native operation", async () => {
  await scenario(async (f) => {
    const { plan, observer, signed } = f;
    const other = Keypair.random();
    const invalid = [
      signed({ to: other.publicKey() }),
      signed({ amount: "9.9999999" }),
      signed({ memo: "0".repeat(64) }),
      signed({ asset: new Asset("USD", other.publicKey()) }),
      signed({ signing: other }),
      signed({ override: other.publicKey() }),
      signed({ extra: true }),
    ];
    for (const ref of invalid) {
      await expect(observer.observe({ plan, references: [ref] })).rejects.toMatchObject({
        code: "UNTRUSTED_EVIDENCE",
      });
    }
    const correct = signed();
    await expect(observer.observe({ plan, references: [correct, correct] })).rejects.toThrow();
    await expect(observer.observe({ plan, references: [{ ...correct, index: 1 }] })).rejects.toThrow();
    await expect(
      observer.observe({ plan, references: [{ ...correct, operationIndex: 1 as 0 }] }),
    ).rejects.toThrow();
    const record = f.txs.get(correct.hash)!;
    f.txs.set(correct.hash, { ...record, feeBump: true });
    await expect(observer.observe({ plan, references: [correct] })).rejects.toThrow();
    f.txs.set(correct.hash, { ...record, txHash: "b".repeat(64) });
    await expect(observer.observe({ plan, references: [correct] })).rejects.toThrow();
    f.txs.set(correct.hash, { ...record, createdAt: "1e9" as unknown as number });
    await expect(observer.observe({ plan, references: [correct] })).rejects.toMatchObject({
      code: "UNTRUSTED_EVIDENCE",
    });
    f.txs.set(correct.hash, { ...record, createdAt: Number(f.job.work_end) });
    await expect(observer.observe({ plan, references: [correct] })).rejects.toThrow();
    f.txs.set(correct.hash, { ...record, createdAt: Number(f.job.opened) - 1 });
    await expect(observer.observe({ plan, references: [correct] })).rejects.toThrow();
    f.txs.set(correct.hash, {
      ...record,
      resultXdr: new xdr.TransactionResult({
        feeCharged: 100n,
        result: xdr.TransactionResultResult.txFailed([]),
        ext: xdr.TransactionResultExt.v0(),
      }),
    });
    await expect(observer.observe({ plan, references: [correct] })).rejects.toThrow();
    f.txs.set(correct.hash, record);
    const observation = await observer.observe({ plan, references: [correct] });
    expect(verifyObservation(observation, f.deployment)).toBeTrue();
    const attemptedRewrite = signed();
    await expect(observer.observe({ plan, references: [attemptedRewrite] })).rejects.toThrow();
  });
});

test("T11 / T20 · a lost response never triggers a second classic transfer, even across job leases", async () => {
  await scenario(async (f) => {
    const { plan, payer, observer, state, effects } = f;
    state.missing = true;
    state.lost = true;
    await expect(payer.pay({ plan, index: 0, effects })).rejects.toMatchObject({
      code: "PENDING_CHAIN",
    });
    const pending = await f.reclaim();
    await expect(payer.pay({ plan, index: 0, effects: pending })).rejects.toMatchObject({
      code: "PENDING_CHAIN",
    });
    expect(state.submits).toBe(1);
    const reference = { index: 0, hash: [...f.txs.keys()][0]!, operationIndex: 0 as const };
    state.old = true;
    await expect(observer.observe({ plan, references: [reference] })).rejects.toMatchObject({
      code: "HISTORY_UNAVAILABLE",
    });
    state.missing = false;
    expect(await payer.pay({ plan, index: 0, effects: await f.reclaim() })).toEqual(reference);
    expect(state.submits).toBe(1);
    expect((await observer.observe({ plan, references: [reference] })).evidence.count).toBe(1);
  });
});

test("T11 · funded roles, observer identity, network, source and grant expiry are independently pinned", async () => {
  await scenario(async (f) => {
    const { plan, payer, deployment, store, server, effects, observer } = f;
    expect(() => createClassicPayer({ deployment, source: f.signer, store, server })).toThrow();
    expect(() => createObserver({ deployment, signer: f.source, store, server })).toThrow();
    expect(() => createObserverPlan(deployment, Array(4).fill(f.source.publicKey()))).toThrow();
    const first = f.signed();
    f.state.network = Networks.PUBLIC;
    await expect(observer.observe({ plan, references: [first] })).rejects.toMatchObject({
      code: "WRONG_NETWORK",
    });
    f.state.network = Networks.TESTNET;
    f.job.plan.source = 2;
    await expect(observer.observe({ plan, references: [first] })).rejects.toMatchObject({
      code: "SOURCE_MISMATCH",
    });
    f.job.plan.source = 3;
    const forged = structuredClone(plan);
    forged.recipients[0] = Keypair.random().publicKey();
    await expect(payer.pay({ plan: forged, index: 0, effects })).rejects.toThrow();
    f.job.revoked = true;
    f.job.revoked_at = BigInt(f.txs.get(first.hash)!.createdAt);
    await expect(observer.observe({ plan, references: [first] })).rejects.toMatchObject({
      code: "REVOKED",
    });
    await expect(payer.pay({ plan, index: 0, effects })).rejects.toMatchObject({ code: "REVOKED" });
    f.job.revoked = false;
    f.job.closed = true;
    await expect(payer.pay({ plan, index: 0, effects })).rejects.toMatchObject({ code: "EXPIRED" });
    expect(f.state.submits).toBe(0);
  });
});

test("only the separately approved synthetic transfer may enter the mixed observation", async () =>
  scenario(async (f) => {
    const { source, signer, deployment, plan, server, store, effects, state, txs } = f;
    const mixed = { reportBuyer: Keypair.random().publicKey() };
    const payer = createClassicPayer({ source, deployment, server, store, mixed });
    const observer = createObserver({ signer, deployment, server, store, mixed });
    const request = { plan, effects, approved: true };
    await expect(f.payer.payUnrelated(request)).rejects.toMatchObject({ code: "NOT_AUTHORIZED" });
    await expect(payer.payUnrelated({ ...request, approved: false })).rejects.toMatchObject({
      code: "NOT_AUTHORIZED",
    });
    await expect(payer.pay({ plan, effects, index: 4, judgeApproved: true })).rejects.toMatchObject({
      code: "NOT_AUTHORIZED",
    });
    expect(state.submits).toBe(0);
    const first = await payer.pay({ plan, effects, index: 0 });
    const second = await payer.pay({ plan, effects, index: 1 });
    const outside = await payer.payUnrelated(request);
    expect(await payer.payUnrelated(request)).toEqual(outside);
    expect(state.submits).toBe(3);
    const tx = new Transaction(txs.get(outside.hash)!.envelopeXdr, Networks.TESTNET);
    const memo = asHex(tx.memo.value as Uint8Array);
    expect(plan.funding.plan.tickets).not.toContain(memo);
    expect(tx.operations[0]).toMatchObject({ destination: mixed.reportBuyer, amount: "0.1000000" });
    const unrelated = { to: mixed.reportBuyer, amount: "0.1", memo };
    const other = Keypair.random();
    for (const change of [
      { to: other.publicKey() },
      { amount: "0.1000001" },
      { amount: "10" },
      { memo: plan.funding.plan.tickets[2] },
      { memo: "f".repeat(64) },
      { override: other.publicKey() },
      { signing: other },
      { extra: true },
      { asset: new Asset("USD", other.publicKey()) },
    ]) {
      const substituted = { ...f.signed({ ...unrelated, ...change }), index: 4 };
      await expect(
        observer.observe({ plan, references: [first, second, substituted] }),
      ).rejects.toMatchObject({ code: "UNTRUSTED_EVIDENCE" });
    }
    const refs = [first, second, outside];
    await expect(f.observer.observe({ plan, references: refs })).rejects.toMatchObject({
      code: "UNTRUSTED_EVIDENCE",
    });
    await expect(observer.observe({ plan, references: [...refs, outside] })).rejects.toMatchObject({
      code: "UNTRUSTED_EVIDENCE",
    });
    await expect(
      observer.observe({ plan, references: [first, second, { ...outside, index: 2 }] }),
    ).rejects.toMatchObject({ code: "UNTRUSTED_EVIDENCE" });
    const third = await payer.pay({ plan, effects, index: 2 });
    const active = [...refs, third];
    const snapshot = await observer.observe({ plan, references: active.toReversed() });
    expect(snapshot.records.map((r) => r.index)).toEqual([0, 1, 4, 2]);
    expect(snapshot.evidence.count).toBe(4);
    expect(proofInputs(snapshot).publicSignals[0]).toBe("3");
    expect(verifyObservation(snapshot, deployment, mixed)).toBeTrue();
    expect(verifyObservation(snapshot, deployment)).toBeFalse();
    expect(verifyObservation(snapshot, deployment, { reportBuyer: other.publicKey() })).toBeFalse();
    await expect(
      payer.verifyPrior(plan, [first, second, third], { ...outside, hash: third.hash }),
    ).rejects.toMatchObject({ code: "UNTRUSTED_EVIDENCE" });
    await payer.verifyPrior(plan, [first, second, third], outside);
    expect(state.submits).toBe(4);
  }));

test("mixed mode cannot switch the payer, fund a stipend account twice or skip the first two stipends", async () =>
  scenario(async (f) => {
    const { source, deployment, plan, server, store, effects } = f;
    const create = (reportBuyer: string) =>
      createClassicPayer({ source, deployment, server, store, mixed: { reportBuyer } });
    for (const target of [
      deployment.worker,
      deployment.payee,
      deployment.sponsor,
      f.signer.publicKey(),
      deployment.core,
    ]) {
      expect(() => create(target)).toThrow();
    }
    const request = { plan, effects, approved: true };
    await expect(create(plan.recipients[0]!).payUnrelated(request)).rejects.toMatchObject({
      code: "UNTRUSTED_EVIDENCE",
    });
    await expect(create(Keypair.random().publicKey()).payUnrelated(request)).rejects.toMatchObject({
      code: "EVIDENCE_INCOMPLETE",
    });
    expect(f.state.submits).toBe(0);
  }));

test("SDK mixed mode requires consent before funding and uses the original unrelated record on repair", async () =>
  scenario(async (f) => {
    const { deployment, plan, source, signer, server, store, job, effects } = f;
    const mixed = { reportBuyer: Keypair.random().publicKey() };
    const payer = createClassicPayer({ source, deployment, server, store, mixed });
    const observer = createObserver({ signer, deployment, server, store, mixed });
    const calls: string[] = [];
    const input: ObserverPhase = {
      phase: "initial",
      plan,
      payer,
      observer,
      effects,
      async submit(action) {
        calls.push(action.method);
        if (action.method !== "observe") return;
        job.count = action.count;
        job.root = word(action.root);
        job.observed = BigInt(action.at);
        job.attestation = rawDigest(
          statement(
            "observer",
            { id: plan.id, termsHash: asHex(job.terms) },
            { root: action.root, count: action.count, observedAt: action.at },
          ),
        );
      },
    };
    await expect(collectObserverPhase(input)).rejects.toMatchObject({ code: "SOURCE_MISMATCH" });
    await expect(
      collectObserverPhase({ ...input, observer: f.observer, mixed: { approved: true } }),
    ).rejects.toMatchObject({ code: "SOURCE_MISMATCH" });
    expect(calls).toHaveLength(0);
    const first = await collectObserverPhase({ ...input, mixed: { approved: true } });
    expect(first.references.map((ref) => ref.index)).toEqual([0, 1, 2]);
    expect(first.unrelated?.index).toBe(4);
    expect(first.observation.records).toHaveLength(4);
    expect(proofInputs(first.observation).publicSignals[0]).toBe("3");
    expect(f.state.submits).toBe(4);
    await store.fail(f.work.lease, "SERVICE_UNAVAILABLE");
    job.revision = 1;
    job.paid = 3n * TERMS.commission;
    const repair: ObserverPhase = {
      ...input,
      effects: await f.reclaim(),
      phase: "repair",
      previous: first.references,
      judgeApproved: true,
    };
    await expect(collectObserverPhase({ ...repair, mixed: { approved: true } })).rejects.toMatchObject({
      code: "NOT_AUTHORIZED",
    });
    await expect(
      collectObserverPhase({ ...repair, mixed: { previous: first.references[0]! } }),
    ).rejects.toMatchObject({ code: "UNTRUSTED_EVIDENCE" });
    expect(f.state.submits).toBe(4);
    const final = await collectObserverPhase({ ...repair, mixed: { previous: first.unrelated! } });
    expect(final.unrelated).toEqual(first.unrelated);
    expect(final.observation.records).toHaveLength(5);
    expect(final.observation.records.slice(0, 4)).toEqual(first.observation.records);
    expect(proofInputs(final.observation).publicSignals[0]).toBe("4");
    expect(verifyObservation(final.observation, deployment, mixed)).toBeTrue();
    expect(calls).toEqual(["fund", "observe", "observe"]);
    expect(f.state.submits).toBe(5);
  }));

test("a restarted payer cannot attach a mixed authorization to an existing ordinary run", async () =>
  scenario(async (f) => {
    const { plan, source, deployment, server, store, effects, payer } = f;
    for (const index of [0, 1]) await payer.pay({ plan, effects, index });
    const replacement = createClassicPayer({
      source,
      deployment,
      server,
      store,
      mixed: { reportBuyer: Keypair.random().publicKey() },
    });
    await expect(replacement.payUnrelated({ plan, effects, approved: true })).rejects.toMatchObject({
      code: "SOURCE_MISMATCH",
    });
    expect(f.state.submits).toBe(2);
    await payer.pay({ plan, effects, index: 2 });
    expect(f.state.submits).toBe(3);
  }));
