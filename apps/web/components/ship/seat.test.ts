import { expect, test } from "bun:test";
import type { Shipment } from "@steed/sdk/shipment-wire";
import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup as render } from "react-dom/server";
import { RELEASE } from "../../lib/ship/release";
import { SEATS, SHIPMENT, START } from "../../lib/ship/sample";
import type { Seat } from "../../lib/ship/types";
import { NOT_AUDITED, TEST_MONEY } from "../../lib/ship/words";
import { actingHere, Chip, current, destinations, ShipFrame } from "./frame";
import { partOf, SeatChip, SeatMenu, seatKeys, seatsToggled } from "./seat";

let asked = 0;
const never = () => {
  asked++;
  return Promise.reject(Error("Choosing a seat asked for a signature"));
};
const seats: Seat[] = SEATS.slice(0, 8).map(({ n, name, short, what, address }) => ({
  n,
  name,
  short,
  what,
  signer: { address, message: never, authorize: never, transaction: never },
}));
const seat = seats[1] as Seat;
type Any = ReactElement<{ children?: ReactNode; onClick?: () => void; "data-seat"?: number }>;
function find(node: ReactNode, out: Any[] = []): Any[] {
  if (Array.isArray(node)) for (const n of node) find(n, out);
  else if (isValidElement(node)) {
    out.push(node as Any);
    find((node as Any).props.children, out);
  }
  return out;
}
const locked = (n: number, more: object): Shipment => ({
  ...SHIPMENT,
  trips: SHIPMENT.trips.map((t) => ({
    ...t,
    status: "open",
    seenAt: START + 259,
    terms: { ...t.terms, pickupBy: START + t.terms.pickupBy, deliverBy: START + t.terms.deliverBy },
    ...(t.position === n ? more : {}),
  })),
});

test("choosing a seat sends nothing", () => {
  const real = globalThis.fetch;
  let sent = 0;
  globalThis.fetch = (() => {
    sent++;
    return Promise.reject(Error("Choosing a seat sent a request"));
  }) as unknown as typeof fetch;
  try {
    const looked: number[] = [];
    const tree = SeatMenu({ seat, seats, onLook: (n) => looked.push(n), close() {} });
    const rows = find(tree).filter((e) => e.props["data-seat"]);
    expect(rows.length).toBe(8);
    for (const row of rows) row.props.onClick?.();
    expect(looked).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(asked).toBe(0);
    expect(sent).toBe(0);
  } finally {
    globalThis.fetch = real;
  }
});

test("Up and Down move through the companies, and Escape gives the focus back", () => {
  let on = -1;
  let closed = 0;
  const rows = [0, 1, 2].map((n) => ({ focus: () => (on = n) }));
  const press = (key: string) => {
    let stopped = false;
    seatKeys({ key, preventDefault: () => (stopped = true) }, rows, on, () => closed++);
    return stopped;
  };
  press("ArrowDown");
  expect(on).toBe(0);
  press("ArrowDown");
  press("ArrowDown");
  press("ArrowDown");
  expect(on).toBe(0);
  press("ArrowUp");
  expect(on).toBe(2);
  // Enter is the row's own click.
  expect(press("Enter")).toBe(false);
  expect(closed).toBe(0);
  expect(press("Escape")).toBe(true);
  expect(closed).toBe(1);
});

test("the menu opens on the company you are, and asks again before it forgets", () => {
  let on = "";
  let cleared = 0;
  const row = (name: string, here: boolean) => ({
    focus: () => (on = name),
    hasAttribute: (key: string) => here && key === "aria-current",
  });
  const rows = [row("first", false), row("current", true)];
  seatsToggled({ newState: "open" }, rows, () => cleared++);
  expect(on).toBe("current");
  expect(cleared).toBe(1);
  seatsToggled({ newState: "open" }, rows.slice(0, 1), () => cleared++);
  expect(on).toBe("first");
  on = "";
  seatsToggled({ newState: "closed" }, rows, () => cleared++);
  expect(on).toBe("");
  expect(cleared).toBe(3);
});

test("the chip opens a popover that the browser closes on Escape", () => {
  const html = render(createElement(SeatChip, { seat, seats, onLook() {} }));
  const target = html.match(/<button[^>]*popovertarget="([^"]+)"/i)?.[1];
  const menu = html.match(/<div[^>]*role="dialog"[^>]*>/)?.[0] ?? "";
  expect(target).toBeTruthy();
  expect(menu).toContain(`id="${target}"`);
  expect(menu).toContain('popover="auto"');
});

test("a member's menu does not say who else is in the shipment", () => {
  const kestrel = seats[2] as Seat;
  const me = kestrel.signer.address;
  const view: Shipment = {
    ...SHIPMENT,
    me,
    role: "member",
    stops: SHIPMENT.stops.slice(1, 3),
    trips: SHIPMENT.trips.filter((t) => t.carrier?.address === me),
  };
  const html = render(
    createElement(SeatMenu, { seat: kestrel, seats, onLook() {}, shipment: view, close() {} }),
  );
  expect(html).not.toContain("Not in this shipment");
  expect(html).toContain("<b>Brine Line Marine</b><span></span><small>Boat carrier</small>");
  expect(html).toContain(
    "<b>Kestrel Freight</b><span>You are here</span><small>Carrier of trip 2</small>",
  );
  // For a moment after a change of seat the last company's answer is still on screen.
  const chip = render(createElement(SeatChip, { seat, seats, onLook() {}, shipment: view }));
  expect(chip).toContain('aria-label="Demo, Brine Line Marine, boat carrier. Change company."');
});

test("the chip names the company, how it is played and its part", () => {
  const html = render(createElement(SeatChip, { seat, seats, onLook() {}, shipment: SHIPMENT }));
  expect(html).toContain('aria-label="Demo, Brine Line Marine, carrier of trip 1. Change company."');
  expect(html).toContain("<span>Demo</span>");
  expect(html).toContain("The demo: eight companies, one browser");
  expect(html).not.toContain("Your wallet");
  // The one-trip release has no company to sign in as.
  expect(html.includes("Sign in as your company")).toBe(RELEASE === "shipments");
  expect(html).not.toContain("Sign out");
  expect(html).toContain("You are here");
  expect(html).toContain('aria-current="true"');
  const wallet: Seat = { ...seat, n: 9, name: "", short: "", what: "" };
  const own = render(createElement(SeatChip, { seat: wallet, seats: [wallet], onLook() {} }));
  expect(own).toContain(`<span class="lg own">Signed in</span>`);
  expect(own).toContain("GCAT…I55U");
  expect(own).not.toContain("Demo");
  expect(own).not.toContain("The demo");
  // A wallet's company is called by the name it gave itself, and its address stays beside it.
  const named: Seat = {
    ...wallet,
    name: "Delta Pharma",
    short: "Delta Pharma",
    what: "Connected wallet",
  };
  const both = render(createElement(SeatChip, { seat: named, seats: [...seats, named], onLook() {} }));
  expect(both).toContain('aria-label="Signed in, Delta Pharma, GCAT…I55U. Change company."');
  // The demo's eight and the wallet are two groups, each there only when it exists.
  expect(both.indexOf("Your wallet")).toBeGreaterThan(0);
  expect(both.indexOf("The demo: eight companies, one browser")).toBeGreaterThan(
    both.indexOf("Your wallet"),
  );
  expect(both).not.toContain("Sign in with your wallet");
  // The demo's ninth company has no part in the order.
  const ninth: Seat = { ...seat, ...(SEATS[8] as (typeof SEATS)[number]) };
  const all = render(createElement(SeatChip, { seat, seats: [...seats, ninth], onLook() {} }));
  expect(all).toContain("The demo: eight companies and one spare, one browser");
});

test("each row says what the company can do now", () => {
  const can = (s: Shipment, n: number) => partOf(s, seats[n - 1] as Seat).can;
  expect(can(SHIPMENT, 1)).toBe("Can lock the money");
  expect(can(SHIPMENT, 2)).toBe("Nothing to do yet");
  const open = locked(1, {});
  expect(can(open, 2)).toBe("Can sign the pickup");
  expect(can(open, 5)).toBe("Can sign the pickup");
  // Trip 2 is open too, but its box is not at the hub yet.
  expect(can(open, 3)).toBe("Nothing to do yet");
  expect(can(open, 6)).toBe("Nothing to do yet");
  const moving = locked(1, { status: "moving", pickedAt: START + 250 });
  expect(can(moving, 1)).toBe("Can watch the shipment");
  expect(can(moving, 6)).toBe("Can sign for the box in 6 s");
  expect(can(locked(1, { status: "moving", pickedAt: START + 244 }), 6)).toBe("Can sign for the box");
  expect(
    can(locked(1, { status: "delivered", pickedAt: START + 200, deliveredAt: START + 250 }), 2),
  ).toBe("Can file the proof");
  expect(can(locked(1, { seenAt: START + 700 }), 1)).toBe("Can return 80 XLM");
  expect(partOf(SHIPMENT, seats[5] as Seat).part).toBe("Port hub");
});

test("the menu follows the company and marks where the reader is", () => {
  const labels = (company: { n: number; name: string } | null) =>
    destinations(company).map(([, label]) => label);
  const rest = ["Check a link", "Docs"];
  // The earlier demos are not in the menu. Home and Docs link to them at the foot.
  expect(labels(null)).toEqual(["Home", ...rest]);
  const one = (list: string) => [...(RELEASE === "trip" ? ["Home"] : [list]), ...rest];
  // A company of the demo has one list, by what it is.
  expect(labels(seats[0] as Seat)).toEqual(one("Board"));
  for (const n of [2, 3, 4]) expect(labels(seats[n - 1] as Seat)).toEqual(one("Work"));
  for (const n of [5, 6, 7, 8]) expect(labels(seats[n - 1] as Seat)).toEqual(one("Arrivals"));
  expect(labels({ n: 9, name: "Marlow Haulage" })).toEqual(one("Work"));
  // A person's own company can ship, carry and receive.
  expect(labels({ n: 9, name: "GCAT…I55U" })).toEqual([
    ...(RELEASE === "trip" ? ["Home"] : ["Shipping", "Carrying", "Receiving"]),
    ...rest,
  ]);
  expect(destinations({ n: 9, name: "Delta Pharma" }).map(([to]) => to)).toEqual(
    RELEASE === "trip"
      ? ["/", "/verify", "/docs"]
      : ["/board", "/work", "/arrivals", "/verify", "/docs"],
  );
  expect(current("/shipments/x/trips/1/sign", "stop")).toBe("/arrivals");
  expect(current("/shipments/x/trips/1", "carrier")).toBe("/work");
  expect(current("/shipments/x", "shipper")).toBe("/board");
  expect(current("/orders/new", "shipper")).toBe("/board");
  expect(current("/shipment/ab", undefined)).toBe("/");
  expect(["/docs", "/verify"].map((path) => current(path, undefined))).toEqual(["/docs", "/verify"]);
});

test("a page that names no company shows the one that acts, and a page for anyone only the person's own", () => {
  const companies = seats.map((s) => ({ seat: s.n, secret: "" }));
  const wallet = { address: `G${"B".repeat(51)}WXYZ`, name: null };
  const full = RELEASE === "shipments";
  for (const path of ["/", "/start", "/invite"]) {
    // The demo alone starts as its shipper, and follows the remembered company.
    expect(actingHere(path, { companies, wallet: null, acting: null })?.name).toBe(
      full ? "Alder Vale Medical" : undefined,
    );
    expect(actingHere(path, { companies, wallet: null, acting: 2 })?.name).toBe(
      full ? "Brine Line Marine" : undefined,
    );
    // A wallet that signed in acts, in a browser that also plays the demo.
    expect(actingHere(path, { companies, wallet, acting: 9 })?.name).toBe(
      full ? "GBBB…WXYZ" : undefined,
    );
    expect(actingHere(path, { companies, wallet, acting: 1 })?.name).toBe(
      full ? "Alder Vale Medical" : undefined,
    );
    expect(actingHere(path, { companies: [], wallet: null, acting: 9 })).toBeNull();
  }
  // Everybody reads the same on these pages. The person who is signed in still sees that, and no demo company is named.
  for (const path of ["/shipment/ab", "/waybill/ab", "/waybill", "/result"]) {
    for (const acting of [9, 1, null] as const)
      expect(actingHere(path, { companies, wallet, acting })?.name).toBe(full ? "GBBB…WXYZ" : undefined);
    expect(actingHere(path, { companies, wallet: null, acting: 2 })).toBeNull();
  }
});

test("the header keeps the way in as long as the person's own company is not signed in", () => {
  const chip = (over: Partial<Parameters<typeof Chip>[0]>) =>
    render(
      createElement(Chip, { header: { seat: null }, own: null, signedIn: false, onOpen() {}, ...over }),
    );
  const offers = (html: string) =>
    (html.match(/aria-haspopup="dialog"[^>]*><b>Sign in<\/b>/g) ?? []).length;
  const one = RELEASE === "shipments" ? 1 : 0;
  const demo = { n: 1, name: "Alder Vale Medical" };
  const own = { n: 9, name: "North Pier Foods" };
  // Nobody, a demo company on a page that names none, and one that a screen names.
  expect(offers(chip({}))).toBe(one);
  for (const shown of [{ own: demo }, { header: { seat, seats } }]) {
    expect(offers(chip(shown))).toBe(one);
    expect(offers(chip({ ...shown, signedIn: true }))).toBe(0);
  }
  expect(chip({ own: demo })).toContain("Alder Vale Medical");
  const mine = chip({ own, signedIn: true });
  expect(mine).toContain('aria-label="Signed in, North Pier Foods. Your company."');
  expect(offers(mine)).toBe(0);
  // The menu of a phone has it too.
  const frame = render(createElement(ShipFrame, null, "words"));
  expect(offers(frame.slice(frame.indexOf('id="ship-menu"')))).toBe(one);
});

test("a page with a look of its own gets the header and the sign-in around it", () => {
  const html = render(createElement(ShipFrame, { apart: "own" }, "words"));
  expect(html).toContain('</div><main id="main">words</main><div class="ship over own">');
  expect(html).toContain("Sign in");
  // It ends as every page does, with what this place is.
  expect(html.match(/<footer/g)?.length).toBe(1);
  expect(html).toContain(TEST_MONEY);
  expect(html).toContain(NOT_AUDITED);
  // That page is light whatever the visitor chose, so its header offers no choice that would change nothing.
  expect(html).not.toMatch(/Theme|type="radio"/);
  expect(render(createElement(ShipFrame, null, "words"))).toContain("Theme");
  // The page for an address that is no page is none of the menu's.
  expect(render(createElement(ShipFrame, { lost: true }, "words"))).not.toContain("aria-current");
});

test("the frame has one live region and one main part", () => {
  const html = render(createElement(ShipFrame, null, "words"));
  expect(html.match(/role="status"/g)?.length).toBe(1);
  expect(html).toContain('<main id="main">words</main>');
  expect(html).toContain("Stellar Testnet");
  // Signing in lies over the page. The one-trip release has no company to sign in as.
  expect(/<button[^>]*aria-haspopup="dialog"[^>]*><b>Sign in<\/b>/.test(html)).toBe(
    RELEASE === "shipments",
  );
  // Nothing of it is in the page until it is opened.
  expect(html).not.toContain("<dialog");
});
