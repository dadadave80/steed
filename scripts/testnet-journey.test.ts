import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClientError } from "@steed/api/client";
import { openStore } from "@steed/db";
import { createPaidService } from "@steed/paid-service";
import { deploymentPin } from "@steed/provision";
import { assemble, localPayments } from "@steed/runtime";
import type { Receipt } from "@steed/schema";
import { fixtureLedger } from "../packages/paid-service/test/ledger";
import { writePrivateFile } from "../packages/provision/src/files";
import { type Fixture, scenario } from "../packages/testnet/test/fixture";
import { testnetJourney } from "./testnet-journey";

async function harness(f: Fixture) {
  const pin = f.options.deployment;
  const store = await openStore({
    sqlitePath: ":memory:",
    network: "testnet",
    epoch: pin.epoch,
    clock: f.options.clock,
    encryptionKey: crypto.getRandomValues(new Uint8Array(32)),
  });
  const dir = mkdtempSync(join(tmpdir(), "steed-recovery-"));
  writePrivateFile(dir, "deployment.json", JSON.stringify(pin));
  writePrivateFile(dir, "deployment.sha256", deploymentPin(pin));
  const machine = fixtureLedger({ feeBump: true });
  const paid = createPaidService({ ...machine.config, store });
  const calls: string[] = [];
  const logs: string[] = [];
  const control = { drop: "", pause: false, pauseAfter: "", inactive: false, tick: 2 };
  let deliver = false;
  const { app, worker } = assemble({
    store,
    ledger: f.ledger,
    origins: ["http://localhost:4320"],
    paid: paid.router,
    payments: { ...localPayments(), buy: paid.buy, reportExpiry: paid.reportExpiry },
    // No polling. Simulate a suspended worker until the authenticated case is resumed.
    queue: async (id) => {
      if (deliver) await worker.runOnce(id);
    },
  });
  const run = (name: string, ...flags: string[]) =>
    testnetJourney(
      [name, "stable", "--confirm-testnet-writes", ...flags],
      { NODE_ENV: "test", STEED_TESTNET_DIR: dir },
      {
        reader: f.options.server,
        log: (...values) => logs.push(values.join(" ")),
        tick: async () => {
          f.controls.now += control.tick;
        },
        send: async (url, init) => {
          const { origin, pathname } = new URL(url);
          expect(origin).toBe("http://127.0.0.1:4321");
          const key = pathname.split("/").at(-1)!;
          const headers = new Headers(init.headers);
          if (pathname.includes("/public/")) expect(headers.has("cookie")).toBeFalse();
          if (key === "resume") {
            expect(headers.has("cookie")).toBeTrue();
            expect(headers.has("x-csrf-token")).toBeTrue();
          }
          if (init.method === "POST") calls.push(key);
          deliver = key === "resume" && !control.inactive;
          const response = await app.request(url, init);
          // The scheduler can have moved on by the time the wake response arrives.
          if (control.inactive && key === "resume") {
            const { operation } = await response.json();
            return Response.json({
              operation: { ...operation, operationId: "later-operation", status: "succeeded" },
            });
          }
          if (key === control.pauseAfter) control.pause = true;
          if (key === "network" && control.pause)
            return Response.json({
              ...(await response.json()),
              paused: true,
              admissionPausedOnly: undefined,
            });
          if (control.drop === key && response.ok) {
            control.drop = "";
            throw new Error("Reply lost");
          }
          return response;
        },
      },
    );
  return {
    run,
    calls,
    logs,
    control,
    store,
    machine,
    archives: async (): Promise<Receipt[]> =>
      Promise.all(
        readdirSync(dir)
          .filter((file) => file.startsWith("receipt-"))
          .map(async (name) => (await Bun.file(join(dir, name)).json()).receipt),
      ),
    close: async () => {
      machine.close();
      await store.close();
      rmSync(dir, { recursive: true });
    },
  };
}

function exercise(task: (f: Fixture, h: Awaited<ReturnType<typeof harness>>) => Promise<void>) {
  return scenario(async (f) => {
    const h = await harness(f);
    try {
      await task(f, h);
      for (const kind of ["runs", "guest-sessions"])
        expect(h.calls.filter((k) => k === kind)).toHaveLength(1);
      for (const kind of ["close", "finish"]) expect(h.calls).not.toContain(kind);
    } finally {
      await h.close();
    }
  });
}

test(
  "T20 · a sleeping worker resumes an accepted start, handoff, pending claim and due off-route refund",
  () =>
    exercise(async (f, h) => {
      h.control.drop = "runs";
      await expect(h.run("offroute")).rejects.toBeInstanceOf(ClientError);
      await h.store.setPaused(true);
      h.control.drop = "claims";
      await expect(h.run("offroute")).rejects.toBeInstanceOf(ClientError);
      expect(f.signed).toHaveLength(2);
      await h.run("offroute");
      expect(f.signed).toHaveLength(3);
      const claim = (await h.archives())[0]!;
      expect(claim.fees.held).toBe("250000000");
      f.controls.now = claim.agreement.claimEnd;
      h.control.pause = true;
      const before = h.calls.length;
      await expect(h.run("offroute")).rejects.toThrow("paused");
      expect(h.calls.length).toBe(before);
      h.control.pause = false;
      await h.run("offroute");
      await h.run("offroute");
      expect(h.calls.filter((k) => k === "claims")).toHaveLength(1);
      expect(f.signed).toHaveLength(4);
      const refund = (await h.archives()).find((r) => r.action === "close");
      expect(refund?.fees.refunded).toBe("250000000");
    }),
  15_000,
);

test(
  "T20 · a paused correction is never sent after work expires and a verified refund is not a completed correction",
  () =>
    exercise(async (f, h) => {
      await h.run("x402", "--pause-after-claim");
      const claim = (await h.archives())[0]!;
      expect(claim.fees.paid).toBe("30000000");
      await h.run("x402", "--pause-after-claim");
      f.controls.now = claim.agreement.workEnd;
      await expect(h.run("x402")).rejects.toThrow("Correction window expired");
      expect(f.signed).toHaveLength(5);
      f.controls.now = claim.agreement.claimEnd;
      await expect(h.run("x402", "--pause-after-claim")).rejects.toThrow("Refund verified");
      expect(h.calls).not.toContain("repair");
      expect(h.machine.state.broadcasts).toBe(1);
      expect(f.signed).toHaveLength(6);
      const refund = (await h.archives()).find((r) => r.action === "close");
      expect(refund?.principal?.refunded).toBe("100000000");
      expect(refund?.fees.refunded).toBe("10000000");
    }),
  15_000,
);

test(
  "T20 · a pending MPP repair resumes exactly once and its proof can file after work ends",
  () =>
    exercise(async (f, h) => {
      h.control.drop = "repair";
      await expect(h.run("mpp")).rejects.toBeInstanceOf(ClientError);
      expect(f.signed).toHaveLength(5);
      h.control.drop = "resume";
      await expect(h.run("mpp")).rejects.toBeInstanceOf(ClientError);
      expect(f.signed).toHaveLength(6);
      f.controls.now = (await h.archives())[0]!.agreement.workEnd;
      await h.run("mpp");
      expect(h.machine.state.broadcasts).toBe(1);
      expect(f.signed).toHaveLength(7);
      expect(h.calls.filter((k) => k === "repair")).toHaveLength(1);
      expect(h.calls.filter((k) => k === "claims")).toHaveLength(2);
    }),
  15_000,
);

test("T20 · a different successful operation cannot satisfy the original wait, even with a frozen clock", () =>
  exercise(async (f, h) => {
    h.control.tick = 0;
    h.control.inactive = true;
    await expect(h.run("clean")).rejects.toThrow("Operation in progress");
    expect(f.signed).toHaveLength(0);
    expect(h.calls.filter((k) => k === "resume")).toHaveLength(1);
  }));

test("T20 · recheck a full service pause before waking the original queued operation", () =>
  exercise(async (f, h) => {
    h.control.pauseAfter = "runs";
    await expect(h.run("clean")).rejects.toThrow("paused");
    expect(h.calls).toEqual(["guest-sessions", "runs"]);
    expect(f.signed).toHaveLength(0);
  }));

for (const [name, refund] of [
  ["clean", 100],
  ["x402", 44],
] as const)
  test(`T20 · ${name} eligibility alone never confirms a refund on a case with no filed claim`, () =>
    exercise(async (f, h) => {
      h.control.drop = "resume";
      await expect(h.run(name)).rejects.toBeInstanceOf(ClientError);
      expect(f.signed).toHaveLength(1);
      const job = [...f.jobs.values()][0]!;
      if (name === "x402") {
        f.controls.now = Number(job.work_end);
        await expect(h.run(name)).rejects.toThrow("Payment work expired");
        expect(h.machine.state.broadcasts).toBe(0);
      }
      f.controls.now = Number(job.claim_end);
      h.control.drop = "resume";
      await expect(h.run(name)).rejects.toBeInstanceOf(ClientError);
      expect(h.logs.some((line) => line.includes("refund eligibility"))).toBeTrue();
      expect(h.logs.some((line) => line.startsWith("Refund confirmed"))).toBeFalse();
      expect(await h.archives()).toHaveLength(0);
      await expect(h.run(name)).rejects.toThrow("Refund verified");
      expect(h.logs.some((line) => line.startsWith(`Refund confirmed ${refund} `))).toBeTrue();
      expect(f.signed).toHaveLength(2);
      expect(h.calls).not.toContain("claims");
      expect((await h.archives())[0]).toMatchObject({ action: "close", revision: 1, proof: null });
    }));
