import { expect, test } from "bun:test";
import type { Shipment, Trip } from "@steed/sdk/shipment-wire";
import {
  AppRouterContext,
  type AppRouterInstance,
} from "next/dist/shared/lib/app-router-context.shared-runtime";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { EXAMPLE_LINK, EXAMPLE_RECEIPT } from "../../lib/ship/release";
import { SHIPMENT, START } from "../../lib/ship/sample";
import { latest } from "./companies";
import { asShipper, Home, lastHeld, SignInLink, Slip, underWay } from "./home";
import { Demo, Press, Start } from "./start";

const unexpected = () => {
  throw new Error("Unexpected navigation");
};
const router: AppRouterInstance = {
  back: unexpected,
  forward: unexpected,
  refresh: unexpected,
  push: unexpected,
  replace: unexpected,
  prefetch: unexpected,
  bfcacheId: "test",
};
const text = (page: ReactElement) =>
  renderToStaticMarkup(createElement(AppRouterContext.Provider, { value: router }, page))
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ");
const headline = "The box was opened. Whose trip was it?";
const under =
  "Goods pass through several companies before they arrive. When a box was opened or got warm on the way, nobody can show on which trip.";
const lime =
  "Steed is supply chain and delivery on Stellar. It pays each carrier for its own trip, and shows which trip has no proof that the box stayed sealed and cold.";
const banned = /\b(first|trustless|guaranteed cold|audited|tamper-proof|sponsor)\b/i;

test("home says the signed words before any script runs", () => {
  const page = text(createElement(Home, { solo: false }));
  for (const words of [
    headline,
    under,
    lime,
    "Proven opened or out of range. Paid 85 of 115.",
    "30 back to the shipper",
    "205 XLM to three carriers + 30 back to the shipper = 235 XLM.",
    "235 XLM for three trips Ship Order 204 You play all eight companies, including the cheat. No account, no wallet. About four minutes.",
    "The contract is unaudited.",
  ])
    expect(page).toContain(words);
  expect(page).not.toMatch(banned);
  // The link waits for a finished shipment to exist, and it is named as ours.
  expect(page.includes("Read our own finished sample shipment")).toBe(EXAMPLE_LINK !== null);
  expect(page).not.toContain("Read a finished shipment");
  expect(page).toContain("Trips, seals and loggers are simulated.");
});

test("the map under the first screen has its place in the page before any script runs", () => {
  const page = (solo: boolean) =>
    renderToStaticMarkup(
      createElement(AppRouterContext.Provider, { value: router }, createElement(Home, { solo })),
    );
  // The same box, buttons and caption that the drawn map has, so the links under it never move.
  const [, after = ""] = page(false).split('class="live-map home-map-under"');
  const [place = "", foot] = after.split('class="home-more"');
  expect(foot).toBeDefined();
  expect(place).toContain('data-state="still"');
  for (const part of [
    "live-map-scene",
    "live-map-view",
    "live-map-back",
    "<figcaption>",
    "bay-wide.webp",
  ])
    expect(place).toContain(part);
  expect(place).toMatch(/<fieldset[^>]* disabled=""/);
  expect(place).not.toContain("<canvas");
  expect(page(true)).not.toContain("live-map");
});

test("each release links to its own sample, with the whole link", () => {
  const links = (solo: boolean) =>
    [
      ...renderToStaticMarkup(
        createElement(AppRouterContext.Provider, { value: router }, createElement(Home, { solo })),
      ).matchAll(/<a href="(\/(?:shipment|waybill)\/[^"]*)"[^>]*>([^<]*)<\/a>/g),
    ].map(([, href, words]) => [href, words]);
  const sample = EXAMPLE_LINK ?? "";
  expect(sample).toMatch(/^\/shipment\/[a-f0-9]{64}#s1\.[A-Za-z0-9_-]+$/);
  expect(links(false)).toEqual([[sample, "Read our own finished sample shipment"]]);
  // The single trip's build answers "not found" on a shipment page, so it has a sample of its own.
  const own = [EXAMPLE_RECEIPT, "Read our own finished sample receipt"];
  expect(links(true)).toEqual([own]);
  // While the faucet is down the slip offers the same sample, by the same name.
  const stopped: [string, string, string] = [
    "The Testnet faucet is not answering.",
    "No money has moved.",
    "Try the faucet again",
  ];
  const setup = { state: "idle", rows: [], addresses: new Map(), stopped, begin: unexpected } as const;
  const slip = (solo: boolean) => text(createElement(Slip, { solo, setup: { ...setup, rows: [] } }));
  expect(slip(false)).toContain("You can read our own finished sample shipment while it recovers.");
  expect(slip(true)).toContain(
    "You can read our own finished sample receipt while it recovers. Its logger is simulated.",
  );
  // The samples are on Testnet, and a fake build reads a ledger of its own.
  const { NEXT_PUBLIC_STEED_SHIP_FAKE: before } = process.env;
  process.env.NEXT_PUBLIC_STEED_SHIP_FAKE = "1";
  try {
    expect([...links(false), ...links(true)]).toEqual([]);
    expect(slip(false) + slip(true)).not.toContain("sample");
  } finally {
    if (before === undefined) delete process.env.NEXT_PUBLIC_STEED_SHIP_FAKE;
    else process.env.NEXT_PUBLIC_STEED_SHIP_FAKE = before;
  }
});

test("the single trip's home has the same promise and starts one waybill of 80", () => {
  const page = text(createElement(Home, { solo: true }));
  for (const words of [
    headline,
    under,
    lime,
    "80 XLM to move one box Move the box You play every role, including the cheat. No account, no wallet. About two minutes.",
    "if the box stays sealed, and between 2 and 8 °C",
    "Read our own finished sample receipt Its logger is simulated.",
  ])
    expect(page).toContain(words);
  expect(page).not.toMatch(banned);
  for (const gone of ["Ship Order 204", "235", "Sign in as your company"])
    expect(page).not.toContain(gone);
});

test("the button says what set-up opens", () => {
  const setup = {
    state: "done",
    rows: [],
    addresses: new Map(),
    stopped: null,
    begin: unexpected,
  } as const;
  const slip = (solo: boolean) => text(createElement(Slip, { solo, setup: { ...setup, rows: [] } }));
  expect(slip(true)).toContain("Opening the trip");
  expect(slip(false)).toContain("Opening the plan");
});

test("home goes back to the newest shipment, and never takes an older single trip for one", () => {
  const before = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const kept = { key: "", box: "", order: "" };
  const hold = (...ids: string[]) => {
    const text = JSON.stringify({ shipments: Object.fromEntries(ids.map((id) => [id, kept])) });
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: { getItem: () => text },
    });
  };
  try {
    hold("a", "b", "solo", "solo:1");
    expect([lastHeld(false), lastHeld(true)]).toEqual(["b", "solo"]);
    hold("solo:1");
    expect([lastHeld(false), lastHeld(true)]).toEqual([null, null]);
  } finally {
    if (before) Object.defineProperty(globalThis, "localStorage", before);
    else Reflect.deleteProperty(globalThis, "localStorage");
  }
});

test("home offers the sign-in only to a visitor whose wallet is not signed in", () => {
  const link = (wallet: { address: string } | null) =>
    text(createElement(SignInLink, { wallet })).includes("Sign in with your wallet");
  expect([link(null), link({ address: "G" })]).toEqual([true, false]);
  expect(text(createElement(Home, { solo: false }))).toContain("Sign in with your wallet");
});

test("start has one job: sign in with a wallet, and it names the wallet", () => {
  const page = text(createElement(Start));
  for (const words of [
    "Sign in with your wallet.",
    "Steed works with one wallet, the Varial browser extension. Connect it and sign one message. It moves no money.",
    "You get your own company and your own board. From there you write an order and invite your carriers and stops.",
    "Connect Varial",
    "No wallet? Ship Order 204 in the demo. You play all eight companies.",
  ])
    expect(page).toContain(words);
  // The demo is a small line under the one button, not a second big choice.
  expect(page.indexOf("No wallet?")).toBeGreaterThan(page.indexOf("Connect Varial"));
  const html = renderToStaticMarkup(
    createElement(AppRouterContext.Provider, { value: router }, createElement(Start)),
  );
  expect(html.match(/class="home-go"/g)).toBeNull();
  expect(html.match(/<h1/g)?.length).toBe(1);
  for (const gone of ["Who are you today?", "Play every company.", "Start without a wallet"])
    expect(page).not.toContain(gone);
  expect(page).not.toMatch(banned);
});

test("start offers a browser that already plays to carry on before it starts again", () => {
  const words = (last: string | null) =>
    renderToStaticMarkup(
      createElement(
        AppRouterContext.Provider,
        { value: router },
        createElement(Demo, { plays: true, last, online: true, onBegin: unexpected }),
      ),
    )
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ");
  const on = words("a");
  expect(on).toContain("The demo is under way in this browser.");
  expect(on.indexOf("Carry on with Order 204")).toBeGreaterThan(0);
  expect(on.indexOf("start again")).toBeGreaterThan(on.indexOf("Carry on with Order 204"));
  expect(on).toContain(
    "Starting again makes a new shipment with the same companies, or goes on with the last one if nothing was locked yet. Every key stays in this browser.",
  );
  // A set-up that stopped early left companies and no shipment.
  expect(words(null)).toContain("Open the demo board");
  expect(on + words(null)).not.toMatch(banned);
  // Whoever acts now, a wallet or a carrier, both links open as the demo's shipper. With no seat in them the shipment
  // would open as the acting company, which has no such shipment.
  const html = (last: string | null) =>
    renderToStaticMarkup(
      createElement(
        AppRouterContext.Provider,
        { value: router },
        createElement(Demo, { plays: true, last, online: true, onBegin: unexpected }),
      ),
    );
  expect(html("a b")).toContain('href="/shipments/a%20b?seat=1"');
  expect(html(null)).toContain('href="/board?seat=1"');
});

test("start tells a wallet that is signed in so, and its own board comes before a new sign-in", () => {
  const address = `G${"A".repeat(51)}WXYZ`;
  const html = (wallet: { address: string; name: string | null } | null) =>
    renderToStaticMarkup(
      createElement(
        AppRouterContext.Provider,
        { value: router },
        createElement(Press, { wallet, off: false, online: true, faucet: false, onConnect() {} }),
      ),
    );
  const named = html({ address, name: "North Pier Foods" });
  expect(named).toContain("You are signed in as North Pier Foods.");
  // The link names the wallet's seat, so its company acts even when the demo did a moment ago.
  expect(named).toContain('href="/board?seat=9"');
  expect(named.indexOf("Go to your board")).toBeLessThan(named.indexOf("Connect Varial"));
  expect(named.match(/start-first/g)?.length).toBe(1);
  expect(named).toMatch(/class="start-second start-first" href="\/board\?seat=9"/);
  expect(html({ address, name: null })).toContain("You are signed in as GAAA…WXYZ.");
  const nobody = html(null);
  expect(nobody).not.toContain("You are signed in");
  expect(nobody).not.toContain("Go to your board");
  expect(nobody).toMatch(/<button[^>]*class="start-second start-first"[^>]*>Connect Varial/);
});

test("a shipment under way says what is locked and where the box is", () => {
  const trip = (n: number, change: Partial<Trip>): Trip => ({
    ...(SHIPMENT.trips[n] as Trip),
    ...change,
  });
  const at = (...changes: Partial<Trip>[]): Shipment => ({
    ...SHIPMENT,
    id: "a",
    shipmentId: "ab".repeat(32),
    trips: changes.map((change, n) => trip(n, change)),
  });
  const plan = "/shipments/a/plan";
  expect(underWay({ ...SHIPMENT, id: "a" })).toMatchObject({ href: null });
  expect(underWay(at({}, {}, {}))).toEqual({
    who: "Welcome back. Nothing is locked yet.",
    where: "Order 204 has not started.",
    href: plan,
  });
  expect(underWay(at({ status: "open" }, {}, {}))).toMatchObject({
    who: "Welcome back. 80 XLM is still locked.",
    href: plan,
  });
  const open = { status: "open" } as const;
  const moving = { status: "moving", pickedAt: START } as const;
  const passed = {
    status: "cold",
    pickedAt: START,
    deliveredAt: START + 20,
    closedAt: START + 30,
  } as const;
  expect(underWay(at(moving, open, open))).toEqual({
    who: "Welcome back. 225 XLM is still locked.",
    where: "The box is on trip 1 of 3, with Brine Line Marine since 08:00.",
    href: "/shipments/a/trips/1",
  });
  expect(underWay(at(passed, open, open))).toEqual({
    who: "Welcome back. 155 XLM is still locked.",
    where: "The box is at Pier 9 Cold Store.",
    href: "/shipments/a/trips/2",
  });
  const lost = { status: "refunded", pickedAt: START, closedAt: START + 999 } as const;
  expect(underWay(at(lost, open, open))?.where).toBe(
    "The box is with Brine Line Marine since 08:00. It was never signed for.",
  );
  expect(underWay(at(passed, { ...passed, status: "warm" }, passed))).toBeNull();
});

test("a company shows its furthest step, whichever lands last", () => {
  const far = latest([
    { seat: 2, step: "key" },
    { seat: 2, step: "invited" },
    { seat: 2, step: "account" },
    { seat: 1, step: "account" },
  ]);
  expect([far.get(2), far.get(1), far.get(3)]).toEqual(["invited", "account", undefined]);
});

test("home's own links into the demo's shipment open as its shipper", () => {
  expect(asShipper("/shipments/a/plan")).toBe("/shipments/a/plan?seat=1");
  expect(asShipper("/shipments/a%20b")).toBe("/shipments/a%20b?seat=1");
});
