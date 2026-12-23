import { expect, test } from "bun:test";
import { createServiceClient } from "@steed/api/client";
import { openStore } from "@steed/db";
import { releaseDir } from "@steed/engine";
import type { DeskState, NetworkStatus, Rail } from "@steed/engine/desk";
import { createPaidService } from "@steed/paid-service";
import { prove } from "@steed/prover/engine";
import { proofBundle } from "@steed/schema";
import { fixtureLedger } from "../../../packages/paid-service/test/ledger";
import { scenario } from "../../../packages/testnet/test/fixture";
import { assemble, localPayments } from "../src/index";
import { guardedServer } from "../src/live";
import { privateReports, reportTransport } from "../src/reports";

test(
  "T16 / T18 / T20 / T32 · private report binding recovers MPP and fee-bumped x402 on new instances",
  () =>
    scenario(async (f) => {
      const store = await openStore({
        sqlitePath: ":memory:",
        network: "testnet",
        epoch: f.options.deployment.epoch,
        clock: f.options.clock,
        encryptionKey: crypto.getRandomValues(new Uint8Array(32)),
      });
      const machine = fixtureLedger({ feeBump: true });
      const { origin } = machine.config;
      const dropped = new Set(["mpp", "x402"]);
      const exchanges: string[] = [];
      let verified = 0;
      let cookie = "";
      function mount(mpp: boolean) {
        const app = guardedServer({ role: "api", writing: true }, async () => {}, false);
        const config = {
          ...machine.config,
          store,
          mppFeePayer: mpp ? machine.config.mppFeePayer : undefined,
        };
        const seller = createPaidService({
          ...config,
          beforeReport: async () => {
            verified++;
          },
        });
        const merchant = guardedServer({ role: "paid", writing: true }, async () => {}, true).route(
          "/",
          privateReports(origin, seller.router),
        );
        const binding = new URL("http://paid.internal:8080/service/reports/");
        const paid = createPaidService({
          ...config,
          transport: reportTransport(origin, binding, async (request) => {
            expect(request.url.startsWith(binding.href)).toBe(true);
            expect(request.redirect).toBe("error");
            expect(request.headers.has("cookie")).toBe(false);
            const path = "/" + request.url.slice(binding.href.length);
            expect(path).toMatch(/^\/api\/v1\/paid\/v1\/reports\/[a-f0-9]{64}$/);
            const headers = new Headers(request.headers);
            headers.set("x-forwarded-host", "incorrect.invalid");
            headers.set("x-forwarded-proto", "http");
            const response = await merchant.request("http://container.internal" + path, { headers });
            const [rail, count] = request.headers.get("x-steed-case")!.split(".");
            const credential = request.headers.has(
              rail === "mpp" ? "authorization" : "payment-signature",
            );
            const challenge = response.headers.has(
              rail === "mpp" ? "www-authenticate" : "payment-required",
            );
            const kind = challenge ? "challenge" : credential ? "charge" : "read";
            exchanges.push(`${rail}/${count}/${response.status}/${kind}`);
            if (response.ok && dropped.delete(rail!))
              throw Error("Interrupted after provider settlement");
            return response;
          }),
        });
        const api = assemble({
          store,
          ledger: f.ledger,
          origins: [origin],
          payments: {
            ...localPayments(),
            rails: mpp ? ["x402", "mpp"] : ["x402"],
            buy: paid.buy,
            reportExpiry: paid.reportExpiry,
          },
        });
        app.route("/", api.app);
        return createServiceClient<DeskState>({
          fetch: async (path, init) => {
            const headers = new Headers(init?.headers);
            headers.set("origin", origin);
            if (cookie) headers.set("cookie", cookie);
            const response = await app.request(origin + path, { ...init, headers });
            cookie = response.headers.get("set-cookie")?.split(";")[0] ?? cookie;
            return response;
          },
        });
      }

      async function interrupt(rail: Rail) {
        const api = mount(rail === "mpp");
        if (!cookie) await api.guest();
        const { runId } = await api.start({ kind: "payments", rail });
        const signatures = f.signed.length;
        const charges = machine.state.broadcasts;
        await api.command(runId, "check-scope");
        expect((await api.run(runId)).state?.payment?.denied).toContain("Denied");
        expect(f.signed).toHaveLength(signatures);
        expect(machine.state.broadcasts).toBe(charges);
        const key = crypto.randomUUID();
        const pending = await api.command(runId, "finish", key);
        expect(pending).toMatchObject({ status: "pending", error: { code: "PENDING_CHAIN" } });
        expect(machine.state.broadcasts).toBe(charges + 1);
        expect(f.signed).toHaveLength(signatures + 3);

        // New service instances share only durable state. Neither can issue an MPP challenge now.
        f.controls.now += 2;
        const fresh = mount(false);
        expect((await fresh.network<NetworkStatus>()).rails).toEqual(["x402"]);
        const { operation } = await fresh.resume(runId);
        if (!operation) throw Error("Expected a pending report to reconcile");
        expect(operation).toMatchObject({ operationId: pending.operationId, status: "succeeded" });
        expect(await fresh.command(runId, "finish", key)).toEqual(operation);
        expect(f.signed).toHaveLength(signatures + 3);
        expect(machine.state.broadcasts).toBe(charges + 1);
        const state = (await fresh.run(runId)).state!;
        expect(state.stage).toBe("provable");
        expect(state.fees.paid).toBe("0");
        const report = state.payment!.report!;
        expect(report).toMatchObject({
          rail,
          status: "confirmed",
          asset: "XLM",
          chargedStroops: "100000",
        });
        expect(machine.confirmed.get(report.hash!)?.feeBump).toBe(rail === "x402");
        return { fresh, state, runId };
      }
      try {
        const { fresh, state, runId } = await interrupt("mpp");
        const proof = proofBundle.parse(
          await prove(state.request!, {
            vk: f.ledger.keys.payments,
            wasm: await Bun.file(`${releaseDir}/payments.wasm`).bytes(),
            zkey: await Bun.file(`${releaseDir}/payments.zkey`).bytes(),
          }),
        );
        const claimed = await fresh.claim(runId, {
          revision: state.revision,
          proof: proof.proof,
          publicSignals: proof.publicSignals,
        });
        expect(claimed.status).toBe("succeeded");
        expect((await fresh.command(runId, "repair")).status).toBe("succeeded");
        const repaired = (await fresh.run(runId)).state!;
        expect(repaired.payment?.transfers).toHaveLength(4);
        expect(repaired.fees.paid).toBe("30000000");
        expect(repaired.payment?.report).toEqual(state.payment?.report);
        expect(machine.state.broadcasts).toBe(1);
        const signatures = f.signed.length;
        expect(await fresh.start({ kind: "payments", rail: "mpp" })).toMatchObject({
          status: "pending",
          error: { code: "SERVICE_UNAVAILABLE" },
        });
        expect(f.signed).toHaveLength(signatures);
        await interrupt("x402");
        expect(machine.state).toMatchObject({ broadcasts: 2, verifies: 1, settles: 1 });
        expect(verified).toBe(exchanges.length);
        expect(exchanges).toEqual([
          "mpp/3/402/challenge",
          "mpp/3/200/charge",
          "mpp/3/200/read",
          "mpp/4/200/read",
          "x402/3/402/challenge",
          "x402/3/200/charge",
          "x402/3/200/read",
        ]);
      } finally {
        machine.close();
        await store.close();
      }
    }),
  15_000,
);
