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
    "You are Alder Vale Medical, the shipper. 1 shipment. It is 08:00 on the ledger.",
  );
  expect(text).toContain("One thing needs you.");
  expect(text).toContain("To lock 235");
  expect(text).toContain("235 XLM");
  expect(text).toContain("Order 204 400 doses, Vaccine, single-dose vials to Harbor Street Clinic");
  expect(text).toContain("read from Stellar at 08:00.");
});

test("an empty board says what to do first, how others are invited, and where a carrier's trips are", () => {
  expect(show([])).toContain(
    "No shipments yet. Write an order, plan its trips, and lock each trip's money with your own key. On the plan you make one invitation link for each carrier and each stop. Each of them opens its link and accepts as its own company. Write an order or ship Order 204 in the demo",
  );
  expect(show([], { books: { shipments: [], ledger, carries: 2, next: null } })).toContain(
    "You carry 2 trips. Go to your work.",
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
    "You are Brine Line Marine. This is the shipper's board. Your own trips are on your work list. Go to your work",
  );
  const stop = show([], { books, me: { name: "Pier 9 Cold Store" }, step, list: "/arrivals" });
  expect(stop).toContain("The boxes that come to you are on your arrivals list. Go to your arrivals");
  // Before the next step is known, and when there is none.
  const alone = show([], { books, me, list });
  expect(alone).toContain("This is the shipper's board.");
  for (const text of [words(html), stop, alone])
    for (const wrong of ["No shipments yet", "Write an order", "ship Order 204"])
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
  expect(words(html)).not.toContain("Nothing needs you.");
  expect(html).toContain(
    '<a class="btn main" href="/shipments/order-204/trips/1?seat=2">Go on as Brine Line Marine</a>',
  );
  // A wallet's own shipment: the same line, and no button to act as somebody else.
  const own = show([open], { step: { ...step, press: null } });
  expect(own).toContain("Next: Brine Line Marine picks up the box by 09:35.");
  expect(own).not.toContain("Go on as");
  // What needs the shipper itself comes first, with its own button.
  const needs = show([SHIPMENT], { step });
  expect(needs).toContain("One thing needs you.");
  expect(needs).not.toContain("Go on as");
  // With no step at all the old words stand.
  expect(show([open])).toContain("Nothing needs you.");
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
