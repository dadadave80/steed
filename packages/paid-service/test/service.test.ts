import { expect, setSystemTime, test } from "bun:test";
import { type Attempt, type EffectJournal, type EffectState, openStore, ServiceError } from "@steed/db";
import {
  FeeBumpTransaction,
  Networks,
  type rpc,
  scValToNative,
  Transaction,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import { decodePaymentSignatureHeader, encodePaymentSignatureHeader } from "@x402/core/http";
import { Hono } from "hono";
import { createPaidService, type Rail } from "../src/index.ts";
import { digest } from "../src/transfer.ts";
import { fixtureLedger } from "./ledger.ts";

async function scenario(
  task: (f: Awaited<ReturnType<typeof setup>>) => Promise<void>,
  options?: Parameters<typeof fixtureLedger>[0],
) {
  const context = await setup(options);
  try {
    await task(context);
  } finally {
    context.fixture.close();
    await context.store.close();
  }
}
async function setup(options?: Parameters<typeof fixtureLedger>[0]) {
  let time = Math.floor(Date.now() / 1000);
  const store = await openStore({
    sqlitePath: ":memory:",
    clock: () => time,
    epoch: crypto.randomUUID(),
    network: "testnet",
    encryptionKey: crypto.getRandomValues(new Uint8Array(32)),
  });
  const { actor } = await store.createSession();
  const operation = await store.enqueue(actor, {
    key: "start-payments",
    kind: "start",
    input: { kind: "payments" },
  });
  const job = await store.take(operation.operationId);
  if (!job) throw new Error("Missing lease");
  const fixture = fixtureLedger(options);
  const api = new Hono();
  const controls = { drop: false, statuses: [] as number[], mutate: (response: Response) => response };
  const service = createPaidService({
    ...fixture.config,
    store,
    transport: async (request) => {
      const response = await api.request(request);
      controls.statuses.push(response.status);
      if (controls.drop && response.ok) throw new Error("Lost response");
      return controls.mutate(response);
    },
  });
  api.route("/api/v1/paid", service.router);
  const purchase = (rail: Rail, effects: EffectJournal = job.context.effects, confirmed = [0, 1, 2]) =>
    service.buy({
      caseId: operation.runId,
      rail,
      confirmed,
      effects,
    });
  async function reclaim() {
    time += store.leaseSeconds + 1;
    const next = await store.take(operation.operationId);
    if (!next) throw new Error("Lease unavailable");
    return next.context.effects;
  }
  return { store, fixture, controls, service, api, operation, actor, job, purchase, reclaim };
}
for (const rail of ["x402", "mpp"] as const) {
  test(`T18 · ${rail} requires the same signed HTTPS identity before the seller checks deployment`, async () => {
    await scenario(async ({ fixture, store, operation, job }) => {
      const other = "https://other.invalid";
      let checked = 0;
      const seller = createPaidService({
        ...fixture.config,
        store,
        origin: other,
        beforeReport: async () => {
          checked++;
        },
      });
      const app = new Hono().route("/api/v1/paid", seller.router);
      const statuses: number[] = [];
      const buyer = createPaidService({
        ...fixture.config,
        store,
        async transport(request) {
          const response = await app.request(other + new URL(request.url).pathname, {
            headers: request.headers,
          });
          statuses.push(response.status);
          return response;
        },
      });
      await expect(
        buyer.buy({
          caseId: operation.runId,
          rail,
          confirmed: [0, 1, 2],
          effects: job.context.effects,
        }),
      ).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
      expect(statuses).toEqual([403]);
      expect(checked).toBe(0);
      expect(fixture.state.broadcasts).toBe(0);
    });
  });

  test(`T18 / T32 · ${rail} obtains a signed service report over Hono and refreshes it after repair`, async () => {
    await scenario(async ({ fixture, controls, api, store, operation, purchase, job, actor }) => {
      const denied = await api.request(`https://case.invalid/api/v1/paid/v1/reports/${"a".repeat(64)}`);
      expect(denied.status).toBe(403);
      const receipt = await purchase(rail);
      expect(receipt).toMatchObject({
        rail,
        status: "confirmed",
        priceStroops: "100000",
        chargedStroops: "100000",
        asset: "XLM",
      });
      expect(receipt.hash).toBe([...fixture.confirmed.keys()][0]!);
      if (rail === "mpp") {
        const recorded = fixture.confirmed.get(receipt.hash!)!;
        const envelope = TransactionBuilder.fromXdr(recorded.envelopeXdr, Networks.TESTNET);
        expect(recorded.feeBump).toBe(false);
        expect(recorded.resultXdr.result.type).toBe("txSuccess");
        expect(envelope).toBeInstanceOf(Transaction);
        if (!(envelope instanceof Transaction)) throw new Error("Unexpected MPP wrapper");
        expect(envelope.source).toBe(fixture.config.mppFeePayer.publicKey());
        expect(Buffer.from(envelope.hash()).toString("hex")).toBe(recorded.txHash);
      }
      expect(controls.statuses).toEqual([402, 200]);
      expect(fixture.state.broadcasts).toBe(1);
      expect(fixture.state.verifies).toBe(rail === "x402" ? 1 : 0);
      expect(fixture.state.settles).toBe(rail === "x402" ? 1 : 0);
      await store.complete(job.lease, { state: { count: 3 } });
      const op = await store.enqueue(actor, {
        kind: "repair",
        key: "fix-payment",
        runId: operation.runId,
        input: {},
      });
      const resume = await store.take(op.operationId);
      if (!resume) throw new Error("Missing repair");
      expect(
        await purchase(rail === "mpp" ? "x402" : "mpp", resume.context.effects, [0, 1, 2, 3]),
      ).toEqual(receipt);
      expect(controls.statuses).toEqual([402, 200, 200]);
      expect(fixture.state.broadcasts).toBe(1);
    });
  });
}

for (const rail of ["x402", "mpp"] as const) {
  test(`T20 · recover a lost ${rail} response on a fresh worker, with no second service payment`, async () => {
    await scenario(async ({ controls, purchase, store, fixture, operation, reclaim }) => {
      controls.drop = true;
      await expect(purchase(rail)).rejects.toMatchObject({ code: "PENDING_CHAIN" });
      expect(fixture.state.broadcasts).toBe(1);
      const fresh = createPaidService({ ...fixture.config, store });
      const effects = await reclaim();
      const recovered = await fresh.buy({
        caseId: operation.runId,
        rail: rail === "mpp" ? "x402" : "mpp",
        confirmed: [0, 1, 2],
        effects,
      });
      expect(recovered).toMatchObject({ rail, hash: [...fixture.confirmed.keys()][0] });
      expect(fixture.state.broadcasts).toBe(1);
    });
  });
  test(`T19 · ${rail} refuses nested transfer instructions and an altered challenge`, async () => {
    await scenario(async ({ fixture, purchase, controls }) => {
      controls.mutate = (response) => {
        const header = rail === "mpp" ? "www-authenticate" : "payment-required";
        const replacement = new Response(null, { status: response.status, headers: response.headers });
        replacement.headers.set(header, "replaced");
        return replacement;
      };
      await expect(purchase(rail)).rejects.toMatchObject({ code: "NOT_AUTHORIZED" });
      expect(fixture.state.nonce).toBe(1n);
      controls.mutate = (response) => response;
      fixture.state.wrongInvocation = true;
      await expect(purchase(rail)).rejects.toThrow();
      expect(fixture.state.broadcasts).toBe(0);
    });
  });
}

test("T20 · an expired unsigned submission window fails without broadcasting", async () => {
  await scenario(async ({ fixture, purchase, job, controls }) => {
    const effects = {
      ...job.context.effects,
      beginBroadcast: async () => {
        throw new ServiceError("EXPIRED");
      },
    };
    await expect(purchase("x402", effects)).rejects.toMatchObject({ code: "EXPIRED" });
    expect(controls.statuses).toEqual([402]);
    expect(fixture.state.broadcasts).toBe(0);
  });
});

test("T19 · a missing transaction or an unexpected transfer event keeps both rails locked", async () => {
  await scenario(async ({ fixture, purchase, reclaim, service, operation }) => {
    fixture.state.delay = true;
    await expect(purchase("x402")).rejects.toMatchObject({ code: "PENDING_CHAIN" });
    expect(fixture.state.broadcasts).toBe(1);
    fixture.state.missing = false;
    fixture.state.wrongEvent = true;
    const effects = await reclaim();
    await expect(purchase("mpp", effects)).rejects.toMatchObject({ code: "PENDING_CHAIN" });
    await expect(
      service.reconcileCharge({ caseId: operation.runId, hash: "0".repeat(64) }),
    ).rejects.toThrow();
    fixture.state.wrongEvent = false;
    const receipt = await purchase("mpp", effects);
    expect(receipt).toMatchObject({ rail: "x402", status: "confirmed" });
    expect(fixture.state.broadcasts).toBe(1);
  });
});

test("T19 · refuse non-Testnet, an unauthorized case read and an incomplete report before signing", async () => {
  await scenario(async ({ fixture, purchase, controls, job }) => {
    fixture.state.network = "untrusted";
    await expect(purchase("x402")).rejects.toMatchObject({ code: "WRONG_NETWORK" });
    await expect(purchase("x402", job.context.effects, [0, 1])).rejects.toMatchObject({
      code: "NOT_AUTHORIZED",
    });
    expect(controls.statuses).toEqual([]);
    expect(fixture.state.broadcasts).toBe(0);
  });
});

test("T32 · a concurrent race across rails issues a single entitlement", async () => {
  await scenario(async ({ fixture, purchase, reclaim }) => {
    const results = await Promise.allSettled([purchase("x402"), purchase("mpp")]);
    const successful = results.filter((r) => r.status === "fulfilled");
    expect(successful.length).toBeGreaterThan(0);
    expect(fixture.state.broadcasts).toBe(1);
    const recovered = await purchase("mpp", await reclaim());
    expect(recovered.hash).toBe([...fixture.confirmed.keys()][0]!);
    expect(fixture.state.broadcasts).toBe(1);
  });
});

test("T18 / T20 · a fee-bumped x402 transfer retains its exact signed operation on recovery", async () => {
  await scenario(
    async ({ fixture, store, operation, purchase, reclaim }) => {
      fixture.state.delay = true;
      await expect(purchase("x402")).rejects.toMatchObject({ code: "PENDING_CHAIN" });
      const [stored] = fixture.confirmed.values();
      if (!stored) throw new Error("Missing submitted transaction");
      const envelope = TransactionBuilder.fromXdr(stored.envelopeXdr, Networks.TESTNET);
      if (!(envelope instanceof FeeBumpTransaction)) throw new Error("Missing fee-bump envelope");
      const inner = envelope.innerTransaction;
      const innerHash = Buffer.from(inner.hash()).toString("hex");
      const outerHash = Buffer.from(envelope.hash()).toString("hex");
      expect(envelope.feeSource).toBe(fixture.feeSource);
      expect(inner.source).toBe(fixture.source);
      expect(envelope.feeSource).not.toBe(inner.source);
      expect(outerHash).not.toBe(innerHash);
      expect(stored.feeBump).toBe(true);
      expect(stored.txHash).toBe(outerHash);
      const raw = inner.toEnvelope();
      if (raw.type !== "envelopeTypeTx") throw new Error("Unexpected inner envelope");
      expect(raw.value.tx.operations).toHaveLength(1);
      expect(raw.value.tx.operations[0]!.toXdr("hex")).toBe(fixture.state.authorized);

      const recovered = createPaidService({ ...fixture.config, store });
      fixture.state.missing = false;
      await expect(
        recovered.reconcileCharge({ caseId: operation.runId, hash: innerHash }),
      ).rejects.toMatchObject({ code: "PENDING_CHAIN" });
      const receipt = await recovered.buy({
        caseId: operation.runId,
        rail: "mpp",
        confirmed: [0, 1, 2],
        effects: await reclaim(),
      });
      expect(receipt).toMatchObject({
        status: "confirmed",
        rail: "x402",
        hash: outerHash,
        ledger: stored.ledger,
        chargedStroops: "100000",
      });
      expect(fixture.state.settles).toBe(1);
      expect(fixture.state.broadcasts).toBe(1);
    },
    { feeBump: true },
  );
});

type Success = rpc.Api.GetSuccessfulTransactionResponse;
const faults = [
  "wrong inner hash",
  "failed inner transaction",
  "failed inner operation",
  "fee-bump flag",
  "ordinary result",
] as const;

// Alter only the RPC response. Keep the signed transaction, SUCCESS status and transfer event intact.
function conflict(record: Success, fault: (typeof faults)[number]): Success {
  const outer = record.resultXdr.result;
  if (outer.type !== "txFeeBumpInnerSuccess") throw new Error("Missing fee-bump result");
  const pair = outer.innerResultPair;
  const inner = pair.result.result;
  if (inner.type !== "txSuccess") throw new Error("Missing successful inner result");
  if (fault === "fee-bump flag") return { ...record, feeBump: false };
  const hash = Uint8Array.from(pair.transactionHash.toBytes());
  if (fault === "wrong inner hash") hash[0] = hash[0]! ^ 1;
  const failed = xdr.OperationResult.opInner(
    xdr.OperationResultTr.invokeHostFunction(xdr.InvokeHostFunctionResult.invokeHostFunctionTrapped()),
  );
  const result =
    fault === "failed inner transaction"
      ? xdr.InnerTransactionResultResult.txFailed([failed])
      : xdr.InnerTransactionResultResult.txSuccess(
          fault === "failed inner operation" ? [failed] : inner.results,
        );
  const wrapper = xdr.TransactionResultResult.txFeeBumpInnerSuccess(
    new xdr.InnerTransactionResultPair({
      transactionHash: hash,
      result: new xdr.InnerTransactionResult({
        feeCharged: pair.result.feeCharged,
        result,
        ext: xdr.InnerTransactionResultExt.v0(),
      }),
    }),
  );
  const resultXdr = new xdr.TransactionResult({
    feeCharged: record.resultXdr.feeCharged,
    ext: xdr.TransactionResultExt.v0(),
    result: fault === "ordinary result" ? xdr.TransactionResultResult.txSuccess(inner.results) : wrapper,
  });
  return { ...record, resultXdr: xdr.TransactionResult.fromXdr(resultXdr.toXdr()) };
}

for (const fault of faults) {
  test(`T19 · fee-bumped x402 rejects ${fault} and waits for a verified result`, async () => {
    await scenario(
      async ({ fixture, service, purchase, operation, reclaim }) => {
        fixture.state.delay = true;
        await expect(purchase("x402")).rejects.toMatchObject({ code: "PENDING_CHAIN" });
        const [record] = fixture.confirmed.values();
        if (!record) throw new Error("No signed submission");
        fixture.state.missing = false;
        fixture.confirmed.set(record.txHash, conflict(record, fault));
        await expect(
          service.reconcileCharge({ caseId: operation.runId, hash: record.txHash }),
        ).rejects.toMatchObject({ code: "NOT_AUTHORIZED" });
        const effects = await reclaim();
        await expect(purchase("mpp", effects)).rejects.toMatchObject({ code: "PENDING_CHAIN" });
        expect((await effects.progress!())[0]?.phase).toBe("broadcast");
        fixture.confirmed.set(record.txHash, record);
        expect(await purchase("mpp", effects)).toMatchObject({
          status: "confirmed",
          rail: "x402",
          hash: record.txHash,
        });
        expect(fixture.state.broadcasts).toBe(1);
        expect(fixture.state.settles).toBe(1);
      },
      { feeBump: true },
    );
  });
}

test("T20 · trusted reconciliation recovers a lost facilitator reply without resubmission", async () => {
  await scenario(
    async ({ fixture, store, purchase, operation, reclaim }) => {
      fixture.state.lostSettlement = true;
      await expect(purchase("x402")).rejects.toMatchObject({ code: "PENDING_CHAIN" });
      const [record] = fixture.confirmed.values();
      if (!record?.feeBump) throw new Error("Missing signed fee bump");
      const fresh = createPaidService({ ...fixture.config, store });
      const effects = await reclaim();
      await expect(purchase("mpp", effects)).rejects.toMatchObject({ code: "PENDING_CHAIN" });
      const receipt = await fresh.reconcileCharge({ caseId: operation.runId, hash: record.txHash });
      expect(await purchase("mpp", effects)).toEqual(receipt);
      expect(receipt).toMatchObject({ rail: "x402", hash: record.txHash });
      expect(fixture.state.settles).toBe(1);
      expect(fixture.state.broadcasts).toBe(1);
    },
    { feeBump: true },
  );
});

for (const rail of ["x402", "mpp"] as const) {
  test(`T20 · restore ${rail} from the sealed credential after a crash before seller delivery`, async () => {
    await scenario(
      async ({ fixture, purchase, service, job, store, operation, reclaim }) => {
        const original = job.context.effects;
        const interrupted: EffectJournal = {
          ...original,
          async beginBroadcast(effect) {
            expect(await original.beginBroadcast(effect)).toBe(true);
            throw new ServiceError("PENDING_CHAIN");
          },
        };
        await expect(purchase(rail, interrupted)).rejects.toMatchObject({ code: "PENDING_CHAIN" });
        const hash = "0".repeat(64);
        const caseId = operation.runId;
        await expect(service.reconcileCharge({ caseId, hash })).rejects.toMatchObject({
          code: "NOT_FOUND",
        });
        const effects = await reclaim();
        const resumed = createPaidService({ ...fixture.config, store, mppFeePayer: undefined });
        const input = { caseId, rail, confirmed: [0, 1, 2], effects };
        const forged: EffectJournal = {
          ...effects,
          async reserve(effect) {
            const state = await effects.reserve(effect);
            if (!state.attempt) throw Error("Missing signed attempt");
            const value = JSON.parse(state.attempt.material);
            return {
              ...state,
              attempt: {
                ...state.attempt,
                reference: `report:${hash}`,
                material: JSON.stringify({ ...value, authHash: hash }),
              },
            };
          },
        };
        await expect(resumed.buy({ ...input, effects: forged })).rejects.toMatchObject({
          code: "PENDING_CHAIN",
        });
        await expect(resumed.reconcileCharge({ caseId, hash })).rejects.toMatchObject({
          code: "NOT_FOUND",
        });
        try {
          // Recovery may inspect expired material, but must never transmit that credential.
          const nonce = fixture.state.nonce;
          fixture.state.ledger += 500;
          setSystemTime(new Date(Date.now() + 180000));
          await expect(resumed.buy(input)).rejects.toMatchObject({ code: "PENDING_CHAIN" });
          await expect(resumed.reconcileCharge({ caseId, hash })).rejects.toMatchObject({
            code: "PENDING_CHAIN",
          });
          await expect(
            resumed.reconcileCharge({ caseId: "unrelated-case", hash }),
          ).rejects.toMatchObject({ code: "NOT_FOUND" });
          expect(fixture.state.nonce).toBe(nonce);
          expect(fixture.state.settles).toBe(0);
          expect(fixture.state.broadcasts).toBe(0);
        } finally {
          setSystemTime();
        }
      },
      { feeBump: true },
    );
  });

  test(`T20 · reconcile ${rail} when a separate seller has already submitted the original authorization`, async () => {
    await scenario(
      async ({ fixture, store, operation, job, reclaim, service }) => {
        const remote = await openStore({
          sqlitePath: ":memory:",
          epoch: store.epoch,
          network: "testnet",
          encryptionKey: crypto.getRandomValues(new Uint8Array(32)),
        });
        try {
          const merchant = createPaidService({ ...fixture.config, store: remote });
          const http = new Hono().route("/api/v1/paid", merchant.router);
          const client = createPaidService({
            ...fixture.config,
            store,
            async transport(request) {
              const response = await http.request(request);
              if (response.ok) throw Error("Remote seller disconnected before returning its receipt");
              return response;
            },
          });
          const caseId = operation.runId;
          await expect(
            client.buy({ caseId, rail, confirmed: [0, 1, 2], effects: job.context.effects }),
          ).rejects.toMatchObject({ code: "PENDING_CHAIN" });
          const [record] = fixture.confirmed.values();
          if (!record) throw Error("Missing accepted payment");
          const effects = await reclaim();
          const receipt = await service.reconcileCharge({ caseId, hash: record.txHash });
          expect(await merchant.reconcileCharge({ caseId, hash: record.txHash })).toEqual(receipt);
          expect(await service.buy({ caseId, rail, confirmed: [0, 1, 2], effects })).toEqual(receipt);
          expect(receipt).toMatchObject({ rail, status: "confirmed", hash: record.txHash });
          expect(fixture.state.broadcasts).toBe(1);
        } finally {
          await remote.close();
        }
      },
      { feeBump: true },
    );
  });
}

test("T20 · an inner-hash hint can be corrected once, and a verified outer hash stays immutable", async () => {
  await scenario(
    async ({ fixture, purchase, service, operation, reclaim }) => {
      fixture.state.reportInnerHash = true;
      await expect(purchase("x402")).rejects.toMatchObject({ code: "PENDING_CHAIN" });
      const [record] = fixture.confirmed.values();
      const result = record?.resultXdr.result;
      if (!record || result?.type !== "txFeeBumpInnerSuccess") throw Error("Missing wrapper");
      const caseId = operation.runId;
      const innerHash = result.innerResultPair.transactionHash.toXdr("hex");
      const effects = await reclaim();
      await expect(purchase("mpp", effects)).rejects.toMatchObject({ code: "PENDING_CHAIN" });
      fixture.state.wrongEvent = true;
      await expect(service.reconcileCharge({ caseId, hash: record.txHash })).rejects.toMatchObject({
        code: "NOT_AUTHORIZED",
      });
      fixture.state.wrongEvent = false;
      const recovered = await service.reconcileCharge({ caseId, hash: record.txHash });
      expect(recovered).toMatchObject({ rail: "x402", hash: record.txHash, status: "confirmed" });
      await expect(service.reconcileCharge({ caseId, hash: innerHash })).rejects.toMatchObject({
        code: "NOT_AUTHORIZED",
      });
      expect(await purchase("mpp", effects)).toEqual(recovered);
      expect(fixture.state.broadcasts).toBe(1);
      expect(fixture.state.settles).toBe(1);
    },
    { feeBump: true },
  );
});

function authorization(tx: Transaction) {
  const op = tx.operations[0];
  if (op?.type !== "invokeHostFunction" || !op.auth?.[0])
    throw new Error("Missing transfer authorization");
  const entry = op.auth[0];
  const credentials = entry.credentials;
  if (
    credentials.type !== "sorobanCredentialsAddressV2" &&
    credentials.type !== "sorobanCredentialsAddress"
  )
    throw new Error("Expected a signed account transfer");
  return {
    authHash: digest(entry.toXdr("base64")),
    expires: credentials.value.signatureExpirationLedger,
    signature: scValToNative(credentials.value.signature)[0].signature as Uint8Array,
  };
}

// A corrupted signature must fail even if a caller recomputes its untrusted digest and reference.
function damagedCredential(saved: Attempt): Attempt {
  const charge = JSON.parse(saved.material);
  const signed = decodePaymentSignatureHeader(charge.credential);
  const encoded = signed.payload.transaction;
  if (typeof encoded !== "string") throw new Error("Missing signed transaction");
  const auth = authorization(new Transaction(encoded, Networks.TESTNET));
  const bytes = Buffer.from(encoded, "base64");
  const offset = bytes.indexOf(auth.signature);
  if (offset < 0) throw new Error("Missing signature");
  bytes[offset] = bytes[offset]! ^ 1;
  const transaction = bytes.toString("base64");
  const altered = authorization(new Transaction(transaction, Networks.TESTNET));
  charge.credential = encodePaymentSignatureHeader({
    ...signed,
    payload: { ...signed.payload, transaction },
  });
  charge.authHash = altered.authHash;
  return { ...saved, reference: `report:${altered.authHash}`, material: JSON.stringify(charge) };
}

for (const rail of ["x402", "mpp"] as const) {
  test(`T20 · ${rail} expiry reads the signed ledger limit independently of the wall deadline`, async () => {
    await scenario(
      async ({ fixture, controls, operation, job, purchase, service, store }) => {
        controls.drop = true;
        const states: EffectState[] = [];
        const original = job.context.effects;
        const interrupted: EffectJournal = {
          ...original,
          async beginBroadcast(effect) {
            const won = await original.beginBroadcast(effect);
            states.push(await original.reserve(effect));
            return won;
          },
        };
        await expect(purchase(rail, interrupted)).rejects.toMatchObject({ code: "PENDING_CHAIN" });
        const [state] = states;
        const [tx] = fixture.confirmed.values();
        if (!state?.attempt || !tx) throw Error("Missing fee authorization");
        const envelope = TransactionBuilder.fromXdr(tx.envelopeXdr, Networks.TESTNET);
        const auth = authorization(
          envelope instanceof FeeBumpTransaction ? envelope.innerTransaction : envelope,
        );
        const caseId = operation.runId;
        const effects = { reserve: original.reserve };
        const input = { caseId, rail, effects };
        const progress = await original.progress!();
        const before = await service.reportExpiry(input);
        expect(before).toEqual({
          reference: `report:${auth.authHash}`,
          validUntil: state.attempt.validUntil,
          signatureExpirationLedger: auth.expires,
          observedLedger: fixture.state.ledger,
          observedAt: Number(fixture.state.closeTime),
        });
        expect(before.signatureExpirationLedger).toBeGreaterThan(before.observedLedger);
        fixture.state.ledger = auth.expires + 1;
        fixture.state.closeTime = String(before.validUntil + 1);
        const readonlyWorker = createPaidService({ ...fixture.config, store, mppFeePayer: undefined });
        const expired = await readonlyWorker.reportExpiry(input);
        expect(expired).toEqual({
          ...before,
          observedLedger: auth.expires + 1,
          observedAt: before.validUntil + 1,
        });
        expect(await original.progress!()).toEqual(progress);
        expect(fixture.state.broadcasts).toBe(1);
        expect(controls.statuses).toEqual([402, 200]);
        await expect(
          service.reportExpiry({ ...input, rail: rail === "mpp" ? "x402" : "mpp" }),
        ).rejects.toMatchObject({ code: "NOT_AUTHORIZED" });
        const withState = (item: EffectState) => ({ ...input, effects: { reserve: async () => item } });
        await expect(
          service.reportExpiry({ ...withState(state), caseId: "another-case" }),
        ).rejects.toMatchObject({ code: "NOT_AUTHORIZED" });
        await expect(
          service.reportExpiry(withState({ ...state, phase: "prepared" })),
        ).rejects.toMatchObject({ code: "NOT_AUTHORIZED" });
        if (rail === "x402") {
          await expect(
            service.reportExpiry(withState({ ...state, attempt: damagedCredential(state.attempt) })),
          ).rejects.toMatchObject({ code: "NOT_AUTHORIZED" });
        }
        fixture.state.closeTime = "not-a-timestamp";
        await expect(service.reportExpiry(input)).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
        fixture.state.network = "wrong network";
        await expect(service.reportExpiry(input)).rejects.toMatchObject({ code: "WRONG_NETWORK" });
        expect(await original.progress!()).toEqual(progress);
        expect(fixture.state.broadcasts).toBe(1);
      },
      { feeBump: true },
    );
  });
}
