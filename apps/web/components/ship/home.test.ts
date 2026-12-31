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
import { SIGN_IN } from "../../lib/ship/sign-in-types";
import { latest } from "./companies";
import { asShipper, Home, lastHeld, Slip, underWay } from "./home";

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
  "Steed pays each carrier for its own trip. When a box arrives opened or warm, it shows which trip that was.";
/** What nobody may lose to a calmer page: what is an example, what is simulated, and what a proof does not cover. */
const limits = [
  "Trips, seals and loggers are simulated.",
  "Stellar Testnet only, so the money is worthless. The contract is unaudited.",
  "The proving key came from a test setup with one contributor.",
  "No customer has been interviewed.",
];
const banned = /\b(first|trustless|guaranteed cold|audited|tamper-proof|sponsor)\b/i;

test("home says what it promises, and what it cannot, before any script runs", () => {
  const page = text(createElement(Home, { solo: false }));
  for (const words of [
    headline,
    under,
    "Supply chain and delivery on Stellar.",
    // The problem, before anything about how it is solved
    "One signature at the end cannot tell you. Cold medicine can pass through several carriers before it reaches a clinic.",
    "The other carriers keep their pay.",
    "A missing proof is not called a broken seal.",
    "The goods, names and places of your order are locked in your browser before they are sent. Addresses, amounts and times are public on Stellar.",
    "Get started Try the demo The demo needs no account. Test money only.",
    // What the drawing is, and whose map it is
    "Example: Order 204, 400 vaccine doses, 2 to 8 °C.",
    "The places are invented names on a real bay. Map data: U.S. Geological Survey.",
    "Kestrel Freight Truck Proven opened or out of range Paid 85 of 115. 30 back to the shipper",
    "205 XLM to three carriers + 30 back to the shipper = 235 XLM. Example.",
    "Proven sealed and cold. Proven opened or out of range. No proof filed.",
    "A proof covers the record, not the box.",
    "Fool the sensor, or cut into the box without opening the seal, and the proof still passes.",
    ...limits,
  ])
    expect(page).toContain(words);
  expect(page).not.toMatch(banned);
  // The link waits for a finished shipment to exist, and it is named as ours.
  expect(page.includes("Read our own finished sample shipment")).toBe(EXAMPLE_LINK !== null);
  expect(page).not.toContain("Read a finished shipment");
});

test("the map has its place in the page before any script runs", () => {
  const page = (solo: boolean) =>
    renderToStaticMarkup(
      createElement(AppRouterContext.Provider, { value: router }, createElement(Home, { solo })),
    );
  // The drawn map takes the same place, so nothing on the page moves when it comes.
  const [, after = ""] = page(false).split('class="live-map home-map"');
  const [place = "", key] = after.split('class="home-key"');
  expect(key).toBeDefined();
  expect(place).toContain('data-state="still"');
  expect(place).toContain('data-full="true"');
  for (const part of ["live-map-scene", "live-map-view", "live-map-back", "<figcaption>", "home-still"])
    expect(place).toContain(part);
  expect(place).toMatch(/<fieldset[^>]* disabled=""/);
  expect(place).not.toContain("<canvas");
  // Somebody who cannot see the drawing is told the same three results.
  expect(place).toContain("Proven opened or out of range");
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
    "Move the box You play every role, including the cheat. No account, no wallet. About two minutes.",
    "if the box stays sealed, and between 2 and 8 °C",
    "10 XLM when both sign the pickup",
    "50 XLM when the receiver signs for the box",
    "Read our own finished sample receipt Its logger is simulated.",
    ...limits,
  ])
    expect(page).toContain(words);
  expect(page).not.toMatch(banned);
  for (const gone of ["Try the demo", "Get started", "235"]) expect(page).not.toContain(gone);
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

test("a person's own company gets its own next step, with the demo under it", () => {
  const setup = {
    state: "idle",
    rows: [],
    addresses: new Map(),
    stopped: null,
    begin: unexpected,
  } as const;
  const own = { address: `C${"A".repeat(51)}WXYZ`, name: "North Pier Foods" };
  const html = (over: object = {}, solo = false) =>
    renderToStaticMarkup(
      createElement(
        AppRouterContext.Provider,
        { value: router },
        createElement(Slip, { solo, own, setup: { ...setup, rows: [], ...over } }),
      ),
    );
  const slip = html();
  expect(slip).toContain("North Pier Foods is signed in.");
  // Each address names the company's seat, so it acts even when a company of the demo did a moment ago.
  expect(slip).toMatch(/class="press main" href="\/orders\/new\?seat=9"[^>]*>Write an order/);
  expect(slip).toContain('href="/board?seat=9"');
  expect(slip.indexOf("Open Shipping")).toBeLessThan(slip.indexOf("try the demo"));
  expect(slip).not.toContain("Get started");
  expect(slip).not.toMatch(banned);
  // A demo that is starting shows how far it is, and the one-trip release has no company to sign in as.
  expect(html({ state: "working" })).not.toContain("Write an order");
  expect(html({}, true)).not.toContain("Write an order");
});

test("no link in the app points to the old sign-in page", async () => {
  const files = [
    ...new Bun.Glob("{app,components,lib}/**/*.{ts,tsx}").scanSync(`${import.meta.dir}/../..`),
  ];
  expect(files.length).toBeGreaterThan(50);
  for (const file of files) {
    if (/\.test\.tsx?$/.test(file) || file.endsWith("ship-paths.ts")) continue;
    const words = await Bun.file(`${import.meta.dir}/../../${file}`).text();
    expect(/["'`]\/start\b/.test(words), file).toBe(false);
  }
  expect(SIGN_IN.startsWith("/")).toBe(false);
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
    where: "The box is on trip 1 of 3, with Brine Line Marine since 08:00 on 15 January.",
    href: "/shipments/a/trips/1",
  });
  expect(underWay(at(passed, open, open))).toEqual({
    who: "Welcome back. 155 XLM is still locked.",
    where: "The box is at Pier 9 Cold Store.",
    href: "/shipments/a/trips/2",
  });
  const lost = { status: "refunded", pickedAt: START, closedAt: START + 999 } as const;
  expect(underWay(at(lost, open, open))?.where).toBe(
    "The box is with Brine Line Marine since 08:00 on 15 January. It was never signed for.",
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
