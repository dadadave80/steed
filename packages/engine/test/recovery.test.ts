import { expect, test } from "bun:test";
import { termsHash } from "@steed/chain";
import {
  type Actor,
  type ExecutionInput,
  type Operation,
  openStore,
  type ReportExpiry,
  ServiceError,
  type StartInput,
} from "@steed/db";
import { checkScope, runAgent } from "@steed/payment-agent";
import { prove } from "@steed/prover/engine";
import { proofBundle, type Receipt, TERMS, TESTNET, XLM } from "@steed/schema";
import { authorizeEntry, Keypair, Transaction, xdr } from "@stellar/stellar-sdk";
import { unsignedApproval } from "../../accounts/src/protocol";
import { balance } from "../../sdk/test/fixture";
import { externalRefund, type Fixture, scenario } from "../../testnet/test/fixture";
import {
  checkClaimReplay,
  createEngine,
  type Disbursements,
  type Ledger,
  releaseDir,
  type SavedState,
} from "../src";
import { FLIGHT_WINDOWS, type Report } from "../src/desk";
import { buildPlan } from "../src/jobs";

const report: Report = {
  status: "confirmed",
  rail: "x402",
  asset: "XLM",
  priceStroops: TERMS.maxTool.toString(),
  chargedStroops: TERMS.maxTool.toString(),
  provider: "Steed Reconciliation",
  hash: "c".repeat(64),
  ledger: 850,
};
const reportReference = `report:${"5".repeat(64)}`;
const reportIntent = (caseId: string) => ({
  name: "report.v1",
  source: "machine-buyer",
  fingerprint: caseId,
});
const start = { kind: "start", input: { kind: "payments" } } as const;
const finish = { kind: "finish", input: {} } as const;
const earlierWindows = { work: TERMS.workSeconds, filing: TERMS.filingSeconds };
const repair = { kind: "repair", input: {} } as const;

async function harness(f: Fixture) {
  const { clock, deployment } = f.options;
  const database = await openStore({
    clock,
    network: "testnet",
    epoch: deployment.epoch,
    sqlitePath: ":memory:",
    encryptionKey: crypto.getRandomValues(new Uint8Array(32)),
  });
  let { actor } = await database.createSession();
  let runId: string | undefined;
  const stops = {
    after: "",
    report: "" as "" | "prepared" | "broadcast" | "confirmed",
    disabled: false,
    earlierWindows: false,
    chargeCount: 0,
    reads: 0,
    agentCount: 0,
    expiryReads: 0,
    observation: {} as Partial<ReportExpiry>,
  };
  const ledger: Ledger = {
    ...f.ledger,
    async perform(request) {
      // The release that funded this run built every flight with the longer windows.
      const calls = !stops.earlierWindows
        ? request.calls
        : request.calls.map((call) => {
            if (call.action.method !== "fund") return call;
            const { work: workSeconds, filing: filingSeconds } = earlierWindows;
            const plan = { ...call.action.plan, workSeconds, filingSeconds };
            return { ...call, action: { ...call.action, plan } };
          });
      const result = await f.ledger.perform({ ...request, calls });
      const last = request.calls.at(-1)?.action;
      const step = last?.method === "pay_once" ? `ticket.${last.index}` : last?.method;
      if (step && stops.after === step) {
        stops.after = "";
        throw new ServiceError("SERVICE_UNAVAILABLE");
      }
      return result;
    },
  };
  const payments: Disbursements = {
    rails: ["x402"],
    deny: checkScope,
    run: (input) => {
      stops.agentCount++;
      return runAgent(input);
    },
    async reportExpiry({ caseId, effects }) {
      stops.expiryReads++;
      expect(Object.keys(effects)).toEqual(["reserve"]);
      const { attempt, phase } = await effects.reserve(reportIntent(caseId));
      if (phase !== "broadcast" || !attempt) throw new ServiceError("PENDING_CHAIN");
      return {
        reference: attempt.reference,
        validUntil: attempt.validUntil,
        signatureExpirationLedger: 704,
        observedLedger: 705,
        observedAt: clock(),
        ...stops.observation,
      };
    },
    // The service's own suite exercises signed credentials. Model only its journal transitions here.
    async buy({ effects, caseId }) {
      stops.reads++;
      const effect = reportIntent(caseId);
      let saved = await effects.reserve(effect);
      if (saved.phase === "confirmed") return saved.result as Report;
      if (saved.phase === "reserved") {
        saved = await effects.prepare(effect, {
          reference: reportReference,
          material: "private-attempt",
          validUntil: clock() + 60,
        });
        if (stops.report === "prepared") throw new ServiceError("SERVICE_UNAVAILABLE");
      }
      if (saved.phase === "prepared" && (await effects.beginBroadcast(effect))) stops.chargeCount++;
      if (stops.report === "broadcast") throw new ServiceError("PENDING_CHAIN");
      await effects.settle(effect, "confirmed", report);
      if (stops.report === "confirmed") throw new ServiceError("SERVICE_UNAVAILABLE");
      return report;
    },
  };
  const engine = () => createEngine(ledger, { clock, payments: stops.disabled ? undefined : payments });
  async function process(operationId?: string) {
    const work = await database.take<SavedState>(operationId);
    if (!work) throw Error("Expected a leased command");
    try {
      const result = await engine().execute(work.context);
      return await database.complete(work.lease, result);
    } catch (error) {
      if (!(error instanceof ServiceError)) throw error;
      return database.fail(work.lease, error.code);
    }
  }
  async function execute(input: ExecutionInput) {
    const issued = await database.enqueue(actor, { ...input, key: crypto.randomUUID(), runId });
    runId = issued.runId;
    return process(issued.operationId);
  }
  async function current() {
    const state = (await database.getRun<SavedState>(actor, runId!)).state;
    if (!state) throw Error("Missing case state");
    return state;
  }
  async function claim() {
    const { request, revision } = await current();
    if (!request) throw Error("Missing proof request");
    const policy = request.witness.policy;
    const key = ledger.keys[policy];
    const proof = proofBundle.parse(
      await prove(request, {
        vk: key,
        wasm: await Bun.file(`${releaseDir}/${policy}.wasm`).bytes(),
        zkey: await Bun.file(`${releaseDir}/${policy}.zkey`).bytes(),
      }),
    );
    return execute({
      kind: "claims",
      input: { proof: proof.proof, publicSignals: proof.publicSignals, revision },
    });
  }
  async function signedStart(kind: StartInput["kind"] = "mission", windows?: typeof earlierWindows) {
    const owner = Keypair.random();
    actor = (await database.upgradeSession(actor, owner.publicKey())).actor;
    const draft = engine().draft(actor, { kind });
    const { nonce } = draft;
    const intent = windows
      ? {
          ...draft.intent,
          mandateHash: buildPlan(ledger, nonce, owner.publicKey(), { kind }, windows).hash,
        }
      : draft.intent;
    const { func, entry } = unsignedApproval(intent, f.controls.ledger);
    const signed = await authorizeEntry(entry, owner, f.controls.ledger + 50, TESTNET);
    const operation = await execute({
      kind: "start",
      input: {
        kind,
        approval: {
          func: func.toXdr("base64"),
          auth: [signed.toXdr("base64")],
          nonce,
          expires: intent.expires,
          owner: intent.owner,
        },
      },
    });
    return { operation, expires: intent.expires, mandateHash: intent.mandateHash };
  }
  const resume = (operation: Operation) => process(operation.operationId);
  const at = (time: number) => {
    f.controls.now = time;
  };
  return {
    database,
    execute,
    process,
    stops,
    current,
    claim,
    signedStart,
    resume,
    at,
    actor: (): Actor => actor,
    receipt: (id: string) => database.getReceipt<Receipt>(id),
  };
}
type Harness = Awaited<ReturnType<typeof harness>>;
function recovery(name: string, task: (h: Harness, f: Fixture) => Promise<void>) {
  test(
    name,
    () =>
      scenario(async (f) => {
        const h = await harness(f);
        try {
          await task(h, f);
        } finally {
          await h.database.close();
        }
      }),
    30000,
  );
}

recovery(
  "T20 · expired approval with a lost response is checked without a funding submission",
  async (h, f) => {
    f.controls.hidden = true;
    const { operation, expires } = await h.signedStart();
    expect(operation.status).toBe("pending");
    expect(f.signed).toHaveLength(1);
    h.at(expires + 1);
    expect((await h.resume(operation)).status).toBe("pending");
    f.controls.hidden = false;
    h.at(expires + 10);
    const result = await h.resume(operation);
    expect(result).toMatchObject({ status: "failed", error: { code: "EXPIRED" } });
    expect((await h.database.getRun(h.actor(), operation.runId)).terminal).toBeTrue();
    expect(f.signed).toHaveLength(1);
    expect(f.jobs.size).toBe(0);
  },
);

const agreedWindows = ({ agreement: a }: SavedState) => ({
  work: a.workEnd - a.openedAt,
  filing: a.claimEnd - a.workEnd,
});
for (const [kind, windows] of [
  ["mission", FLIGHT_WINDOWS],
  ["payments", earlierWindows],
] as const)
  recovery(`An owner approves the same ${kind} terms that the start funds`, async (h) => {
    const { operation, mandateHash } = await h.signedStart(kind);
    expect(operation.status).toBe("succeeded");
    const state = await h.current();
    expect(termsHash(state.agreement.id, state.internal.plan)).toBe(mandateHash);
    expect(agreedWindows(state)).toEqual(windows);
  });

recovery("A guest flight funded with the longer windows keeps them when it resumes", async (h, f) => {
  h.stops.earlierWindows = true;
  h.stops.after = "fund";
  const interrupted = await h.execute({ kind: "start", input: { kind: "mission" } });
  expect(interrupted.status).toBe("pending");
  h.stops.earlierWindows = false;
  h.at(f.controls.now + 10);
  expect((await h.resume(interrupted)).status).toBe("succeeded");
  expect(agreedWindows(await h.current())).toEqual(earlierWindows);
  expect(f.signed).toHaveLength(1);
});

for (const after of ["", "fund"])
  recovery(
    `An owner's flight keeps the longer windows it approved${after && ", even when it resumes"}`,
    async (h, f) => {
      h.stops.after = after;
      let { operation } = await h.signedStart("mission", earlierWindows);
      if (after) {
        expect(operation.status).toBe("pending");
        h.at(f.controls.now + 10);
        operation = await h.resume(operation);
      }
      expect(operation.status).toBe("succeeded");
      expect(agreedWindows(await h.current())).toEqual(earlierWindows);
      expect(f.signed).toHaveLength(2);
    },
  );

recovery(
  "T20 · post-funding crash preserves an authorized mission after the grant expires",
  async (h, f) => {
    h.stops.after = "fund";
    const { operation, expires } = await h.signedStart();
    expect(operation.status).toBe("pending");
    h.at(expires + 1);
    expect((await h.resume(operation)).status).toBe("succeeded");
    const saved = await h.current();
    expect(saved.history.map((item) => item.method)).toEqual(["approve", "fund"]);
    expect(f.signed).toHaveLength(2);
  },
);

recovery(
  "A verified external refund after three paid stipends survives a restart and finalizes once",
  async (h, f) => {
    const { runId } = await h.execute(start);
    await h.execute(finish);
    await h.claim();
    const saved = await h.current();
    const { id, claimEnd } = saved.agreement;
    const claim = saved.receipts[0]!;
    expect(claim.action).toBe("claim");
    h.at(claimEnd);
    const { hash, indexed, tx, requests } = await externalRefund(f, id);
    expect(tx.source).not.toBe(f.options.relayer.publicKey());
    const sends = f.signed.length;
    const simulations = f.controls.simulated;
    h.stops.after = "close";
    const interrupted = await h.process();
    expect(interrupted).toMatchObject({ status: "pending", runId });
    expect((await h.current()).receipts).toEqual([claim]);
    h.at(claimEnd + 10);
    expect((await h.resume(interrupted)).status).toBe("succeeded");
    const closed = await h.current();
    expect(closed.stage).toBe("returned");
    expect(closed.receipts).toHaveLength(2);
    expect(closed.receipts[0]).toEqual(claim);
    const refund = await h.receipt(closed.receipts[1]!.publicId);
    expect(refund).toMatchObject({
      revision: 2,
      previous: claim.publicId,
      action: "close",
      proof: null,
      delta: "0",
      agreement: saved.agreement,
      settledAt: claimEnd,
      confirmed: { hash, ledger: indexed.ledger, closedAt: claimEnd, eventIndex: 1 },
      fees: { paid: String(3n * XLM), held: "0", refunded: String(XLM) },
      principal: { paid: String(30n * XLM), held: "0", refunded: String(10n * XLM) },
    });
    expect(closed.history.at(-1)).toEqual({ method: "close", confirmed: refund.confirmed });
    expect((await h.database.getRun(h.actor(), runId)).terminal).toBeTrue();
    const events = await h.database.getEvents(h.actor(), runId);
    expect(events.filter((e) => e.type === "reserve.returned")).toHaveLength(1);
    expect(await h.database.take()).toBeNull();
    expect(requests).toHaveLength(2);
    expect(f.signed).toHaveLength(sends);
    expect(f.controls.simulated).toBe(simulations);
  },
);

recovery(
  "A missing external close stays unavailable until the real mission refund can be read",
  async (h, f) => {
    const { runId } = await h.execute({ kind: "start", input: { kind: "mission" } });
    const { agreement } = await h.current();
    h.at(agreement.claimEnd);
    const { page, indexed, hash } = await externalRefund(f, agreement.id);
    page.events = [];
    const missing = await h.process();
    expect(missing).toMatchObject({ status: "failed", error: { code: "HISTORY_UNAVAILABLE" } });
    expect((await h.current()).receipts).toHaveLength(0);
    expect((await h.database.getRun(h.actor(), runId)).terminal).toBeFalse();
    page.events = [indexed];
    h.at(agreement.claimEnd + 31);
    expect((await h.process()).status).toBe("succeeded");
    const state = await h.current();
    expect(state.receipts).toHaveLength(1);
    expect(await h.receipt(state.receipts[0]!.publicId)).toMatchObject({
      previous: null,
      revision: 1,
      action: "close",
      fees: { paid: "0", refunded: String(100n * XLM) },
      confirmed: { hash },
    });
    expect(f.signed).toHaveLength(2);
  },
);

recovery(
  "A prepared close never broadcasts over an external refund and a fresh lease can recover",
  async (h, f) => {
    await h.execute({ kind: "start", input: { kind: "mission" } });
    const { agreement } = await h.current();
    h.at(agreement.claimEnd);
    const work = (await h.database.take<SavedState>())!;
    const { context } = work;
    const effects = {
      ...context.effects,
      async beginBroadcast() {
        throw new ServiceError("SERVICE_UNAVAILABLE");
      },
    };
    const engine = createEngine(f.ledger, { clock: f.options.clock });
    await expect(engine.execute({ ...context, effects })).rejects.toMatchObject({
      code: "SERVICE_UNAVAILABLE",
    });
    expect(await effects.progress!()).toMatchObject([{ phase: "prepared" }]);
    const pending = await h.database.fail(work.lease, "SERVICE_UNAVAILABLE");
    expect(f.signed).toHaveLength(1);
    const { hash, requests } = await externalRefund(f, agreement.id);
    h.at(agreement.claimEnd + 5);
    expect(await h.resume(pending)).toMatchObject({
      status: "failed",
      error: { code: "ALREADY_APPLIED" },
    });
    expect(requests).toHaveLength(0);
    expect((await h.current()).receipts).toHaveLength(0);
    h.at(agreement.claimEnd + 36);
    expect((await h.process()).status).toBe("succeeded");
    expect((await h.current()).receipts[0]?.confirmed?.hash).toBe(hash);
    expect(requests).toHaveLength(1);
    expect(f.signed).toHaveLength(2);
  },
);

recovery(
  "A permissionless refund cannot bridge missing or different local settlement history",
  async (h, f) => {
    await h.execute(start);
    await h.execute(finish);
    await h.claim();
    const state = await h.current();
    h.at(state.agreement.claimEnd);
    await externalRefund(f, state.agreement.id);
    const { context } = (await h.database.take<SavedState>())!;
    const engine = createEngine(f.ledger, { clock: f.options.clock });
    const check = (current: SavedState) => engine.execute({ ...context, current });
    const { agreement, receipts, history, principal } = state;
    const first = receipts[0]!;
    for (const current of [
      { ...state, history: history.filter((e) => e.method !== "fund") },
      { ...state, receipts: [] },
      { ...state, receipts: [{ ...first, confirmed: { ...first.confirmed!, hash: "0".repeat(64) } }] },
      { ...state, agreement: { ...agreement, sponsor: agreement.payee } },
      { ...state, agreement: { ...agreement, openedAt: agreement.openedAt - 1 } },
      { ...state, principal: { ...principal!, paid: "0" } },
    ])
      await expect(check(current)).rejects.toMatchObject({ code: "SOURCE_MISMATCH" });
    await expect(check({ ...state, revision: 0 })).rejects.toMatchObject({ code: "STALE_REVISION" });
    expect(await context.effects.progress!()).toEqual([]);
    expect(f.signed).toHaveLength(6);
  },
);

recovery(
  "An unresolved local close reconciles its own hash even after the job has closed",
  async (h, f) => {
    await h.execute({ kind: "start", input: { kind: "mission" } });
    const { agreement } = await h.current();
    h.at(agreement.claimEnd);
    f.controls.hidden = true;
    let reads = 0;
    f.options.server.getEvents = async () => {
      reads++;
      throw Error("unexpected discovery");
    };
    const pending = await h.process();
    expect(pending).toMatchObject({ status: "pending", error: { code: "PENDING_CHAIN" } });
    const hash = Buffer.from(f.signed.at(-1)!.hash()).toString("hex");
    f.controls.hidden = false;
    h.at(agreement.claimEnd + 10);
    expect((await h.resume(pending)).status).toBe("succeeded");
    expect((await h.current()).receipts[0]!.confirmed?.hash).toBe(hash);
    expect(f.signed).toHaveLength(2);
    expect(reads).toBe(0);
  },
);

for (const count of [1, 2, 3]) {
  recovery(
    `T20 · recover ${count} paid ticket${count === 1 ? "" : "s"} after work expiry, then prove and refund once`,
    async (h, f) => {
      await h.execute(start);
      const { agreement } = await h.current();
      h.stops.after = `ticket.${count - 1}`;
      const interruption = await h.execute(finish);
      expect(interruption.status).toBe("pending");
      h.at(agreement.workEnd);
      expect((await h.resume(interruption)).status).toBe("succeeded");
      const saved = await h.current();
      expect(saved.stage).toBe("provable");
      expect(saved.payment?.transfers).toHaveLength(count);
      expect(saved.payment?.assessment?.qualified).toBe(count);
      expect(saved.payment?.report).toBeNull();
      expect(saved.payment?.steps.at(-1)?.mode).toBe("Deterministic fallback");
      expect(h.stops.reads).toBe(0);
      expect(h.stops.agentCount).toBe(1);
      expect(f.signed).toHaveLength(count + 1);
      expect((await h.claim()).status).toBe("succeeded");
      h.at(agreement.claimEnd);
      expect((await h.process()).status).toBe("succeeded");
      const closed = await h.current();
      expect(closed.stage).toBe("returned");
      expect(closed.fees.paid).toBe(String(BigInt(count) * XLM));
      expect(closed.fees.refunded).toBe(String(BigInt(4 - count) * XLM));
      expect(closed.principal?.refunded).toBe(String(BigInt(4 - count) * TERMS.beneficiary));
      expect(closed.receipts).toHaveLength(2);
      expect(f.signed).toHaveLength(count + 3);
    },
  );
}

for (const phase of ["prepared", "broadcast", "confirmed"] as const) {
  recovery(
    `T20 · reconcile a ${phase} service charge after expiry without a second payment`,
    async (h, f) => {
      await h.execute(start);
      const { agreement } = await h.current();
      h.stops.report = phase;
      const interrupted = await h.execute(finish);
      expect(interrupted.status).toBe("pending");
      expect(f.signed).toHaveLength(4);
      h.at(agreement.workEnd + 1);
      if (phase === "broadcast") {
        expect((await h.resume(interrupted)).status).toBe("pending");
        expect((await h.current()).payment?.transfers).toHaveLength(0);
        expect(h.stops.chargeCount).toBe(1);
        h.at(agreement.workEnd + 10);
      } else h.stops.disabled = true;
      h.stops.report = "";
      expect((await h.resume(interrupted)).status).toBe("succeeded");
      const saved = await h.current();
      expect(saved.stage).toBe("provable");
      expect(saved.evidence?.count).toBe(3);
      expect(saved.payment?.report).toEqual(phase === "prepared" ? null : report);
      expect(h.stops.reads).toBe(phase === "broadcast" ? 3 : 1);
      expect(h.stops.chargeCount).toBe(phase === "prepared" ? 0 : 1);
      expect(h.stops.agentCount).toBe(1);
      expect(f.signed).toHaveLength(4);
    },
  );
}

recovery(
  "T20 · the last repair transfer can land before expiry while its worker resumes after expiry",
  async (h, f) => {
    await h.execute(start);
    await h.execute(finish);
    expect((await h.claim()).status).toBe("succeeded");
    const partial = await h.current();
    h.stops.after = "ticket.3";
    const interrupted = await h.execute(repair);
    expect(interrupted.status).toBe("pending");
    h.at(partial.agreement.workEnd + 1);
    h.stops.disabled = true;
    expect((await h.resume(interrupted)).status).toBe("succeeded");
    const saved = await h.current();
    expect(saved.payment?.report).toEqual(report);
    expect(saved.payment?.transfers).toHaveLength(4);
    expect(saved.payment?.assessment?.qualified).toBe(4);
    expect(h.stops.chargeCount).toBe(1);
    expect(h.stops.reads).toBe(1);
    expect((await h.claim()).status).toBe("succeeded");
    const paid = await h.current();
    expect(paid.receipts[1]?.delta).toBe(String(XLM));
    expect(paid.stage).toBe("paid");
    expect(f.signed).toHaveLength(7);
  },
);

recovery(
  "T20 · an unknown transfer blocks the deadline refund until its exact hash is resolved",
  async (h, f) => {
    await h.execute(start);
    const { agreement } = await h.current();
    f.controls.hidden = true;
    f.controls.drop = true;
    const interrupted = await h.execute(finish);
    expect(interrupted.status).toBe("pending");
    h.at(agreement.claimEnd + 1);
    expect((await h.resume(interrupted)).status).toBe("pending");
    expect(await h.database.take()).toBeNull();
    expect(f.signed).toHaveLength(2);
    f.controls.hidden = false;
    f.controls.drop = false;
    h.at(agreement.claimEnd + 12);
    expect((await h.resume(interrupted)).status).toBe("succeeded");
    const recovered = await h.current();
    expect(recovered.request).toBeNull();
    expect(recovered.evidence?.count).toBe(1);
    expect(h.stops.chargeCount).toBe(0);
    expect(f.signed).toHaveLength(2);
    expect((await h.process()).status).toBe("succeeded");
    const closed = await h.current();
    expect(closed.stage).toBe("returned");
    expect(closed.fees.refunded).toBe(String(4n * XLM));
    expect(closed.principal?.paid).toBe(String(10n * XLM));
    expect(closed.principal?.refunded).toBe(String(30n * XLM));
    expect(f.signed).toHaveLength(3);
  },
);

for (const thirdParty of [false, true])
  recovery(
    "T20 · an unlanded expired claim can release only the fixed refund, external=" + thirdParty,
    async (h, f) => {
      await h.execute(start);
      await h.execute(finish);
      const { agreement: a } = await h.current();
      const { server, relayer } = f.options;
      const send = server.sendTransaction;
      let sends = 0;
      let signedSequence = 0n;
      server.sendTransaction = async (tx) => {
        if (!(tx instanceof Transaction)) throw Error();
        sends++;
        signedSequence = BigInt(tx.sequence);
        throw Error("No response before inclusion");
      };
      const pending = await h.claim();
      expect(pending.status).toBe("pending");
      expect(sends).toBe(1);
      const prepared = f.controls.simulated;
      const entries = server.getLedgerEntries;
      let offset = 0n;
      let lag = 0;
      let wrongSource = false;
      let staleJob = false;
      server.getLedgerEntries = async (...keys) => {
        if (keys.length !== 1 || keys[0]?.type !== "account") {
          return entries(...keys);
        }
        const account = balance(
          wrongSource ? f.options.worker.publicKey() : relayer.publicKey(),
          100n * XLM,
        );
        if (account.type !== "account") throw Error();
        const val = xdr.LedgerEntryData.account(
          new xdr.AccountEntry({ ...account.account, seqNum: signedSequence - 1n + offset }),
        );
        return {
          entries: [{ key: keys[0], val, lastModifiedLedgerSeq: f.controls.ledger - 1 }],
          latestLedger: f.controls.ledger - lag + (staleJob ? 1 : 0),
        };
      };
      const stillPending = async (at: number) => {
        h.at(at);
        expect((await h.resume(pending)).status).toBe("pending");
        expect((await h.current()).receipts).toHaveLength(0);
      };
      // A lookup miss and wall time are insufficient, including after signed expiry.
      await stillPending(a.claimEnd - 1);
      offset = 1n;
      await stillPending(a.claimEnd + 40);
      offset = -1n;
      await stillPending(a.claimEnd + 90);
      offset = 0n;
      wrongSource = true;
      await stillPending(a.claimEnd + 170);
      wrongSource = false;
      lag = 1;
      await stillPending(a.claimEnd + 260);
      lag = 0;
      staleJob = true;
      await stillPending(a.claimEnd + 350);
      staleJob = false;
      f.controls.lag = 2;
      await stillPending(a.claimEnd + 480);
      f.controls.lag = 0;
      server.sendTransaction = send;
      h.at(a.claimEnd + 610);
      const other = thirdParty ? await externalRefund(f, a.id) : undefined;
      const failed = await h.resume(pending);
      expect(failed.status).toBe("failed");
      expect(failed.error?.code).toBe("PROCESSING_FAILED");
      expect(sends).toBe(1);
      expect(f.controls.simulated).toBe(prepared);
      expect((await h.process()).status).toBe("succeeded");
      const done = await h.current();
      expect(done.revision).toBe(1);
      expect(done.stage).toBe("returned");
      expect(done.fees.paid).toBe("0");
      expect(done.fees.refunded).toBe(String(4n * XLM));
      expect(done.principal?.paid).toBe(String(30n * XLM));
      expect(done.principal?.refunded).toBe(String(10n * XLM));
      expect(done.receipts[0]?.action).toBe("close");
      if (other) expect(done.receipts[0]?.confirmed?.hash).toBe(other.hash);
      expect(f.signed).toHaveLength(5);
      expect(await h.database.take()).toBeNull();
    },
  );

recovery("T20 · resume a confirmed claim under its original proof after filing closes", async (h, f) => {
  await h.execute(start);
  await h.execute(finish);
  h.stops.after = "claim";
  const interrupted = await h.claim();
  expect(interrupted.status).toBe("pending");
  const { agreement } = await h.current();
  h.at(agreement.claimEnd + 1);
  expect((await h.resume(interrupted)).status).toBe("succeeded");
  expect(f.signed).toHaveLength(5);
  const saved = await h.current();
  expect(saved.stage).toBe("held");
  expect(saved.fees.paid).toBe(String(3n * XLM));
  expect(saved.receipts).toHaveLength(1);
  h.stops.after = "close";
  const close = await h.process();
  expect(close.status).toBe("pending");
  h.at(agreement.claimEnd + 10);
  expect((await h.resume(close)).status).toBe("succeeded");
  const terminal = await h.current();
  expect(terminal.stage).toBe("returned");
  expect(terminal.fees.refunded).toBe(String(XLM));
  expect(terminal.principal?.refunded).toBe(String(10n * XLM));
  expect(terminal.receipts).toHaveLength(2);
  const receipt = await h.receipt(terminal.receipts.at(-1)!.publicId);
  expect(receipt.previous).toBe(saved.receipts[0]!.publicId);
  expect(f.signed).toHaveLength(6);
  expect(await h.database.take()).toBeNull();
});

recovery(
  "T20 · a landed revocation can resume past the filing deadline without a new signature",
  async (h, f) => {
    await h.execute(start);
    const { agreement } = await h.current();
    h.stops.after = "revoke";
    const interrupted = await h.execute({ kind: "revoke", input: {} });
    expect(interrupted.status).toBe("pending");
    h.at(agreement.claimEnd + 1);
    expect((await h.resume(interrupted)).status).toBe("succeeded");
    expect((await h.current()).revoked).toBeTrue();
    expect(f.signed).toHaveLength(2);
    expect((await h.process()).status).toBe("succeeded");
    const closed = await h.current();
    expect(closed.principal?.refunded).toBe(String(40n * XLM));
    expect(closed.fees.refunded).toBe(String(4n * XLM));
    expect(f.signed).toHaveLength(3);
  },
);

recovery(
  "T20 · an unsent expired execution cannot start work or delay its scheduled refund",
  async (h, f) => {
    await h.execute(start);
    const { agreement } = await h.current();
    f.controls.now = agreement.claimEnd;
    const expired = await h.execute(finish);
    expect(expired).toMatchObject({ status: "failed", error: { code: "EXPIRED" } });
    expect(f.signed).toHaveLength(1);
    expect(h.stops.agentCount).toBe(0);
    expect((await h.process()).status).toBe("succeeded");
    expect((await h.current()).principal?.refunded).toBe(String(40n * XLM));
    expect(f.signed).toHaveLength(2);
  },
);

recovery(
  "T20 · queue a refund instead of presenting a late proof after a confirmed handoff crash",
  async (h, f) => {
    await h.execute({ kind: "start", input: { kind: "mission" } });
    const { agreement, mission } = await h.current();
    h.at(mission!.endsAt);
    h.stops.after = "seal";
    const interrupted = await h.execute(finish);
    expect(interrupted.status).toBe("pending");
    h.at(agreement.claimEnd + 1);
    expect((await h.resume(interrupted)).status).toBe("succeeded");
    const recovered = await h.current();
    expect(recovered.stage).toBe("held");
    expect(recovered.request).toBeNull();
    expect(recovered.evidence?.count).toBe(1);
    expect((await h.process()).status).toBe("succeeded");
    const closed = await h.current();
    expect(closed.stage).toBe("returned");
    expect(closed.fees.refunded).toBe(String(100n * XLM));
    expect(f.signed).toHaveLength(3);
  },
);

recovery(
  "T19 / T20 · a report with unknown outcome cannot trap the fourth transfer or unearned fees",
  async (h, f) => {
    await h.execute(start);
    const { agreement } = await h.current();
    const end = agreement.claimEnd;
    h.stops.report = "broadcast";
    const pending = await h.execute(finish);
    expect(pending.status).toBe("pending");
    const { runId } = pending;
    // The original intent can still reconcile while filing remains open.
    h.at(end - 1);
    expect((await h.resume(pending)).status).toBe("pending");
    expect(h.stops.expiryReads).toBe(0);
    expect(h.stops.reads).toBe(2);
    // Wall time alone is insufficient. The exact signature can still land at its final ledger.
    for (const [seconds, observation] of [
      [6, { observedLedger: 704 }],
      [20, { observedAt: end - 1 }],
      [45, { reference: `report:${"9".repeat(64)}` }],
    ] as const) {
      h.at(end + seconds);
      h.stops.observation = observation;
      expect((await h.resume(pending)).status).toBe("pending");
      expect(await h.database.quarantinedReport(runId)).toBeNull();
      expect((await h.current()).payment?.reportStatus).toBeUndefined();
      expect(await h.database.take()).toBeNull();
      expect(f.signed).toHaveLength(4);
    }
    h.at(end + 90);
    h.stops.observation = {};
    expect((await h.resume(pending)).status).toBe("succeeded");
    const recovered = await h.current();
    expect(recovered.stage).toBe("held");
    expect(recovered.request).toBeNull();
    expect(recovered.payment?.transfers).toHaveLength(3);
    expect(recovered.payment?.reportStatus).toBe("unresolved");
    expect(recovered.payment?.report).toBeNull();
    expect(h.stops.reads).toBe(2);
    expect(h.stops.agentCount).toBe(1);
    expect(h.stops.chargeCount).toBe(1);
    expect(h.stops.expiryReads).toBe(4);
    const events = await h.database.getEvents(h.actor(), runId);
    expect(events.filter((e) => e.type === "report.unresolved")).toMatchObject([
      { visibility: "private", payload: { rail: "x402" } },
    ]);
    expect(JSON.stringify(events)).not.toContain(reportReference);
    expect(await h.database.quarantinedReport(runId)).toMatchObject({
      operationId: pending.operationId,
      reference: reportReference,
      signatureExpirationLedger: 704,
      observedLedger: 705,
    });
    expect((await h.process()).status).toBe("succeeded");
    const closed = await h.current();
    expect(closed.stage).toBe("returned");
    expect(closed.payment?.reportStatus).toBe("unresolved");
    expect(closed.payment?.report).toBeNull();
    expect(closed.principal).toMatchObject({
      paid: String(30n * XLM),
      held: "0",
      refunded: String(10n * XLM),
    });
    expect(closed.fees).toMatchObject({ paid: "0", held: "0", refunded: String(4n * XLM) });
    expect(closed.receipts).toHaveLength(1);
    const receipt = await h.receipt(closed.receipts[0]!.publicId);
    expect(receipt.action).toBe("close");
    expect(receipt.principal).toEqual(closed.principal);
    expect(receipt.fees).toEqual(closed.fees);
    expect(JSON.stringify(receipt)).not.toMatch(/report|unresolved|private-attempt/i);
    expect(await h.database.take()).toBeNull();
    expect(f.signed).toHaveLength(5);
    expect(h.stops.chargeCount).toBe(1);
  },
);

recovery(
  "T20 · a confirmed report stays confirmed when recovery follows the claim deadline",
  async (h, f) => {
    await h.execute(start);
    const { agreement } = await h.current();
    h.stops.report = "confirmed";
    const pending = await h.execute(finish);
    h.at(agreement.claimEnd);
    expect((await h.resume(pending)).status).toBe("succeeded");
    expect(h.stops.expiryReads).toBe(0);
    expect(await h.database.quarantinedReport(pending.runId)).toBeNull();
    expect((await h.current()).payment?.report).toEqual(report);
    expect((await h.process()).status).toBe("succeeded");
    expect((await h.current()).payment?.reportStatus).toBeUndefined();
    expect(f.signed).toHaveLength(5);
    expect(h.stops.chargeCount).toBe(1);
  },
);

recovery(
  "Repeat simulation binds the Testnet receipt, case and exact claim journal without a new signed transaction",
  async (h, f) => {
    await h.execute(start);
    await h.execute(finish);
    expect((await h.claim()).status).toBe("succeeded");
    const state = await h.current();
    const publicId = state.receipts[0]!.publicId;
    const original = await h.receipt(publicId);
    const sent = f.signed.length;
    const attempts = h.stops.chargeCount;
    let simulated = 0;
    const { server, clock } = f.options;
    server.simulateTransaction = async (tx, _, mode) => {
      simulated++;
      expect(mode).toBe("enforce");
      expect(tx.signatures).toHaveLength(0);
      return {
        id: "repeat",
        _parsed: true,
        latestLedger: f.controls.ledger,
        events: [],
        error: "HostError: Error(Contract, #9)",
      };
    };
    function check(saved = state, r = original) {
      return checkClaimReplay(f.ledger, saved, publicId, async () => r, clock());
    }
    const altered = structuredClone(original);
    altered.proof!.publicSignals[0] = "0";
    const unbound = structuredClone(state);
    unbound.internal.calls.findLast((call) => call.method === "claim")!.args[1] = "00000000";
    for (const attempt of [
      () => check(unbound),
      () => check(state, altered),
      () => check(state, { ...original, publicId: "unrelated-receipt" }),
      () => check(state, { ...original, agreement: { ...original.agreement, id: "7".repeat(64) } }),
      () => check(state, { ...original, confirmed: { ...original.confirmed!, hash: "0".repeat(64) } }),
    ]) {
      await expect(attempt()).rejects.toMatchObject({ code: "UNTRUSTED_EVIDENCE" });
    }
    expect(simulated).toBe(0);
    expect(await check()).toEqual({
      publicId,
      revision: original.revision,
      network: "testnet",
      ledger: f.controls.ledger,
      reason: "STALE_REVISION",
      additionalStroops: "0",
    });
    expect(simulated).toBe(1);
    expect(f.signed).toHaveLength(sent);
    expect(h.stops.chargeCount).toBe(attempts);
    expect(await h.current()).toEqual(state);
  },
);
