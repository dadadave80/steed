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
import type { ExecutionInput } from "@steed/db";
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
import { testnetRpc } from "@steed/sdk/rpc";
import { Address, authorizeEntry, Keypair, Networks, scValToNative } from "@stellar/stellar-sdk";
import { createTestnetLedger } from "../src/index.ts";
import { contextFor, type Fixture, scenario } from "./fixture.ts";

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
