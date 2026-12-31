// What the screens of a private order show, and what they must not.
import { expect, spyOn, test } from "bun:test";
import { decodeLink, orderHash } from "@steed/sdk/shipment";
import type { Shipment } from "@steed/sdk/shipment-wire";
import * as React from "react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import Guide from "../../app/docs/page";
import { shortAddress } from "../../lib/ship/board";
import { ON } from "../../lib/ship/private/on";
import * as stopAddress from "../../lib/ship/private/stop";
import * as checks from "../../lib/ship/private/vouch";
import {
  AGAIN,
  ALL_PASSKEYS_LOST,
  BAD_REPLY,
  badReports,
  CLOSED,
  FULL,
  LINK_AGAIN,
  NOT_CHECKED,
  OLD_ORDER,
  REMOVED_KEEPS,
  SHARE,
  signsHere,
  unreadReports,
} from "../../lib/ship/private/words";
import { SEATS, SHIPMENT, START } from "../../lib/ship/sample";
import { ArrivalsView, arrivalRows } from "./arrivals";
import { BoardView } from "./board";
import { checker, useVouched, vouchedAs } from "./company";
import { ClosedHere } from "./office-parts";
import { CopyLink, type PlanProps, PlanView, planLinks, signTogether } from "./plan";
import { ARRIVED, closed, LOCKED, PLANNED, PRIVATE_TEXT } from "./private-samples";
import { Replace } from "./replace";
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
    small: SHARE.full.short,
    does: "share",
  });
  const own = { n: 9 as const, name: "Alder Vale Medical", what: "Company" };
  expect(shipmentSlip(ARRIVED, own, end, at)).toMatchObject({
    small: SHARE.full.short,
    copies: SHARE.full.way,
  });
  expect(shipmentSlip(ARRIVED, own, end, { ...at, result: true })).toMatchObject({
    small: SHARE.result.short,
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

test("the plan, a trip, a handover and a report of a closed order say what it is and lead to its trips", () => {
  const view = (shipment: Shipment, seat?: number) =>
    renderToStaticMarkup(createElement(ClosedHere, { shipment, seat }));
  const mine = view(closed(LOCKED));
  expect(words(mine)).toContain(`${CLOSED.head} ${CLOSED.shipper} ${CLOSED.open}`);
  expect(mine).toContain(`href="/shipments/${LOCKED.id}"`);
  const theirs = view(closed(LOCKED, "member"), 6);
  expect(words(theirs)).toContain(CLOSED.member);
  expect(theirs).toContain(`href="/shipments/${LOCKED.id}?seat=6"`);
  for (const secret of [...SEATS.map((s) => s.name), "Vaccine", "204", "undefined"])
    expect(mine + theirs).not.toContain(secret);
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
  const oneLink =
    "The link to share: the full link opens everything, and the reader's own browser checks the trips on Stellar.";
  const twoLinks =
    "Two links to share: the full link opens everything, and the reader's own browser checks the trips on Stellar. The result link shows the shipper's name, the goods, where they went, and whether every trip was proven sealed and cold. Its reader has to trust the shipper and Steed.";
  for (const said of [
    "What is private",
    "When you write an order, your browser locks the goods, the names, the places and your note before it sends them. Steed's server keeps the locked text and cannot read it.",
    "Public on Stellar, for everybody: the address that each company signs with, every price, every deadline, the exact times, how each trip ended, and that the trips of one order belong together.",
    "What Steed's server knows: which companies are in an order and at which place, how many trips it has, when things happen, how long the locked texts are, and that a stop filed a report. From that it can guess that a box was refused.",
    "What the people in an order see: the shipper sees everything. A carrier sees the goods, its own trip and the two stops of it. A stop sees the goods, the companies next to it and its own trips with their prices. Each of them has an invitation link, and it opens that company's part again on any device.",
    ON.result ? twoLinks : oneLink,
    "If you lose your keys: Steed cannot open an order for you. The full link can.",
    "Steed's own pages lock your text. If somebody changed those pages, they could read what you read.",
    "Copy the full link gives you a link that opens everything, and Open the shared page shows what anyone with that link can read and check.",
    "The carrier gets it after the lock.",
    "you have to write the order again, or open its full link to read it.",
    "so an outsider can see which trips belong together.",
  ])
    expect(text).toContain(said);
  // What is not switched on is not said, and nothing older claims more or less than is true.
  const made =
    "A stop can sign with an address made for that one order. Its usual address then does not appear on Stellar for it. " +
    "The shipper, the companies next to it, readers of the full link and Steed's server can see whose it is.";
  const was = { ...ON };
  try {
    for (const stops of [true, false]) {
      Object.assign(ON, { stops });
      const now = words(renderToStaticMarkup(createElement(Guide))).replaceAll("’", "'");
      expect(now.includes(made)).toBe(stops);
      expect(now.includes("an address made for")).toBe(stops);
    }
  } finally {
    Object.assign(ON, was);
  }
  for (const gone of [
    ...(ON.result ? [oneLink] : ["Two links to share", "The result link"]),
    "shipment link",
    "Copy the share link",
    "outsider can guess",
  ])
    expect(text).not.toContain(gone);
});

const planPage = (shipment: Shipment, more: Partial<PlanProps> = {}) =>
  words(
    renderToStaticMarkup(
      createElement(PlanView, {
        shipment,
        me,
        now: START,
        at: { locking: false, busy: false, online: true, done: null },
        links: {},
        onDraft: async () => true,
        onInvite: async () => {},
        onRemove: async () => {},
        onMine: async () => {},
        ...more,
      }),
    ),
  );
const invite = (slot: string, more: object = {}) => ({
  slot,
  label: "Pier 9 Cold Store",
  expiresAt: START + 100,
  acceptedBy: null,
  token: "i2.abc",
  ...more,
});
/** The planned order with the stop between trip 1 and trip 2 still empty, and its invitation. */
const waiting = (more: object = {}): Shipment => ({
  ...PLANNED,
  stops: PLANNED.stops.map((s) => (s.position === 1 ? { ...s, company: null } : s)),
  invites: [invite("stop:1", more)],
});

test("a private order's invitation link is worked out again, and the browser's own note comes first", () => {
  expect(planLinks("https://steed.test", waiting(), {})).toEqual({
    "stop:1": "https://steed.test/invite#i2.abc",
  });
  expect(planLinks("https://steed.test", waiting(), { "stop:1": "kept" })).toEqual({ "stop:1": "kept" });
  expect(planLinks("https://steed.test", waiting({ token: undefined }), {})).toEqual({});
  const links = planLinks("https://steed.test", waiting(), {});
  expect(planPage(waiting(), { links })).toContain("Waiting Cancel Copy link");
  expect(planPage(waiting(), { links })).not.toContain("The link is not in this browser any more.");
});

test("a company that is in can be sent its link again, only in a private order", () => {
  const shipment: Shipment = {
    ...PLANNED,
    invites: [invite("stop:1", { acceptedBy: { address: "x" } })],
  };
  const links = planLinks("https://steed.test", shipment, {});
  expect(planPage(shipment, { links })).toContain(LINK_AGAIN.press);
  expect(planPage(shipment)).not.toContain(LINK_AGAIN.press);
  expect(planPage(SHIPMENT)).not.toContain(LINK_AGAIN.press);
  const copied = spyOn(React, "useState").mockImplementation((() => [true, () => {}]) as never);
  try {
    const html = renderToStaticMarkup(
      createElement(CopyLink, { link: "l", name: "n", label: "p", what: LINK_AGAIN.what("Pier 9") }),
    );
    expect(words(html)).toContain(LINK_AGAIN.what("Pier 9"));
  } finally {
    copied.mockRestore();
  }
});

test("before a company is removed from a private order, the page says that it keeps what it read", () => {
  expect(planPage(PLANNED)).toContain(`Is one of them wrong? Remove it now and invite again.`);
  expect(planPage(PLANNED)).toContain(REMOVED_KEEPS);
  const { privacy: _, ...older } = PLANNED;
  expect(planPage(older as Shipment)).not.toContain(REMOVED_KEEPS);
});

test("an answer that does not check leaves its place empty and can be removed", () => {
  const shipment = waiting({ bad: true, acceptedBy: { address: "x", name: null } });
  const text = planPage(shipment);
  expect(text).toContain(BAD_REPLY);
  expect(text).not.toContain("Nobody is invited yet");
  expect(text).not.toContain("Copy link");
  const html = renderToStaticMarkup(
    createElement(PlanView, {
      shipment,
      me,
      now: START,
      at: { locking: false, busy: false, online: true, done: null },
      links: {},
      onDraft: async () => true,
      onInvite: async () => {},
      onRemove: async () => {},
    }),
  );
  expect(html).toContain('aria-label="Remove Pier 9 Cold Store from stop 2"');
  // The stop's row has the name already.
  expect(html).not.toContain('<span class="no">Pier 9 Cold Store</span>');
});

test("a company is named beside its made address only once the check said yes, and about these very values", () => {
  const usual = `C${"A".repeat(55)}`;
  const made = PLANNED.stops[1]!.company!;
  const company = { ...made, name: "Pier Nine Ltd", usual };
  const shipment: Shipment = {
    ...PLANNED,
    stops: PLANNED.stops.map((s) => (s.position === 1 ? { ...s, company } : s)),
  };
  const shown = (said?: "ok" | "bad" | "again" | "silent", asked = company) =>
    planPage(shipment, { vouched: new Map(said ? [[vouchedAs("stop:1", asked), said]] : []) });
  const ok = shown("ok");
  expect(ok).toContain(`Pier Nine Ltd ${shortAddress(usual)}`);
  expect(ok).toContain(signsHere(shortAddress(made.address)));
  expect(ok).toContain("Copy the address of Pier Nine Ltd");
  expect(ok).not.toContain(NOT_CHECKED);
  for (const [said, line] of [
    [undefined, NOT_CHECKED],
    ["bad", FULL.bad],
    ["again", FULL.again],
    ["silent", FULL.silent],
  ] as const) {
    const text = shown(said);
    // The address that signs stands there, and the company's usual one does not.
    expect(text).toContain(`Pier Nine Ltd ${shortAddress(made.address)}`);
    expect(text).toContain(line);
    expect(text).not.toContain(shortAddress(usual));
    expect(text).not.toContain("made for it.");
  }
  for (const other of [{ name: "Another" }, { usual: `C${"B".repeat(55)}` }])
    expect(shown("ok", { ...company, ...other })).toContain(NOT_CHECKED);
  expect(planPage(PLANNED)).not.toContain(NOT_CHECKED);
});

test("a shipper with a passkey reads before the lock what losing every passkey costs", () => {
  const signer = { address: `C${"A".repeat(55)}` } as NonNullable<PlanProps["me"]["signer"]>;
  const passkey = { ...me, signer };
  // While companies are still asked, and once everybody is in and the lock is next.
  for (const shipment of [waiting(), PLANNED])
    expect(planPage(shipment, { me: passkey })).toContain(ALL_PASSKEYS_LOST);
  expect(planPage(PLANNED)).not.toContain(ALL_PASSKEYS_LOST);
  const { privacy: _, ...older } = PLANNED;
  expect(planPage(older as Shipment, { me: passkey })).not.toContain(ALL_PASSKEYS_LOST);
});

test("only an older order has a logger link to hand over", () => {
  const hand = () => ({
    link: "https://steed.test/trip#logger",
    name: "Brine Line Marine",
    address: SHIPMENT.trips[0]!.carrier!.address,
    here: false,
  });
  expect(planPage(SHIPMENT, { hand: hand as never })).toContain("logger link");
  expect(planPage(LOCKED, { hand: hand as never })).not.toContain("logger link");
});

test("whether a pickup takes two devices is asked of the address each company acts with in this order", () => {
  const giver = LOCKED.trips[0]!.giver!.address;
  const carrier = LOCKED.trips[0]!.carrier!.address;
  const seats = [{ signer: { address: "usual" } }] as never;
  const asked: string[] = [];
  const spy = spyOn(stopAddress, "seatIn").mockImplementation(((_: unknown, id: string) => {
    asked.push(id);
    return { signer: { address: giver } };
  }) as never);
  try {
    const one = {
      ...PLANNED,
      trips: [{ ...PLANNED.trips[0]!, carrier: { address: giver, name: null } }],
    };
    expect(signTogether(one, seats)).toBeNull();
    expect(asked[0]).toBe(PLANNED.id);
    expect(giver).not.toBe(carrier);
  } finally {
    spy.mockRestore();
  }
});

/** A page that does nothing but ask. */
function Asks({ places }: { places: Parameters<typeof useVouched>[1] }) {
  useVouched("the ref", places);
  return null;
}

test("the check is asked about each place by itself, and its answer is kept under all that it was about", async () => {
  const company = { address: "made", name: "Pier Nine Ltd", usual: "usual" };
  const places = ["stop:1", "stop:2", "stop:3"].map((slot) => ({ slot, company }));
  const answers: Record<string, () => Promise<checks.Vouched>> = {
    "stop:1": async () => ({ kind: "ok" }),
    "stop:2": async () => ({ kind: "bad", company }),
    "stop:3": async () => Promise.reject(new Error("no answer")),
  };
  const asked = spyOn(checks, "vouch").mockImplementation((_, [place]) => answers[place!.slot]!());
  let said: ReadonlyMap<string, string> = new Map();
  const state = spyOn(React, "useState").mockImplementation((() => [
    said,
    (next: (last: typeof said) => typeof said) => {
      said = next(said);
    },
  ]) as never);
  const effect = spyOn(React, "useEffect").mockImplementation(((run: () => void) => run()) as never);
  let calls: unknown[] = [];
  try {
    renderToStaticMarkup(createElement(Asks, { places }));
    await Bun.sleep(0);
    // Read before the restore, which forgets them.
    calls = asked.mock.calls.map(([ref, of]) => [ref, of.length]);
  } finally {
    for (const spy of [asked, state, effect]) spy.mockRestore();
  }
  expect(calls).toEqual([
    ["the ref", 1],
    ["the ref", 1],
    ["the ref", 1],
  ]);
  expect([...said]).toEqual([
    [vouchedAs("stop:1", company), "ok"],
    [vouchedAs("stop:2", company), "bad"],
    // A check that broke is no answer.
    [vouchedAs("stop:3", company), "silent"],
  ]);
});

test("a made address is asked about once, and only silence again: after a while, or when the person says so", async () => {
  const company = { address: "made", name: "Pier Nine Ltd", usual: "usual" };
  // Every read of the page brings new objects.
  const at = (name = company.name) => [{ slot: "stop:1", company: { ...company, name } }];
  const as = vouchedAs("stop:1", company);
  let answer: checks.Vouched = { kind: "silent", company };
  const asked = spyOn(checks, "vouch").mockImplementation(async () => answer);
  const told: unknown[] = [];
  try {
    const check = checker((...said) => told.push(said));
    check.look("ref", at(), 0);
    check.look("ref", at(), 1000);
    await Bun.sleep(0);
    check.look("ref", at(), 2000);
    expect(asked).toHaveBeenCalledTimes(1);
    check.look("ref", at(), 60_000);
    await Bun.sleep(0);
    expect(asked).toHaveBeenCalledTimes(2);
    // The person does not wait, and the page says that it is asking.
    answer = { kind: "ok" };
    check.again("ref", at(), 61_000);
    expect(told.at(-1)).toEqual([as, undefined]);
    await Bun.sleep(0);
    expect(asked).toHaveBeenCalledTimes(3);
    expect(told.at(-1)).toEqual([as, "ok"]);
    check.again("ref", at(), 62_000);
    check.look("ref", at(), 9_000_000);
    expect(asked).toHaveBeenCalledTimes(3);
    // A company that changed is another question.
    check.look("ref", at("Another"), 9_000_000);
    expect(asked).toHaveBeenCalledTimes(4);
  } finally {
    asked.mockRestore();
  }
});

test("the company that still has the box is known by its usual address, so it is not offered as the spare", () => {
  const usual = `G${"U".repeat(55)}`;
  const spare = { n: 9, name: "Harbor Spare", address: usual, taken: undefined };
  const kept = {
    ...PLANNED.trips[0]!,
    status: "refunded" as const,
    live: false,
    pickedAt: START,
    carrier: { address: "made", usual, name: "Harbor Spare" },
  };
  const next = { ...PLANNED.trips[0]!, attempt: 1, status: "planned" as const, carrier: null };
  const panel = (before: typeof kept) =>
    renderToStaticMarkup(
      createElement(Replace, {
        shipment: { ...PLANNED, trips: [before, next] },
        trip: next,
        now: START,
        spare: spare as never,
        busy: false,
        returning: false,
        onTakeBack() {},
        onAgain: async () => true,
        onSpare() {},
      }),
    );
  expect(panel(kept)).not.toContain("Let this browser play Harbor Spare");
  expect(panel({ ...kept, carrier: { address: "made", name: "Harbor Spare" } as never })).toContain(
    "Let this browser play Harbor Spare",
  );
});
