import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareAccountSchema } from "@steed/auth-service";
import { openStore } from "@steed/db";
import { RPC_URL } from "@steed/provision";
import { openShipments } from "@steed/shipments";
import { Keypair } from "@stellar/stellar-sdk";
import { SQL } from "bun";
import { DRAFT } from "../../../apps/web/lib/ship/sample.ts";
import { buildRelease, NETWORK_ID } from "../../../packages/provision/src/release";
import { browser } from "../../api/test/browser";
import * as guard from "../src/guard";
import { testnetRuntime } from "../src/live";

/** The hosted API role with shipments beside it. No RPC call and no delivery is made. */
async function hosted() {
  const hash = (n: string) => n.repeat(32);
  const release = buildRelease(
    {
      version: 1,
      networkId: NETWORK_ID,
      seed: hash("ab"),
      coreHash: hash("01"),
      verifierHash: hash("02"),
    },
    50,
  );
  const { epoch } = release.deployment;
  const databaseKey = crypto.getRandomValues(new Uint8Array(32));
  const folder = mkdtempSync(join(tmpdir(), "steed-runtime-"));
  const sqlitePath = join(folder, "steed.sqlite");
  let time = Math.floor(Date.now() / 1000);
  const clock = () => time;
  const place = { sqlitePath, encryptionKey: databaseKey, epoch, clock };
  const store = await openStore({ ...place, network: "testnet" });
  const ships = await openShipments({ ...place, rpc: RPC_URL });
  const accounts = new SQL("sqlite://:memory:");
  await prepareAccountSchema(accounts);
  const check = spyOn(guard, "healthGuard").mockReturnValue(async () => {});
  const queue = spyOn(guard, "sendDelivery").mockReturnValue(async () => {});
  const { app } = testnetRuntime(
    {
      role: "api",
      hosted: true,
      port: 8080,
      origin: "http://localhost:4310",
      writing: true,
      workerUrl: new URL("https://worker.example"),
      databaseKey,
      deliveryKey: crypto.getRandomValues(new Uint8Array(32)),
    },
    release,
    store,
    accounts,
    undefined,
    ships,
  );
  return {
    app,
    store,
    accounts,
    query(text: string) {
      using db = new Database(sqlitePath, { readonly: true });
      return db.query<{ id: string }, []>(text).all();
    },
    wait: (seconds: number) => {
      time += seconds;
    },
    async [Symbol.asyncDispose]() {
      check.mockRestore();
      queue.mockRestore();
      await accounts.close();
      await ships.close();
      await store.close();
      rmSync(folder, { recursive: true, force: true });
    },
  };
}

test("the runtime answers 404 for a shared link that opens nothing, without a cookie", async () => {
  await using w = await hosted();
  const zeros = "0".repeat(64);
  const r = await w.app.request(`/api/v1/public/shipments/${zeros}`, {
    headers: { "Steed-Read": zeros },
  });
  expect([r.status, r.headers.get("set-cookie")]).toEqual([404, null]);
  expect((await r.json()).error.code).toBe("NOT_FOUND");
  const other = await w.app.request(`/api/v1/public/shipments/invite`, {
    headers: { "Steed-Invite": zeros },
  });
  expect(other.status).toBe(404);
});

test("the runtime serves shipments to a company and v1's demos to its guest", async () => {
  await using w = await hosted();
  const b = browser(w.app);
  await b.guest();
  expect((await b.send("GET", "/shipments")).status).toBe(403);
  await b.guest(1);
  expect((await b.signIn(Keypair.random(), 1)).status).toBe(200);
  const made = await b.send("POST", "/shipments", DRAFT, 1);
  expect([made.status, made.data.number]).toEqual([201, "204"]);
  expect((await b.send("GET", "/shipments", undefined, 1)).data.shipments).toHaveLength(1);
  expect((await b.send("GET", "/runs")).status).toBe(200);
});

test("old empty accounts go, except one with an unfinished passkey action", async () => {
  await using w = await hosted();
  const waiting = await w.store.createSession();
  const empty = await w.store.createSession();
  const workspace = waiting.actor.workspaceId;
  await w.accounts`INSERT INTO steed_auth_actions(scope, id, workspace_id, address, state, action, created_at)
    VALUES ('any', 'one', ${workspace}, 'C', 'pending', '{}', 1)`;
  w.wait(2 * 86_400);
  await browser(w.app).guest();
  const rows = w.query("SELECT id FROM steed_workspace").map((r) => r.id);
  expect(rows).toContain(workspace);
  expect(rows).not.toContain(empty.actor.workspaceId);
});

test("both Testnet servers let 120 new guests in each minute", () => {
  for (const file of ["testnet.ts", "loopback.ts"])
    expect(readFileSync(join(import.meta.dir, "../src", file), "utf8")).toContain(
      "sessionsPerMinute: 120,",
    );
});
