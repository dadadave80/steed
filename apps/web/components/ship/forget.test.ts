// Forgetting the companies of a browser signs each of them out on the server before their keys go.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { createApi } from "@steed/api";
import { SQL } from "bun";
import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup as render } from "react-dom/server";
import { createAuthRouter } from "../../../../packages/auth-service/src/index";
import { openStore } from "../../../../packages/db/src/index";
import { shipClient } from "../../lib/ship/client";
import { fakeSeats } from "../../lib/ship/fake";
import { invitation } from "../../lib/ship/invitation";
import { NOT_DELETED } from "../../lib/ship/private/words";
import { stored } from "../../lib/ship/store";
import { type Seat, STORE_KEY } from "../../lib/ship/types";
import { afresh, ForgetView, forgetWords, leave } from "./forget";
import { Outlived } from "./frame";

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

const close = () => {};

test("the client is closed, all nine companies are signed out, and then the keys go", async () => {
  const out: number[] = [];
  let closed = false;
  const signOut = async (n: Seat["n"]) => {
    expect(closed).toBe(true);
    expect(stored().companies).toHaveLength(1);
    out.push(n);
  };
  const shut = () => {
    closed = true;
  };
  expect(await leave({ seats, close: shut, signOut })).toEqual([]);
  expect(out.sort()).toEqual(all);
  expect(kept.has(STORE_KEY)).toBe(false);
});

test("every seat is signed out, also the ones that the page does not know", async () => {
  const out: number[] = [];
  const signOut = async (n: Seat["n"]) => {
    out.push(n);
    if (n === 9 || n === 2 || n === 3) throw Error("down");
  };
  expect(await leave({ seats: seats.slice(0, 2), close, signOut })).toEqual([
    seats[1]!.name,
    "any other company signed in here",
  ]);
  expect(out.sort()).toEqual(all);
});

test("one sign-out that fails keeps the keys and names its company, and trying again finishes", async () => {
  let down = true;
  const signOut = async (n: Seat["n"]) => {
    if (n === 4 && down) throw Error("down");
  };
  const name = seats[3]!.name;
  invitation.keep(`#${"ab".repeat(32)}`, null);
  expect(await leave({ seats, close, signOut })).toEqual([name]);
  expect(stored().companies).toHaveLength(1);
  expect(invitation.link()).not.toBeNull();
  const html = render(
    createElement(ForgetView, { left: [name], onRetry() {}, onDelete() {}, onKeep() {} }),
  );
  for (const words of [name, "Nothing was deleted.", "Try again", "Delete the keys anyway", "Keep them"])
    expect(html).toContain(words);
  down = false;
  expect(await leave({ seats, close, signOut })).toEqual([]);
  expect(kept.has(STORE_KEY)).toBe(false);
  expect(invitation.link()).toBeNull();
});

test("where the browser refuses a removal, the page says so and never that it deleted", async () => {
  const signOut = async () => {};
  expect(await leave({ seats, close, signOut }, () => false)).toBe("kept");
  const html = render(
    createElement(ForgetView, { left: "kept", onRetry() {}, onDelete() {}, onKeep() {} }),
  ).replaceAll("&#x27;", "'");
  for (const words of [...NOT_DELETED, "Try again"]) expect(html).toContain(words);
  expect(NOT_DELETED.join(" ")).toBe(
    "This browser did not delete everything. Try again, or clear this site's data in the browser's settings.",
  );
  // Nothing on the page may say that nothing is gone, or offer to keep what may be half gone.
  for (const words of ["Nothing was deleted", "Keep them", "Delete the keys anyway"])
    expect(html).not.toContain(words);
});

test("a page that another tab deleted the keys under says so, with the button that ends it", () => {
  const html = render(createElement(Outlived));
  expect(html).toContain('role="alert"');
  expect(html).toContain("The keys were deleted in this browser.");
  expect(html).toMatch(/<button[^>]*>Load the page again<\/button>/);
});

test("after a refused removal, trying again deletes again, and signs nobody out a second time", () => {
  type Any = ReactElement<{ children?: ReactNode; onClick?: () => void }>;
  const find = (node: ReactNode, out: Any[] = []): Any[] => {
    if (Array.isArray(node)) for (const n of node) find(n, out);
    else if (isValidElement(node)) {
      out.push(node as Any);
      find((node as Any).props.children, out);
    }
    return out;
  };
  const pressed: string[] = [];
  const tryAgain = (left: string[] | "kept") => {
    const view = ForgetView({
      left,
      onRetry: () => pressed.push("sign out"),
      onDelete: () => pressed.push("delete"),
      onKeep() {},
    });
    find(view).find((e) => e.props.children === "Try again")!.props.onClick!();
  };
  // With Steed down, a second sign-out would end in "Nothing was deleted", which is untrue after half a deletion.
  tryAgain("kept");
  tryAgain([seats[0]!.name]);
  expect(pressed).toEqual(["delete", "sign out"]);
});

test("the deletion says what goes, what stays, and never calls a passkey deleted", () => {
  const demo = [{ n: 1, name: seats[0]!.name }];
  const own = { n: 9, name: "Kestrel Freight" };
  const [played, alone, wallet, both, nobody] = [
    forgetWords(demo, null),
    forgetWords([own], { passkey: true }),
    forgetWords([own], { passkey: false }),
    forgetWords([...demo, own], { passkey: true }),
    forgetWords([], null),
  ];
  const text = "deletes the text of every order that this browser wrote or opened.";
  for (const one of [played, alone, wallet, both, nobody]) expect(one.words).toContain(text);
  expect(played).toMatchObject({ ask: "Forget these companies", press: "Forget them now" });
  expect(played.words).toStartWith("This deletes their keys. Money still locked can come back");
  for (const one of [alone, wallet, both, nobody])
    expect(one).toMatchObject({ ask: "Delete the orders kept here", press: "Delete them now" });
  expect(alone.words).toStartWith(
    "This signs your company out here. Your passkey stays on your device and opens the company again. This also",
  );
  expect(alone.words).not.toContain("keys");
  expect(wallet.words).toContain("Your wallet keeps its own key.");
  expect(both.words).toContain("This deletes the keys of the demo's companies.");
  expect(nobody.words).toStartWith("This deletes the text");
  // The key of a company that was made here is in this browser and nowhere else.
  expect(forgetWords([own], null)).toMatchObject({ ask: "Forget these companies" });
  expect(forgetWords([own], null).words).toStartWith("This deletes their keys.");
});

test("a link on the Forget page loads its page anew", () => {
  const link = { href: "https://steed.test/arrivals", target: "" };
  const target = { closest: (what: string) => (what === "a[href]" ? link : null) };
  const press = (over: object = {}) => {
    const went: string[] = [];
    let stopped = false;
    const click = {
      ...{ target, button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false },
      preventDefault: () => {
        stopped = true;
      },
      ...over,
    } as unknown as MouseEvent;
    afresh(click, (href) => went.push(href));
    return { went, stopped };
  };
  expect(press()).toEqual({ went: [link.href], stopped: true });
  // A new tab is a new page anyway, and a press beside a link goes nowhere.
  expect(press({ metaKey: true })).toEqual({ went: [], stopped: false });
  expect(press({ target: { closest: () => null } })).toEqual({ went: [], stopped: false });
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
    expect(
      await leave({ seats: seats.slice(0, 2), close: client.close, signOut: client.signOut }),
    ).toEqual([]);
    expect(await Promise.all(all.map(status))).toEqual(all.map(() => 401));
    expect(kept.has(STORE_KEY)).toBe(false);
  } finally {
    await db.close();
    await store.close();
  }
});
