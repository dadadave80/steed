import { expect, test } from "bun:test";
import type { Shipment } from "@steed/sdk/shipment-wire";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { fakeWorld } from "../../lib/ship/fake";
import { pause, readBooks, sorryWords } from "../../lib/ship/office";
import { SHIPMENT, START } from "../../lib/ship/sample";
import { ShipFault } from "../../lib/ship/types";
import { type BoardProps, BoardView } from "./board";

const words = (html: string) =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/\s+/g, " ")
    .replace(/ ([.,])/g, "$1");
const ledger = { stale: false, reason: null, ledger: 1, at: START };
const show = (shipments: Shipment[], more: Partial<BoardProps> = {}) =>
  words(
    renderToStaticMarkup(
      createElement(BoardView, {
        books: { shipments, ledger, carries: 0, next: null, ...more.books },
        me: { name: "Alder Vale Medical" },
        busy: [],
        said: {},
        onReturn: () => {},
        ...more,
      }),
    ),
  );
const late: Shipment = {
  ...SHIPMENT,
  trips: SHIPMENT.trips.map((t, n) => ({
    ...t,
    waybillId: String(n),
    status: "open",
    terms: { ...t.terms, pickupBy: START + 100 + n * 1000, deliverBy: START + 9000 },
  })),
};

test("the board says who is looking, how much there is and the ledger's own time", () => {
  const text = show([SHIPMENT]);
  expect(text).toContain(
    "You are Alder Vale Medical, the shipper. It is 08:00 on the ledger. Nothing is locked yet. Order 204.",
  );
  // No sum on the board is money that the ledger does not hold.
  expect(text).toContain("Money Nothing locked yet Paid to carriers 0 Back to you 0 Locked 0");
  expect(text).toContain("235 XLM is planned and not locked.");
  expect(text).toContain("1 shipment Write an order");
  expect(text).toContain("Order 204 400 doses of vaccine, single-dose vials to Harbor Street Clinic");
  expect(text).toContain("read from Stellar at 08:00.");
});

test("an empty board says what to do first, how others are invited, and where a carrier's trips are", () => {
  expect(show([])).toContain(
    "Send your first order. Write what you send, and who carries it. Each carrier and each stop accepts by its own link. Then you lock each trip's money with your own key. Write an order",
  );
  // The demo stands beside the order, after it and never as the main button.
  const demo = createElement("button", { type: "button", className: "press" }, "Try the demo");
  const html = renderToStaticMarkup(
    createElement(BoardView, {
      books: { shipments: [], ledger, carries: 0, next: null },
      me: { name: "North Pier Foods" },
      busy: [],
      said: {},
      onReturn: () => {},
      demo,
    }),
  );
  expect(html).toMatch(
    /<a class="press main" href="\/orders\/new">Write an order<\/a><button type="button" class="press">/,
  );
  // A company with a shipment is not offered it any more.
  expect(show([SHIPMENT], { demo })).not.toContain("Try the demo");
  // The only sum on an empty board is what Stellar says this company holds.
  const beside = words(html);
  expect(beside).toContain("Your company is ready.");
  expect(beside).toContain("Money Nothing locked yet Paid to carriers 0 Back to you 0 Locked 0");
  expect(beside).toContain("Nothing here yet. Orders you send and trips you carry will be listed here.");
  expect(beside).not.toMatch(/[1-9]\d* (test )?XLM|Order \d/);
  const holds = (balance: bigint | null) => show([], { demo, balance });
  expect(holds(100_000_000_000n)).toContain("You have 10,000 test XLM. Write what you send");
  expect(holds(100_000_000_000n)).toContain("Money 10,000 test XLM Paid to carriers 0");
  expect(holds(0n)).toContain("This company has no test XLM yet, and a lock needs some.");
  // Stellar did not answer. Then the page names no sum, and does not say that there is none.
  expect(holds(null)).not.toMatch(/You have|no test XLM/);
  expect(show([], { books: { shipments: [], ledger, carries: 2, next: null } })).toContain(
    "You carry 2 trips. Go to Carrying.",
  );
  // The press has the name that Home and the form give it, also beside a list.
  expect(show([SHIPMENT])).toContain("Write an order");
});

test("the board of a demo carrier or stop says what is next, and gives no order advice", () => {
  const books = { shipments: [], ledger, carries: 1, next: null };
  const step = {
    line: "Next: Pier 9 Cold Store signs for the box by 15:50.",
    press: { label: "Go on as Pier 9 Cold Store", href: "/shipments/a/trips/1/sign?seat=6" },
  };
  const me = { name: "Brine Line Marine" };
  const list = "/work" as const;
  const html = renderToStaticMarkup(
    createElement(BoardView, { books, me, busy: [], said: {}, onReturn: () => {}, step, list }),
  );
  expect(html).toContain(`<h1>${step.line}</h1>`);
  expect(html).toContain(`href="${step.press.href}"`);
  expect(words(html)).toContain(
    "You are Brine Line Marine. This is the shipper's board. Your own trips are on your work list. Go on as Pier 9 Cold Store Go to your work",
  );
  const stop = show([], { books, me: { name: "Pier 9 Cold Store" }, step, list: "/arrivals" });
  expect(stop).toContain("The boxes that come to you are on your arrivals list.");
  expect(stop).toContain("Go to your arrivals");
  // Before the next step is known, and when there is none.
  const alone = show([], { books, me, list });
  expect(alone).toContain("This is the shipper's board.");
  for (const text of [words(html), stop, alone])
    for (const wrong of ["Send your first order", "Write an order", "New order", "Try the demo"])
      expect(text).not.toContain(wrong);
});

test("a board with nothing for the shipper says who is next and offers one press to be them", () => {
  const open: Shipment = {
    ...late,
    shipmentId: "ab",
    trips: late.trips.map((t) => ({ ...t, terms: { ...t.terms, pickupBy: START + 5700 } })),
  };
  const step = {
    line: "Next: Brine Line Marine picks up the box by 09:35.",
    press: { label: "Go on as Brine Line Marine", href: "/shipments/order-204/trips/1?seat=2" },
  };
  const html = renderToStaticMarkup(
    createElement(BoardView, {
      books: { shipments: [open], ledger, carries: 0, next: null },
      me: { name: "Alder Vale Medical" },
      busy: [],
      said: {},
      onReturn: () => {},
      step,
    }),
  );
  expect(words(html)).toContain("Next: Brine Line Marine picks up the box by 09:35.");
  expect(words(html)).not.toContain("Nothing needs you now.");
  expect(html).toContain(
    '<a class="press main" href="/shipments/order-204/trips/1?seat=2">Go on as Brine Line Marine</a>',
  );
  // A wallet's own shipment: the same line, and no button to act as somebody else.
  const own = show([open], { step: { ...step, press: null } });
  expect(own).toContain("Next: Brine Line Marine picks up the box by 09:35.");
  expect(own).not.toContain("Go on as");
  // What needs the shipper itself comes first, with its own button.
  const needs = show([SHIPMENT], { step });
  expect(needs).toContain("Nothing is locked yet. Order 204.");
  expect(needs).not.toContain("Go on as");
  // With no step at all the old words stand, and the next order is the one thing to do.
  const free = renderToStaticMarkup(
    createElement(BoardView, {
      books: { shipments: [open], ledger, carries: 0, next: null },
      me: { name: "Alder Vale Medical" },
      busy: [],
      said: {},
      onReturn: () => {},
    }),
  );
  expect(words(free)).toContain("Nothing needs you now.");
  expect(free.match(/Write an order/g)).toHaveLength(1);
  expect(free).toContain('<a class="press main" href="/orders/new">Write an order</a>');
});

test("what the shipper gave up or read leaves the board, and money never does", () => {
  const back: Shipment = {
    ...late,
    trips: late.trips.map((t) => ({ ...t, status: "refunded", closedAt: START })),
  };
  const books = { shipments: [back], ledger: { ...ledger, at: null }, carries: 0, next: null };
  const before = show([back], { books, onAside: () => {} });
  expect(before).toContain("Trip 1 has to be planned again.");
  expect(before).toContain("Give it up");
  expect(before).not.toContain("days left");
  const aside = back.trips.map((t) => `${back.id}/again/${t.position}.0`);
  const after = show([back], { books, aside, onAside: () => {} });
  expect(after).toContain("Nothing needs you now.");
  expect(after).toContain("1 shipment");
  // Money that can come back stays the headline, whatever was set aside.
  const due = { ...books, shipments: [late], ledger: { ...ledger, at: START + 110 } };
  const kept = show([late], { books: due, aside, onAside: () => {} });
  expect(kept).toContain("Return 80 XLM");
  expect(kept).not.toContain("Give it up");
});

test("a row that waits says so, and an old ledger hides the time left", () => {
  const now = { ...ledger, at: START + 80 };
  const books = { shipments: [late], ledger: now, carries: 0, next: null };
  const text = show([late], { books });
  expect(text).toContain("20 s left, closing soon");
  const old = show([late], { books, stale: "Stellar is slow to answer. This is what we saw at 08:01." });
  expect(old).toContain("This is what we saw at 08:01.");
  expect(old).not.toContain("closing soon");
  const due = { ...books, ledger: { ...ledger, at: START + 110 } };
  expect(show([late], { books: due })).toContain("Return 80 XLM");
  const busy = show([late], { books: due, busy: ["order-204/refund/1/0"] });
  expect(busy).toContain("Returning 80 XLM");
  expect(show([late], { books: due, online: false })).toContain("Needs a connection");
});

test("a shipment is read whole once, and again only when it changes", async () => {
  const w = await fakeWorld(() => START);
  const me = w.seats[0]?.signer.address as string;
  const api = w.api.as(me);
  let reads = 0;
  const counting = {
    ...api,
    get(id: string) {
      reads++;
      return api.get(id);
    },
  };
  const known = new Map();
  await readBooks(counting, me, known);
  const books = await readBooks(counting, me, known);
  expect(reads).toBe(1);
  expect(books.shipments[0]).toMatchObject({ number: "204", stops: { length: 4 } });
  await api.invite(w.id, []);
  // A carrier's own list has no shipment that it pays for.
  const carrier = w.seats[1]?.signer.address as string;
  const other = await readBooks(w.api.as(carrier), carrier, new Map());
  expect(other).toMatchObject({ shipments: [], carries: 1 });
});

test("the board asks often only while a box is on the road", () => {
  expect(pause(SHIPMENT.trips)).toBe(30_000);
  expect(pause(late.trips.map((t) => ({ ...t, status: "moving" })))).toBe(4000);
});

test("around a deadline a page reads often, until it can offer the money back", () => {
  // Trip 1's pickup deadline is START + 100, and its refund is offered ten seconds after that.
  const at = (secs: number) => pause(late.trips, START + secs);
  expect([at(0), at(69), at(70), at(100), at(109), at(110)]).toEqual([
    30_000, 30_000, 4000, 4000, 4000, 30_000,
  ]);
});

test("no fault of Steed or Stellar is called a refusal", () => {
  const codes = [
    "NO_SESSION",
    "NOT_AUTHORIZED",
    "NOT_FOUND",
    "LIMIT_EXCEEDED",
    "BUSY",
    "SPONSOR_PAUSED",
    "PENDING_CHAIN",
    "STALE_REVISION",
    "SOURCE_MISMATCH",
    "OTHER_COMPANY",
    "NO_ANSWER",
  ];
  const said = codes.map((code) => sorryWords(new ShipFault(0, code, ""), "Alder Vale Medical"));
  for (const { head, line } of said) expect(`${head} ${line}`).not.toMatch(/refus/i);
  expect(new Set(said.map((s) => s.head)).size).toBe(codes.length);
  expect(sorryWords(new ShipFault(404, "NOT_FOUND", ""), "Brine Line Marine")).toEqual({
    head: "There is no shipment here for Brine Line Marine.",
    line: "It may belong to another company, or it may not exist. Steed gives the same answer for both.",
    go: ["Go to your work", "/work"],
  });
  // A wallet whose sign-in ran out is told that, not only to sign in. A server that is silent is not a missing sign-in.
  expect(
    sorryWords(new ShipFault(401, "SIGN_IN_ENDED", "Your sign-in ran out after an hour."), ""),
  ).toEqual({ head: "Your sign-in ran out after an hour.", line: "", go: ["Sign in", "#sign-in"] });
  expect(sorryWords(new ShipFault(0, "NO_ANSWER", "Steed is not answering."), "").go).toBeUndefined();
});
