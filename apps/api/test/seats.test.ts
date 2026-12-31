import { expect, test } from "bun:test";
import { createAuthRouter } from "@steed/auth-service";
import { openStore, type Store } from "@steed/db";
import { Keypair } from "@stellar/stellar-sdk";
import { SQL } from "bun";
import { Hono } from "hono";
import { testDatabase } from "../../../packages/db/test/database.ts";
import { type ApiOptions, createApi } from "../src/index.ts";
import { browser, origin } from "./browser.ts";

type Pass = Partial<Pick<ApiOptions, "shared" | "unfinishedAccounts">> & {
  sessionsPerMinute?: number;
  watch?: (store: Store) => Store;
};
async function world(pass: Pass = {}) {
  let time = 1_800_000_000;
  const now = () => time;
  const epoch = `seats-${crypto.randomUUID()}`;
  const place = testDatabase();
  const store = await openStore({
    ...place,
    encryptionKey: new Uint8Array(32).fill(7),
    epoch,
    network: "testnet",
    clock: now,
    limits: { sessionsPerMinute: pass.sessionsPerMinute ?? 120 },
  });
  const accounts = new SQL(place.postgresUrl ?? "sqlite://:memory:", { max: 1 });
  const app = createApi({
    store: pass.watch?.(store) ?? store,
    origins: [origin],
    auth: createAuthRouter({ origin, db: accounts, epoch, now }),
    shared: pass.shared,
    unfinishedAccounts: pass.unfinishedAccounts,
    mount: (router) => void router.get("/whoami", (c) => c.json({ me: c.get("actor").principalId })),
  });
  return {
    app,
    store,
    wait: (seconds: number) => {
      time += seconds;
    },
    async [Symbol.asyncDispose]() {
      await accounts.close();
      await store.close();
    },
  };
}
const mission = { kind: "mission" };

test("eight seats answer as eight companies at once, and v1's guest still starts a demo", async () => {
  await using w = await world();
  const b = browser(w.app);
  await b.guest();
  expect((await b.send("POST", "/runs", mission)).status).toBe(202);
  const companies = Array.from({ length: 8 }, () => Keypair.random());
  for (const [i, pair] of companies.entries()) {
    expect((await b.guest(i + 1)).status).toBe(200);
    expect((await b.signIn(pair, i + 1)).status).toBe(200);
  }
  const seen = await Promise.all(companies.map((_, i) => b.send("GET", "/whoami", undefined, i + 1)));
  expect(seen.map((r) => r.data.me)).toEqual(companies.map((pair) => pair.publicKey()));
  expect((await b.send("GET", "/whoami")).data.me).toBeNull();
  expect((await b.send("GET", "/runs")).data.runs).toHaveLength(1);
  expect((await b.send("POST", "/runs", mission)).status).toBe(202);
});

test("a seat gives nothing without its own cookie, and only 1 to 9 are seats", async () => {
  await using w = await world();
  const b = browser(w.app);
  await b.guest();
  expect((await b.send("GET", "/whoami", undefined, 3)).status).toBe(401);
  for (const seat of ["0", "10", "x", "", "1,2"])
    for (const [method, path] of [
      ["GET", "/whoami"],
      ["GET", "/session"],
      ["POST", "/guest-sessions"],
    ] as const) {
      const r = await b.send(method, path, {}, 0, { "steed-seat": seat });
      expect([seat, path, r.status, r.data.error?.code]).toEqual([seat, path, 400, "BAD_REQUEST"]);
      expect(r.cookies).toEqual([]);
    }
});

test("one seat's CSRF token fails for another seat, and signing out of one leaves the rest", async () => {
  await using w = await world();
  const b = browser(w.app);
  await b.guest();
  for (const seat of [1, 2]) await b.guest(seat);
  const [one = "", two = ""] = [b.tokens.get(1), b.tokens.get(2)];
  const leave = (seat: number, token: string) =>
    b.send("POST", "/guest-sessions/logout", {}, seat, { "x-csrf-token": token });
  expect((await leave(1, two)).status).toBe(403);
  expect((await b.send("GET", "/whoami", undefined, 1)).status).toBe(200);
  expect((await leave(1, one)).status).toBe(200);
  expect((await b.send("GET", "/whoami", undefined, 1)).status).toBe(401);
  expect((await b.send("GET", "/whoami", undefined, 2)).status).toBe(200);
  // The cookie it takes away is the seat's own, never v1's.
  expect((await leave(2, two)).cookies[0]).toMatch(/^steed_testnet-2=;/);
  expect([...b.jar.keys()]).toEqual(["steed_testnet"]);
  expect((await b.send("GET", "/runs")).status).toBe(200);
});

test("without the header the cookie has v1's name, and a seat's cookie has the same flags", async () => {
  await using w = await world();
  const b = browser(w.app);
  const plain = (await b.guest()).cookies[0] ?? "";
  const seat = (await b.guest(4)).cookies[0] ?? "";
  expect(plain).toMatch(
    /^steed_testnet=[A-Za-z0-9_-]{43}; Max-Age=3600; Path=\/; HttpOnly; SameSite=Strict$/,
  );
  const flags = (cookie: string) => cookie.slice(cookie.indexOf(";"));
  expect(seat).toMatch(/^steed_testnet-4=[A-Za-z0-9_-]{43};/);
  expect(flags(seat)).toBe(flags(plain));
  expect([...b.jar.keys()]).toEqual(["steed_testnet", "steed_testnet-4"]);

  const hosted = createApi({ store: w.store, origins: ["https://steed.example"] });
  const names = async (extra: Record<string, string>) =>
    (
      await hosted.request("/api/v1/guest-sessions", {
        method: "POST",
        headers: { origin: "https://steed.example", "content-type": "application/json", ...extra },
        body: "{}",
      })
    ).headers.get("set-cookie");
  expect(await names({})).toMatch(/^__Host-steed=.*; Path=\/; HttpOnly; Secure; SameSite=Strict$/);
  expect(await names({ "steed-seat": "3" })).toMatch(
    /^__Host-steed-3=.*; Path=\/; HttpOnly; Secure; SameSite=Strict$/,
  );
});

test("new accounts stop at the limit by guest session or by sign-in, and a known one still signs in", async () => {
  await using w = await world({ sessionsPerMinute: 4 });
  const b = browser(w.app);
  const known = Keypair.random();
  await b.guest();
  expect((await b.signIn(known)).status).toBe(200);
  for (let n = 0; n < 3; n++) expect((await b.signIn(Keypair.random())).status).toBe(200);
  // The sign-in routes answer an error they do not know with 503.
  expect((await b.signIn(Keypair.random())).status).toBe(503);
  const late = await browser(w.app).guest();
  expect([late.status, late.data.error.code]).toEqual([429, "LIMIT_EXCEEDED"]);
  expect((await b.signIn(known)).status).toBe(200);
  w.wait(61);
  expect((await b.signIn(Keypair.random())).status).toBe(200);
});

test("a link reader is served without a session and gets no cookie", async () => {
  const shared = new Hono().get("/:id", (c) => c.json({ id: c.req.param("id") }));
  await using w = await world({ shared });
  const r = await browser(w.app).send("GET", "/public/shipments/abc");
  expect([r.status, r.data.id, r.cookies]).toEqual([200, "abc", []]);
  expect((await browser(w.app).send("GET", "/whoami")).status).toBe(401);
});

test("the API cleans up after it makes an account, at most once a minute and without a worker", async () => {
  let cleaned = 0;
  let down = false;
  const seen: unknown[] = [];
  await using w = await world({
    unfinishedAccounts: async () => ["still-adding-a-passkey"],
    watch: (store) => ({
      ...store,
      purge: async (unfinished) => {
        cleaned++;
        seen.push(await unfinished?.());
        if (down) throw Error("The database is away");
        return store.purge(unfinished);
      },
    }),
  });
  const b = browser(w.app);
  await b.guest();
  await b.guest(1);
  await b.signIn(Keypair.random(), 1);
  await b.signIn(Keypair.random(), 1);
  expect(cleaned).toBe(1);
  expect(seen).toEqual([["still-adding-a-passkey"]]);
  w.wait(61);
  await b.signIn(Keypair.random(), 1);
  expect(cleaned).toBe(2);
  w.wait(61);
  down = true;
  expect((await browser(w.app).guest()).status).toBe(200);
  expect(cleaned).toBe(3);
  await b.send("GET", "/whoami", undefined, 1);
  expect(cleaned).toBe(3);
});
