// Forgetting the companies of a browser signs each of them out on the server before their keys go.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { createApi } from "@steed/api";
import { SQL } from "bun";
import { createElement } from "react";
import { renderToStaticMarkup as render } from "react-dom/server";
import { createAuthRouter } from "../../../../packages/auth-service/src/index";
import { openStore } from "../../../../packages/db/src/index";
import { shipClient } from "../../lib/ship/client";
import { fakeSeats } from "../../lib/ship/fake";
import { stored } from "../../lib/ship/store";
import { type Seat, STORE_KEY } from "../../lib/ship/types";
import { ForgetView, leave } from "./company";

const kept = new Map<string, string>();
const before = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
beforeEach(() => {
  kept.clear();
  kept.set(STORE_KEY, JSON.stringify({ companies: [{ seat: 1, secret: "01".repeat(32) }] }));
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => kept.get(key) ?? null,
      setItem: (key: string, value: string) => void kept.set(key, value),
      removeItem: (key: string) => void kept.delete(key),
    },
  });
});
afterEach(() => {
  if (before) Object.defineProperty(globalThis, "localStorage", before);
  else Reflect.deleteProperty(globalThis, "localStorage");
});

const seats = fakeSeats();
const all = [1, 2, 3, 4, 5, 6, 7, 8, 9];

test("all nine companies are signed out, and then the keys go", async () => {
  const out: number[] = [];
  const signOut = async (n: Seat["n"]) => {
    expect(stored().companies).toHaveLength(1);
    out.push(n);
  };
  expect(await leave({ seats, signOut })).toEqual([]);
  expect(out.sort()).toEqual(all);
  expect(kept.has(STORE_KEY)).toBe(false);
});

test("seat 9 is signed out even when the page does not know who holds it", async () => {
  const out: number[] = [];
  const signOut = async (n: Seat["n"]) => {
    out.push(n);
    if (n === 9) throw Error("down");
  };
  expect(await leave({ seats: seats.slice(0, 2), signOut })).toEqual(["a connected wallet"]);
  expect(out.sort()).toEqual([1, 2, 9]);
});

test("one sign-out that fails keeps the keys and names its company, and trying again finishes", async () => {
  let down = true;
  const signOut = async (n: Seat["n"]) => {
    if (n === 4 && down) throw Error("down");
  };
  const name = seats[3]!.name;
  expect(await leave({ seats, signOut })).toEqual([name]);
  expect(stored().companies).toHaveLength(1);
  const html = render(
    createElement(ForgetView, { left: [name], onRetry() {}, onDelete() {}, onKeep() {} }),
  );
  for (const words of [name, "Nothing was deleted.", "Try again", "Delete the keys anyway", "Keep them"])
    expect(html).toContain(words);
  down = false;
  expect(await leave({ seats, signOut })).toEqual([]);
  expect(kept.has(STORE_KEY)).toBe(false);
});

test("the real server refuses the old cookies of nine companies afterwards", async () => {
  const origin = "http://localhost:4310";
  const now = () => 1_800_000_000;
  const epoch = `forget-${crypto.randomUUID()}`;
  const store = await openStore({
    sqlitePath: ":memory:",
    encryptionKey: new Uint8Array(32).fill(7),
    epoch,
    network: "testnet",
    clock: now,
    limits: { sessionsPerMinute: 120 },
  });
  const db = new SQL("sqlite://:memory:", { max: 1 });
  try {
    const app = createApi({
      store,
      origins: [origin],
      auth: createAuthRouter({ origin, db, epoch, now }),
    });
    const jar = new Map<string, string>();
    const cookies = () => [...jar].map(([name, value]) => `${name}=${value}`).join("; ");
    const client = shipClient({
      async fetch(url, init) {
        const headers = new Headers(init.headers);
        headers.set("origin", origin);
        headers.set("cookie", cookies());
        const response = await app.request(url, { ...init, headers });
        for (const line of response.headers.getSetCookie()) {
          const [name = "", value = ""] = (line.split(";")[0] ?? "").split("=");
          if (value) jar.set(name, value);
          else jar.delete(name);
        }
        return response;
      },
      origin: () => origin,
      wait: async () => {},
      own: () => true,
    });
    for (const seat of seats) await client.signIn(seat);
    const old = cookies();
    const status = async (n: number) => {
      const headers = { origin, cookie: old, "steed-seat": String(n) };
      return (await app.request(`${origin}/api/v1/guest-sessions`, { headers })).status;
    };
    expect(await Promise.all(all.map(status))).toEqual(all.map(() => 200));
    expect(await leave({ seats, signOut: client.signOut })).toEqual([]);
    expect(await Promise.all(all.map(status))).toEqual(all.map(() => 401));
    expect(kept.has(STORE_KEY)).toBe(false);
  } finally {
    await db.close();
    await store.close();
  }
});
