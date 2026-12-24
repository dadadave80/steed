import { expect, spyOn, test } from "bun:test";
import { openStore } from "@steed/db";
import { SQL } from "bun";
import { buildRelease, NETWORK_ID } from "../../../packages/provision/src/release";
import * as guard from "../src/guard";
import { testnetRuntime } from "../src/live";

// Exercise the real API and session store, stopping at the worker handoff. No RPC or delivery.
for (const preview of [true, false, undefined]) {
  test(`Testnet preview=${preview} preserves sponsored guests and gates account access`, async () => {
    const release = buildRelease(
      {
        version: 1,
        networkId: NETWORK_ID,
        seed: "ab".repeat(32),
        coreHash: "01".repeat(32),
        verifierHash: "02".repeat(32),
      },
      50,
    );
    if (preview)
      Object.defineProperty(release.accounts, "passkeyPayer", {
        get() {
          throw Error("A protected preview must never initialize the passkey sponsor");
        },
      });
    const origin = "https://steed.example";
    const config = {
      role: "api" as const,
      hosted: true,
      port: 8080,
      origin,
      preview,
      writing: true,
      workerUrl: new URL("https://worker.example"),
      databaseKey: crypto.getRandomValues(new Uint8Array(32)),
      deliveryKey: crypto.getRandomValues(new Uint8Array(32)),
    };
    const store = await openStore({
      sqlitePath: ":memory:",
      network: "testnet",
      epoch: release.deployment.epoch,
      encryptionKey: config.databaseKey,
    });
    const accounts = new SQL("sqlite://:memory:");
    const healthy = async () => {};
    const queued: string[] = [];
    const check = spyOn(guard, "healthGuard").mockReturnValue(healthy);
    const queue = spyOn(guard, "sendDelivery").mockReturnValue(async (id) => {
      queued.push(id);
    });
    try {
      const { app, health } = testnetRuntime(config, release, store, accounts);
      expect(health).toBe(healthy);
      expect(queue).toHaveBeenCalledTimes(1);
      const base = `${origin}/api/v1`;
      const network = await app.request(`${base}/network`);
      expect(await network.json()).toMatchObject({
        network: "testnet",
        paused: false,
        passkeys: !preview,
        wallet: !preview,
      });
      const headers = { origin, "content-type": "application/json" };
      const guest = await app.request(`${base}/guest-sessions`, { method: "POST", headers, body: "{}" });
      expect(guest.status).toBe(200);
      const session = await guest.json();
      expect(session.principalId).toBeNull();
      const cookie = guest.headers.get("set-cookie")?.split(";")[0] ?? "";
      expect(cookie).toStartWith("__Host-steed=");
      const auth = await app.request(`${base}/auth/capabilities`, { headers: { cookie } });
      const post = (path: string, body: object) =>
        app.request(base + path, {
          method: "POST",
          headers: {
            ...headers,
            cookie,
            "x-csrf-token": session.csrfToken,
            "idempotency-key": crypto.randomUUID(),
          },
          body: JSON.stringify(body),
        });
      if (preview) {
        expect(auth.status).toBe(404);
        for (const action of ["challenges", "verify", "relay", "reconcile"]) {
          expect((await post(`/auth/${action}`, {})).status).toBe(404);
        }
      } else {
        expect(await auth.json()).toEqual({ origin, passkey: true, external: true, sponsorship: true });
      }
      for (const kind of ["mission", "payments"]) {
        const start = await post("/runs", { kind });
        expect(start.status).toBe(202);
        expect(await start.json()).toMatchObject({ status: "queued", operationId: queued.at(-1) });
      }
      expect(queued).toHaveLength(2);
      if (!preview) {
        await store.setPaused(true);
        const paused = await app.request(`${base}/auth/capabilities`, { headers: { cookie } });
        expect(await paused.json()).toEqual({
          origin,
          passkey: true,
          external: true,
          sponsorship: false,
        });
        const create = await post("/auth/challenges", { purpose: "create" });
        expect(create.status).toBe(503);
        expect(await create.json()).toEqual({ code: "DISABLED" });
        expect((await post("/auth/challenges", { purpose: "login" })).status).toBe(200);
      }
      expect((await post("/guest-sessions/logout", {})).status).toBe(200);
    } finally {
      queue.mockRestore();
      check.mockRestore();
      await accounts.close();
      await store.close();
    }
  });
}
