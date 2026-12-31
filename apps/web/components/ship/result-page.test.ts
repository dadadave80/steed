// The page of a result link: what it takes from its address, what it asks for, and what it may say.
import { expect, test } from "bun:test";
import { linkPart, orderKey, pageKey, refOf, resultSecret, sealBox, tokenOf } from "@steed/sdk/private";
import type { Outcome } from "@steed/sdk/private-wire";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { shipClient } from "../../lib/ship/client";
import { openedIn } from "../../lib/ship/invitation";
import { resultPageOf } from "../../lib/ship/private/pages";
import { OPENING, RESULT } from "../../lib/ship/private/words";
import { ShipFault } from "../../lib/ship/types";
import { PRIVATE_TEXT } from "./private-samples";
import { ResultView, readResult, takeSecret } from "./result-page";

const root = "5b".repeat(32);
const secret = resultSecret(root);
const link = `#${linkPart("r1", secret)}`;
const written = resultPageOf({
  text: PRIVATE_TEXT,
  shipper: { address: "GSHIPPER", name: "Alder Vale Medical" },
});
const words = (html: string) =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
type Found = Parameters<typeof ResultView>[0]["found"];
const html = (found: Found, again?: () => void) =>
  renderToStaticMarkup(createElement(ResultView, { found, again }));
const OUTCOMES: Outcome[] = ["proven", "not-proven", "not-arrived", "open"];

/** One tab with an address bar. Each call of open is a page that has just loaded in it. */
function tab(storage?: Pick<Storage, "getItem" | "setItem" | "removeItem">) {
  const kept = new Map<string, string>();
  const own = {
    getItem: (key: string) => kept.get(key) ?? null,
    setItem: (key: string, value: string) => void kept.set(key, value),
    removeItem: (key: string) => void kept.delete(key),
  };
  const bar: string[] = [];
  const open = (hash: string, opened = openedIn(() => storage ?? own, "steed.result")) => {
    const replaceState = (_state: unknown, _title: string, to?: string | URL | null) =>
      void bar.push(String(to));
    const place = { pathname: "/result", search: "", hash };
    return { secret: takeSecret(place, { state: { page: 1 }, replaceState }, opened), opened };
  };
  return { kept, bar, open };
}

test("the link leaves the address bar at once, and this tab alone keeps it for a reload", () => {
  const { kept, bar, open } = tab();
  expect(open(link).secret).toBe(secret);
  expect(bar).toEqual(["/result"]);
  expect([...kept]).toEqual([["steed.result", link]]);
  // Loaded again: the address bar has nothing, and nothing is written into it.
  expect(open("").secret).toBe(secret);
  expect(bar).toHaveLength(1);
  // Another result takes its place.
  const other = resultSecret("6c".repeat(32));
  expect(open(`#${linkPart("r1", other)}`).secret).toBe(other);
  expect(open("").secret).toBe(other);
});

test("half a link opens nothing, and a reload after it does not show the order before", () => {
  for (const half of [
    link.slice(0, -1),
    `${link}A`,
    `${link}.`,
    "#r1.",
    `#${linkPart("i2", secret)}`,
    `#${secret}`,
  ]) {
    const { kept, bar, open } = tab();
    open(link);
    expect([half, open(half).secret]).toEqual([half, null]);
    // It goes from the address bar all the same: it can be most of a secret.
    expect([bar.at(-1), bar.length, kept.size]).toEqual(["/result", 2, 0]);
    expect(open("").secret).toBeNull();
  }
  expect(tab().open("").secret).toBeNull();
});

test("a browser that keeps nothing shows the result until the page goes", () => {
  const blocked = () => {
    throw new DOMException("blocked", "SecurityError");
  };
  const { open } = tab({ getItem: blocked, setItem: blocked, removeItem: blocked });
  const { secret: read, opened } = open(link);
  expect(read).toBe(secret);
  expect(open("", opened).secret).toBe(secret);
  expect(open("").secret).toBeNull();
});

test("the one request has a token and nothing of the link, and no cookie", async () => {
  const asked: [string, RequestInit][] = [];
  const box = await sealBox(pageKey(secret), "result", written);
  const { publicApi } = shipClient({
    fetch: async (url, init) => {
      asked.push([url, init]);
      // A server that says more is not believed, and nothing of it reaches the page.
      return Response.json({ box, outcome: "not-proven", number: "204", trips: 3, at: 1_798_700_000 });
    },
    origin: () => "https://steed.test",
    wait: async () => {},
    own: () => false,
  });
  const found = await readResult(secret, publicApi.result);
  expect(found).toEqual({ ...written, outcome: "not-proven" });
  expect(asked).toHaveLength(1);
  const [[url, init] = ["", {}]] = asked;
  expect(url).toBe("https://steed.test/api/v1/public/shipments/private/result");
  expect(init).toMatchObject({ method: "GET", credentials: "omit", cache: "no-store" });
  expect(init.body).toBeUndefined();
  expect(init.headers).toEqual({ Accept: "application/json", "Steed-Read": tokenOf(secret) });
  // Neither the link nor what opens the box is in it, however it is written down.
  const all = JSON.stringify(asked).toLowerCase();
  for (const key of [secret, pageKey(secret), root, orderKey(root), refOf(orderKey(root))]) {
    const bytes = Buffer.from(key.replace(/^p/, ""), "hex");
    for (const shape of [key, bytes.toString("base64url"), bytes.toString("base64")])
      expect(all).not.toContain(shape.toLowerCase());
  }
});

test("the page says why there is nothing, and offers another try only where one can help", async () => {
  const failing = (error: unknown) => readResult(secret, () => Promise.reject(error));
  for (const [error, found] of [
    [new ShipFault(404, "NOT_FOUND", ""), "none"],
    [new ShipFault(409, "DAMAGED", ""), "broken"],
    [new ShipFault(409, "NO_LOCK", ""), "old"],
    [new ShipFault(0, "NO_ANSWER", "", true), "silent"],
    [new ShipFault(503, "SERVICE_UNAVAILABLE", "", true), "silent"],
    [new ShipFault(429, "LIMIT_EXCEEDED", ""), "silent"],
    [new TypeError("a part of the page did not load"), "silent"],
  ] as const) {
    expect(await failing(error)).toBe(found);
    const text = words(html(found, () => {}));
    for (const said of RESULT[found]) expect(text).toContain(said);
    expect(text.includes("Try again Test money")).toBe(found === "silent");
    for (const outcome of OUTCOMES) expect(text).not.toContain(RESULT.head[outcome]);
  }
  expect(words(html("reading"))).toStartWith(OPENING);
});

test("each outcome has its headline and all that limits it, in the order of the spec", () => {
  for (const outcome of OUTCOMES) {
    const page = html({ ...written, outcome });
    const text = words(page);
    let at = -1;
    for (const said of [
      RESULT.head[outcome],
      "Ordered: 400 doses of vaccine, single-dose vials.",
      "To Harbor Street Clinic, North point.",
      "From Alder Vale Medical.",
      RESULT.careful,
      RESULT.counts,
      RESULT.prices,
      RESULT.source,
      RESULT.loggers,
    ]) {
      expect([outcome, said, text.indexOf(said) > at]).toEqual([outcome, said, true]);
      at = text.indexOf(said);
    }
    for (const other of OUTCOMES.filter((one) => one !== outcome))
      expect(text).not.toContain(RESULT.head[other]);
    expect(page.includes("is-bad")).toBe(outcome === "not-proven" || outcome === "not-arrived");
  }
});

test("a box that was refused, came short or is still on its way never sounds good", () => {
  for (const outcome of OUTCOMES) {
    const text = words(html({ ...written, outcome }));
    // The goods are ordered. No outcome says that they arrived, or that they are right.
    expect(text).not.toMatch(/arrived|intact|complete|delivered|good condition|safe to/i);
    if (outcome !== "proven") expect(text).not.toMatch(/(?<!not )every trip was proven/i);
    expect(text).toContain("Check the goods before anyone uses them.");
    expect(text).toContain("does not show what the stops counted or whether they reported a problem");
  }
});

test("nothing on the page leads to a trip, also when more came along than should", () => {
  const more = {
    ...{ number: "HC-7713", waybillId: "1f".repeat(32), carrier: "Kestrel Freight", trips: 3 },
    ...{ shipperAddress: `G${"A".repeat(55)}`, price: "80", at: 1_798_700_000 },
  };
  for (const outcome of OUTCOMES) {
    const page = html({ ...written, ...more, outcome });
    for (const value of Object.values(more).filter((one) => one !== 3))
      expect(page).not.toContain(String(value));
    const text = words(page);
    expect(text).not.toMatch(/\bXLM\b|\b[GC][A-Z2-7]{20,}|[0-9a-f]{16,}|\d{4}|\d:\d\d|\btrip \d/);
    // The one number is how much was ordered.
    expect(text.match(/\d+/g)).toEqual(["400"]);
  }
});

test("a shipper without a name and a stop without a place leave no gap in a sentence", () => {
  const text = words(
    html({ ...written, shipper: null, to: { name: "Clinic Inc.", place: "" }, outcome: "open" }),
  );
  expect(text).toContain("To Clinic Inc. Check the goods");
  expect(text).not.toContain("From");
});
