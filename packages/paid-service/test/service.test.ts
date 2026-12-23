import { expect, test } from "bun:test";
import { type EffectJournal, openStore, ServiceError } from "@steed/db";
import { Hono } from "hono";
import { createPaidService, type Rail } from "../src/index.ts";
import { fixtureLedger } from "./ledger.ts";

async function scenario(task: (f: Awaited<ReturnType<typeof setup>>) => Promise<void>) {
  const context = await setup();
  try {
    await task(context);
  } finally {
    context.fixture.close();
    await context.store.close();
  }
}
async function setup() {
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
  const fixture = fixtureLedger();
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
  test(`T18 / T32 · ${rail} obtains a signed service report over Hono and refreshes it after repair`, async () => {
    await scenario(async ({ fixture, controls, api, store, operation, purchase, job, actor }) => {
      const denied = await api.request("https://case.invalid/api/v1/paid/v1/reports/" + "a".repeat(64));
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
