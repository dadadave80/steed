// What the screens of a private order show, and what they must not.
import { expect, test } from "bun:test";
import { decodeLink, orderHash } from "@steed/sdk/shipment";
import type { Shipment } from "@steed/sdk/shipment-wire";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import Guide from "../../app/docs/page";
import {
  AGAIN,
  badReports,
  CLOSED,
  OLD_ORDER,
  SHARE,
  unreadReports,
} from "../../lib/ship/private/words";
import { SEATS, SHIPMENT, START } from "../../lib/ship/sample";
import { ArrivalsView, arrivalRows } from "./arrivals";
import { BoardView } from "./board";
import { ARRIVED, closed, LOCKED, PLANNED, PRIVATE_TEXT } from "./private-samples";
import { keptHere } from "./seat";
import {
  ClosedOrder,
  madePlaces,
  type ShipmentProps,
  ShipmentView,
  shareLink,
  shipmentSlip,
} from "./shipment";
import { WorkView, workRows } from "./work";

const words = (html: string) =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, " ")
    .replace(/ ([.,:])/g, "$1");
const me = { n: 1 as const, name: "Alder Vale Medical", what: "Medicine distributor" };
const page = (shipment: Shipment, more: Partial<ShipmentProps> = {}) =>
  renderToStaticMarkup(
    createElement(ShipmentView, {
      shipment,
      me,
      now: START,
      mine: [],
      link: shareLink(shipment, "https://steed.test"),
      ...more,
    }),
  );

test("a private order's link says that its words are locked, and an older one's does not", () => {
  const link = shareLink(LOCKED, "https://steed.test");
  expect(link).toContain(`/shipment/${LOCKED.shipmentId}#s3.`);
  const read = decodeLink(new URL(link ?? "").hash);
  expect(read).toMatchObject({
    private: true,
    key: LOCKED.key,
    orderHash: orderHash(new TextEncoder().encode(PRIVATE_TEXT)),
  });
  const { privacy: _, ...older } = LOCKED;
  expect(shareLink(older as Shipment, "")).toContain("#s1.");
});

test("the shipper of a private order shares the full link, and says who may get it", () => {
  const html = page(LOCKED);
  const text = words(html);
  for (const said of [SHARE.full.label, SHARE.full.what, SHARE.full.press, SHARE.both])
    expect(text).toContain(said);
  expect(text).not.toContain("Anyone with this link sees every trip");
  expect(text).not.toContain(SHARE.result.what);
  expect(text).not.toContain(OLD_ORDER);
  expect(words(page(PLANNED))).toContain("There is a link once the first trip is locked.");
  expect(words(page(PLANNED))).not.toContain(SHARE.full.what);
});

test("where the result link is on, it stands under the full link with its own words", () => {
  const resultShare = { onPress() {} };
  const text = words(page(LOCKED, { resultShare }));
  for (const said of [SHARE.result.label, SHARE.result.what, SHARE.result.press])
    expect(text).toContain(said);
  expect(text.indexOf(SHARE.full.what)).toBeLessThan(text.indexOf(SHARE.result.what));
  expect(text.indexOf(SHARE.result.what)).toBeLessThan(text.indexOf(SHARE.both));
  const made = page(LOCKED, { resultShare: { ...resultShare, link: "https://steed.test/result#r1.x" } });
  expect(made).toContain('value="https://steed.test/result#r1.x"');
});

test("an older order keeps its own words and says that the server can read it", () => {
  const html = words(page(SHIPMENT));
  expect(html).toContain("Anyone with this link sees every trip, every price and the order.");
  expect(html).toContain(OLD_ORDER);
  expect(html).not.toContain(SHARE.full.what);
});

test("the end of a private order offers the link that fits who is there", () => {
  const at = { returning: false, online: true, done: null };
  const end = START + 1000;
  expect(shipmentSlip(ARRIVED, me, end, at)).toMatchObject({
    action: SHARE.full.press,
    small: SHARE.full.what,
    does: "share",
  });
  const own = { n: 9 as const, name: "Alder Vale Medical", what: "Company" };
  expect(shipmentSlip(ARRIVED, own, end, at)).toMatchObject({
    small: SHARE.full.what,
    copies: SHARE.full.way,
  });
  expect(shipmentSlip(ARRIVED, own, end, { ...at, result: true })).toMatchObject({
    small: SHARE.result.what,
    copies: SHARE.result.way,
  });
});

test("reports that do not check are counted under the counts, and then nobody has not counted", () => {
  const text = words(
    page({ ...LOCKED, badReports: [{ position: 2, count: 1, unread: 2 }], reports: [] }),
  );
  expect(text).toContain(badReports(2, 1));
  expect(text).toContain(unreadReports(2, 2));
  expect(text).not.toContain("No stop has counted yet.");
  expect(words(page(LOCKED))).toContain("No stop has counted yet.");
});

test("an order that cannot be opened shows its money and nothing of its words", () => {
  const view = (shipment: Shipment, now: number) =>
    renderToStaticMarkup(createElement(ClosedOrder, { shipment, now, onBack() {} }));
  const early = view(closed(LOCKED), START + 60);
  expect(words(early)).toContain(CLOSED.head);
  expect(words(early)).toContain(CLOSED.shipper);
  expect(words(early)).toContain("Trip 1.");
  expect(words(early)).toContain("Trip 3.");
  expect(early).not.toContain("<button");
  expect(early).not.toContain("<a ");
  const all = [...SEATS.map((s) => s.name), ...SHIPMENT.stops.map((s) => s.place), "Vaccine", "204"];
  for (const secret of all) expect(early).not.toContain(secret);
  // After the first pickup deadline the money of trip 1 can be taken back, and nothing else.
  const late = view(closed(LOCKED), START + 700);
  expect(words(late)).toContain("Take back 80 XLM");
  expect(late.match(/<button/g)).toHaveLength(1);
  expect(words(view(closed(LOCKED, "member"), START))).toContain(CLOSED.member);
});

test("a stop signs for its address again only while a trip of it waits, with a passkey, and only for itself", () => {
  const company = {
    address: "GDFJHLAXAUMHA4OWPOB4P7YO72AQR2HMIUYFOXLXE2DZGM633K7HZDQP",
    name: null,
    usual: `C${"A".repeat(55)}`,
  };
  const mine = {
    ...LOCKED,
    role: "member" as const,
    me: company.address,
    stops: LOCKED.stops.map((s) => (s.position === 1 ? { ...s, company } : s)),
  };
  expect(madePlaces(mine)).toEqual([{ slot: "stop:1", company }]);
  expect(madePlaces({ ...mine, me: "somebody else" })).toEqual([]);
  expect(madePlaces({ ...mine, trips: ARRIVED.trips })).toEqual([]);
  const key = { ...company, usual: company.address };
  expect(
    madePlaces({
      ...mine,
      stops: mine.stops.map((s) => (s.position === 1 ? { ...s, company: key } : s)),
    }),
  ).toEqual([]);
  const html = words(page(mine, { again: { busy: false, onPress() {} } }));
  expect(html).toContain(AGAIN.why);
  expect(html).toContain(AGAIN.press);
  expect(words(page(mine))).not.toContain(AGAIN.press);
});

const boardPage = (shipments: Shipment[], at = START) =>
  renderToStaticMarkup(
    createElement(BoardView, {
      books: {
        shipments,
        ledger: { stale: false, reason: null, ledger: 1, at },
        carries: 0,
        next: null,
      },
      me: { name: "Alder Vale Medical" },
      busy: [],
      said: {},
      onReturn() {},
    }),
  );

test("a list gives a closed order one row: what it is, its date and its state, and no word of its own", () => {
  const html = boardPage([closed(LOCKED)]);
  const text = words(html);
  expect(text).toContain(`${CLOSED.head} 15 January Trip 1 of 3.`);
  for (const secret of ["Vaccine", "vaccine", "Harbor", "Order 204", "to undefined", "Order ."])
    expect(text).not.toContain(secret);
  // Nothing draws a map of an order that has no places.
  expect(html).not.toContain('class="art"');
  // Money whose deadline passed is still offered back, and nothing that needs the order's words.
  const late = words(boardPage([closed(LOCKED)], START + 700));
  expect(late).toContain("Nobody picked up trip 1.");
  expect(late).toContain("Return 80 XLM");
  expect(late).not.toContain("Replace the carrier");
  expect(late).not.toContain("Order .");
});

test("beside a closed order, an open one keeps its row and is the one drawn", () => {
  const html = boardPage([closed(LOCKED), { ...LOCKED, id: `p${"5d".repeat(16)}` }]);
  expect(words(html)).toContain("Order 204");
  expect(words(html)).toContain(CLOSED.head);
  expect(html).toContain('class="art"');
});

test("a carrier's and a stop's lists read the address the answer was made for, in each order its own", () => {
  const carrier = LOCKED.trips[0]!.carrier!.address;
  const stop = LOCKED.trips[0]!.receiver!.address;
  const as = (me: string) => ({ ...LOCKED, role: "member" as const, me });
  expect(workRows([as(carrier)], 2).map((row) => row.title)).toEqual(["Trip 1 of 3"]);
  expect(workRows([as("somebody else")], 2)).toEqual([]);
  expect(arrivalRows([as(stop)], 6).length).toBeGreaterThan(0);
  expect(arrivalRows([as("somebody else")], 6)).toEqual([]);
});

test("their lists give a closed order one row too, with no goods and no name", () => {
  const as = (me: string) => ({ ...closed(LOCKED, "member"), me });
  const work = words(
    renderToStaticMarkup(
      createElement(WorkView, { shipments: [as(LOCKED.trips[0]!.carrier!.address)], seat: 2 }),
    ),
  );
  const arrivals = words(
    renderToStaticMarkup(
      createElement(ArrivalsView, { shipments: [as(LOCKED.trips[0]!.receiver!.address)], seat: 6 }),
    ),
  );
  for (const text of [work, arrivals]) {
    expect(text).toContain(CLOSED.head);
    expect(text).toContain("15 January");
    expect(text).toContain("Trip 1 of 3. Locked. Pick up by 08:10.");
    expect(text).toContain(CLOSED.open);
    for (const secret of ["Vaccine", "vaccine", "Harbor", "Sorrel", "Order 204", "the next stop"])
      expect(text).not.toContain(secret);
  }
  // A company with no trip in it gets no row.
  expect(workRows([as("somebody else")], 2)).toEqual([]);
  expect(arrivalRows([as("somebody else")], 6)).toEqual([]);
});

test("the menu's sign-out stops at the company's own window when this browser keeps an order of it", () => {
  const mine = "CAAA";
  const none = { names: {}, written: {}, taken: {}, named: [] };
  expect(keptHere(mine, none)).toBe(false);
  const written = { [`p${"1".repeat(32)}`]: { company: mine } } as never;
  expect(keptHere(mine, { ...none, written })).toBe(true);
  const taken = { [`p${"2".repeat(32)}`]: [{ company: mine }] } as never;
  expect(keptHere(mine, { ...none, taken })).toBe(true);
  expect(keptHere("GBBB", { ...none, written, taken })).toBe(false);
});

test("the guide says what is private and what is public, in the words of the spec", () => {
  const html = renderToStaticMarkup(createElement(Guide));
  expect(html).toContain('<section id="private">');
  expect(html).toContain('href="#private"');
  const text = words(html).replaceAll("’", "'");
  for (const said of [
    "What is private",
    "When you write an order, your browser locks the goods, the names, the places and your note before it sends them. Steed's server keeps the locked text and cannot read it.",
    "Public on Stellar, for everybody: the address that each company signs with, every price, every deadline, the exact times, how each trip ended, and that the trips of one order belong together.",
    "What Steed's server knows: which companies are in an order and at which place, how many trips it has, when things happen, how long the locked texts are, and that a stop filed a report. From that it can guess that a box was refused.",
    "What the people in an order see: the shipper sees everything. A carrier sees the goods, its own trip and the two stops of it. A stop sees the goods, the companies next to it and its own trips with their prices. Each of them has an invitation link, and it opens that company's part again on any device.",
    "The link to share: the full link opens everything, and the reader's own browser checks the trips on Stellar.",
    "If you lose your keys: Steed cannot open an order for you. The full link can.",
    "Steed's own pages lock your text. If somebody changed those pages, they could read what you read.",
    "Copy the full link gives you a link that opens everything, and Open the shared page shows what anyone with that link can read and check.",
    "The carrier gets it after the lock.",
    "you have to write the order again, or open its full link to read it.",
    "so an outsider can see which trips belong together.",
  ])
    expect(text).toContain(said);
  // What is not switched on is not said, and nothing older claims more or less than is true.
  for (const gone of [
    "A stop can sign with an address made for that one order.",
    "Two links to share",
    "The result link",
    "shipment link",
    "Copy the share link",
    "outsider can guess",
  ])
    expect(text).not.toContain(gone);
});
