import { expect, test } from "bun:test";
import { moneyOf, reportText } from "@steed/sdk/shipment";
import type { Company, Report, Shipment, Trip } from "@steed/sdk/shipment-wire";
import {
  boardMoney,
  boxAt,
  boxLeft,
  INVITE_SECS,
  isGivenUp,
  left,
  lockWords,
  needsYou,
  planFault,
  rowWords,
  shipmentWords,
  shortCount,
  stroops,
  totalOf,
} from "./board";
import { BOARD, DRAFT, SEATS, SHIPMENT, START } from "./sample";
import { clock, xlm } from "./words";

const at = (time: string) => Date.parse(`2027-01-15T${time}:00Z`) / 1000;
const NOW = at(BOARD.nowClock);
const X = (n: number) => String(BigInt(n) * 10_000_000n);
const who = (name: string): Company => ({
  name,
  address: SEATS.find((s) => s.name === name)?.address ?? (SEATS[1]?.address as string),
});
const shipper = who(BOARD.company);
const id = (n: number) => n.toString(16).padStart(64, "0");

// What the sample's rows leave out: each trip's three prices, its carrier and its times.
type Extra = Partial<Pick<Trip, "pickedAt" | "deliveredAt" | "closedAt">> & {
  fees: [number, number, number];
  carrier: string | null;
  by?: [string, string];
};
const A = "Brine Line Marine";
const B = "Kestrel Freight";
const C = "Swift Wing Air";
const extras: Record<string, Extra[]> = {
  "198": [
    {
      fees: [10, 50, 20],
      carrier: A,
      pickedAt: at("07:30"),
      deliveredAt: at("07:40"),
      closedAt: at("07:42"),
    },
    { fees: [15, 60, 20], carrier: B, by: ["08:20", "08:50"] },
  ],
  "201": [{ fees: [10, 40, 25], carrier: A, pickedAt: at("08:20"), deliveredAt: at("08:33") }],
  "203": [
    { fees: [9, 50, 16], carrier: A, pickedAt: at("08:21"), by: ["08:25", "08:40"] },
    { fees: [10, 40, 10], carrier: B, by: ["09:00", "09:20"] },
    { fees: [5, 30, 10], carrier: C, by: ["09:30", "09:50"] },
  ],
  "204": [
    {
      fees: [10, 50, 20],
      carrier: A,
      pickedAt: at("08:04"),
      deliveredAt: at("08:06"),
      closedAt: at("08:07"),
    },
    {
      fees: [15, 70, 30],
      carrier: B,
      pickedAt: at("08:14"),
      deliveredAt: at("08:28"),
      closedAt: at("08:30"),
    },
    { fees: [5, 25, 10], carrier: C, pickedAt: at("08:33"), by: ["08:40", "08:50"] },
  ],
  "205": [
    { fees: [10, 50, 20], carrier: A },
    { fees: [10, 40, 20], carrier: null },
  ],
  "197": [
    {
      fees: [10, 50, 20],
      carrier: A,
      pickedAt: START - 86_400,
      deliveredAt: START - 86_000,
      closedAt: START - 85_900,
    },
    {
      fees: [10, 50, 20],
      carrier: B,
      pickedAt: START - 85_000,
      deliveredAt: START - 84_000,
      closedAt: START - 83_900,
    },
  ],
};
const stopNames = ["Sorrel Biologics", "Pier 9 Cold Store", "Bayline Depot"];
function row(r: (typeof BOARD.rows)[number]): Shipment {
  const stops = Array.from({ length: r.tripCount + 1 }, (_, position) => {
    const name = position === r.tripCount ? r.deliverTo : (stopNames[position] as string);
    return { position, name, place: "", company: who(name) };
  });
  const trips = (extras[r.number] as Extra[]).map((e, n): Trip => {
    const [pickupBy, deliverBy] = e.by ? e.by.map(at) : [at("08:10"), at("08:35")];
    const status = r.states[n] as Trip["status"];
    return {
      position: n + 1,
      attempt: 0,
      live: true,
      mode: "truck",
      carrier: e.carrier ? who(e.carrier) : null,
      giver: stops[n]?.company ?? null,
      receiver: stops[n + 1]?.company ?? null,
      terms: {
        pickupFee: X(e.fees[0]),
        deliveryFee: X(e.fees[1]),
        bonus: X(e.fees[2]),
        pickupBy: status === "planned" ? 600 : (pickupBy as number),
        deliverBy: status === "planned" ? 1200 : (deliverBy as number),
        proveSecs: 300,
      },
      logger: null,
      waybillId: status === "planned" ? null : id(Number(r.number) * 10 + n),
      status,
      pickedAt: null,
      deliveredAt: null,
      closedAt: null,
      root: null,
      hashes: {},
      seenLedger: null,
      seenAt: null,
      ...Object.fromEntries(Object.entries(e).filter(([key]) => key.endsWith("At"))),
    };
  });
  const goods = [{ name: r.goods, quantity: r.quantity, unit: r.unit }];
  return {
    ...SHIPMENT,
    id: r.number,
    number: r.number,
    // Each row has its own order text. A page names an order by the number in its text.
    orderFile: JSON.stringify({
      v: 1,
      number: r.number,
      goods,
      deliverTo: r.deliverTo,
      needBy: "",
      note: "",
    }),
    me: shipper.address,
    goods,
    tripCount: r.tripCount,
    stops,
    trips,
    reports: [],
    invites:
      r.number === "205"
        ? [{ slot: "carrier:2", label: B, expiresAt: at("07:50") + INVITE_SECS, acceptedBy: null }]
        : [],
    createdAt: at("07:00"),
    updatedAt: at("08:00"),
  };
}
const report = (
  shipment: Shipment,
  position: number,
  counted: number,
  condition: "intact" | "opened",
  time: number,
): Report => {
  const trip = shipment.trips[position - 1] as Trip;
  const signer = trip.receiver as Company;
  const text = reportText({
    waybill: trip.waybillId as string,
    stop: signer.address,
    role: "receiver",
    expected: 400,
    counted,
    condition,
    note: "0".repeat(64),
    time,
  });
  return {
    id: id(time),
    waybillId: trip.waybillId as string,
    signer,
    text,
    signature: "",
    note: "",
    createdAt: time,
  };
};
const board = BOARD.rows.map(row);
const order204 = board[3] as Shipment;
order204.reports = [
  report(order204, 1, 400, "intact", at("08:06")),
  report(order204, 2, 380, "opened", at("08:28")),
];

test("the sample's rows give its attention list in order", () => {
  const needs = needsYou(board, NOW);
  expect(
    needs.map((n, i) => ({
      rank: i + 1,
      kind: n.kind as string,
      what: n.what,
      why: n.why,
      money: n.money === null ? null : xlm(n.money),
      by: n.by === null ? null : clock(n.by, NOW),
      action: n.action,
      andThen: n.andThen,
      order: n.order,
    })),
  ).toEqual(
    BOARD.attention.map(
      ({ left: _, ...rest }: { left?: string } & (typeof BOARD.attention)[number]) => rest,
    ),
  );
  // The table's own ranks, not the row's place in the list.
  expect(needs.map((n) => n.rank)).toEqual([1, 2, 3, 5, 9]);
  expect(needs.filter((n) => n.by).map((n) => left(n.by as number, NOW).words)).toEqual([
    "2 min left",
    "4 min left",
  ]);
  expect(needs[0]?.waybill).toBe(board[0]?.trips[1]?.waybillId as string);
});

test("the board's money adds up, row by row and in all", () => {
  for (const [n, r] of BOARD.rows.entries()) {
    const money = moneyOf((board[n] as Shipment).trips);
    expect([money.toLock, money.locked, money.carriers, money.back].map(xlm)).toEqual([
      r.money.toLock,
      r.money.locked,
      r.money.carriers,
      r.money.back,
    ]);
    expect(xlm(totalOf(money))).toBe(r.money.total);
  }
  const { money, back } = boardMoney(board, NOW);
  expect([money.toLock, money.locked, money.carriers, money.back].map(xlm)).toEqual([
    "150",
    "326",
    "469",
    "30",
  ]);
  expect(xlm(totalOf(money))).toBe(BOARD.totals.total);
  expect(xlm(back)).toBe(BOARD.canComeBackNow);
});

test("each row says the state of the trip in play", () => {
  expect(board.map((s) => rowWords(s, NOW).words)).toEqual([
    "Trip 2 of 2. Expired. Refund waiting.",
    "Trip 1 of 1. Signed for at 08:33. Proof due by 08:38.",
    "Trip 1 of 3. With Brine Line Marine since 08:21. Due by 08:40.",
    "Trip 3 of 3. With Swift Wing Air since 08:33. Due by 08:50.",
    "Planned. Not locked.",
    "Arrived 14 January. Every trip proven sealed and cold.",
  ]);
  expect(rowWords(board[0] as Shipment, NOW).tone).toBe("orange");
});

const change = (shipment: Shipment, position: number, to: Partial<Trip>): Shipment => ({
  ...shipment,
  trips: shipment.trips.map((t) => (t.position === position ? { ...t, ...to } : t)),
});
const kinds = (shipment: Shipment, now: number) =>
  needsYou([shipment], now).map((n) => `${n.rank} ${n.what}`);

test("a deadline counts as passed ten seconds later, for every kind of refund", () => {
  const due = at("08:38");
  const delivered = board[1] as Shipment;
  expect(kinds(delivered, due + 9)).toEqual(["2 Trip 1 has no proof yet"]);
  expect(boardMoney([delivered], due + 9).back).toBe(0n);
  // The box has arrived, so the missing proof is also a reason to check the goods.
  expect(kinds(delivered, due + 10)).toEqual([
    "1 Trip 1 filed no proof",
    "6 Not every trip is proven sealed and cold",
  ]);
  const moving = needsYou([board[2] as Shipment], at("08:41"));
  expect(moving[0]).toMatchObject({
    rank: 1,
    what: "Trip 1 was never signed for",
    action: "Return 66 XLM",
    why: "The delivery deadline was 08:40. The money is still in the contract.",
  });
});

test("a pickup is late only when the box is at the stop and the window closes", () => {
  const locked = (deliveredAt: number | null) =>
    change(change(order204, 2, { deliveredAt }), 3, { status: "open", pickedAt: null });
  // 08:28 to 08:40: a quarter of the window is three minutes.
  expect(kinds(locked(at("08:28")), at("08:36"))).toEqual([
    "5 Bayline Depot reported a problem on trip 2",
  ]);
  const need = needsYou([locked(at("08:28"))], at("08:38"))[0];
  expect(need).toMatchObject({
    rank: 4,
    what: "Nobody has picked up trip 3 yet",
    why: "The window closes at 08:40. After that 40 XLM can come back and the box stays at Bayline Depot.",
    andThen: "Replace this trip",
  });
  expect(kinds(locked(null), at("08:38")).some((k) => k.startsWith("4"))).toBe(false);
});

test("a second live offer for one trip is named, and a lock that failed too", () => {
  const old = { ...(order204.trips[2] as Trip), status: "open" as const, live: false, pickedAt: null };
  const twin = { ...order204, reports: [], trips: [...order204.trips, old] };
  expect(needsYou([twin], at("08:36"))[0]).toMatchObject({
    rank: 7,
    what: "Trip 3 has two live waybills",
    action: "Take back 40 XLM",
    waybill: old.waybillId,
  });
  const failed = {
    ...change(order204, 3, { status: "waiting", pickedAt: null }),
    reports: [],
    updatedAt: NOW - 5,
  };
  // A lock on its way is not a lock that failed.
  expect(needsYou([failed], NOW)).toEqual([]);
  expect(needsYou([failed], NOW + 40)[0]).toMatchObject({
    rank: 8,
    what: "Trip 3 is not locked",
    why: "Swift Wing Air sees no money for it.",
    action: "Lock trip 3, 40 XLM",
  });
});

test("a plan nobody locked asks once, not once a trip", () => {
  expect(needsYou([{ ...SHIPMENT, updatedAt: START }], START + 60)).toMatchObject([
    { rank: 8, what: "Nothing is locked yet", action: "Open the plan", money: 2_350_000_000n },
  ]);
  const empty = {
    ...SHIPMENT,
    stops: SHIPMENT.stops.map((s) => ({ ...s, company: null })),
    trips: SHIPMENT.trips.map((t) => ({ ...t, carrier: null })),
  };
  expect(needsYou([empty], START)).toMatchObject([
    {
      rank: 9,
      what: "Waiting for companies",
      why: "Nobody has been invited to 7 of its places yet. You lock the money when all have accepted.",
      action: "See who is missing",
    },
  ]);
  // Whoever was asked has a name here, and an invitation that ran out says that it needs a new one.
  const asked = (slots: [slot: string, label: string, expiresAt: number][], filled: string[]) => ({
    ...empty,
    invites: slots.map(([slot, label, expiresAt]) => ({ slot, label, expiresAt, acceptedBy: null })),
    stops: SHIPMENT.stops.map((s) => ({
      ...s,
      company: filled.includes(`stop:${s.position}`) ? s.company : null,
    })),
    trips: SHIPMENT.trips.map((t) => ({
      ...t,
      carrier: filled.includes(`carrier:${t.position}`) ? t.carrier : null,
    })),
  });
  const most = ["stop:0", "stop:1", "stop:3", "carrier:1", "carrier:3"];
  const day = 86_400;
  const two = asked([["carrier:2", "Marlow Haulage", START + day]], most);
  expect(needsYou([two], START)[0]?.why).toBe(
    "Marlow Haulage and Bayline Depot have not accepted yet. You lock the money when all have accepted.",
  );
  expect(needsYou([two], START + day)[0]?.why).toMatch(
    /^Marlow Haulage and Bayline Depot have not accepted yet\. The invitation for Marlow Haulage ran out at \d\d:\d\d on \d+ January\. Send a new one\. /,
  );
  expect(needsYou([asked([["stop:0", "Sorrel", START + day]], [])], START)[0]?.why).toStartWith(
    "Seven companies have not accepted yet.",
  );
});

test("no line says that every trip is proven while one of them is not there with its proof", () => {
  const now = at("08:45");
  const all = change(change(order204, 2, { status: "cold" }), 3, {
    ...{ status: "cold", deliveredAt: at("08:41"), closedAt: at("08:42") },
  });
  const says = (s: Shipment) => [
    shipmentWords(s, now),
    rowWords(s, now).words,
    needsYou([s], now).find((n) => n.kind === "unproven")?.why,
  ];
  expect(says(all)).toEqual([
    "Order 204 arrived. Every trip is proven sealed and cold.",
    "Arrived 15 January. 380 of 400 counted at Bayline Depot, opened. Every trip proven sealed and cold.",
    undefined,
  ]);
  const why = "There is no proof for trip 2 yet. Check the goods before anyone uses them.";
  const without = { ...all, trips: all.trips.filter((t) => t.position !== 2) };
  const dead = { ...all, trips: all.trips.map((t) => (t.position === 2 ? { ...t, live: false } : t)) };
  const other = "lost" as Trip["status"];
  for (const status of ["planned", "waiting", "open", "moving", other] as const) {
    const [line, row, need] = says(change(all, 2, { status }));
    expect([status, line, need]).toEqual([status, `Order 204 arrived. ${why}`, why]);
    expect(row).not.toContain("Every trip");
  }
  for (const s of [without, dead])
    expect(says(s)).toEqual([
      `Order 204 arrived. ${why}`,
      expect.stringMatching(
        /^Arrived 15 January\. (380 .+ )?Not every trip is proven sealed and cold\.$/,
      ),
      why,
    ]);
});

test("an arrived shipment with a failed trip says to check the goods, and never which check failed", () => {
  const done = change(order204, 3, { status: "cold", deliveredAt: at("08:41"), closedAt: at("08:42") });
  expect(shipmentWords(done, at("08:45"))).toBe(
    "Order 204 arrived. Trip 2 was proven opened or out of range. Check the goods before anyone uses them.",
  );
  expect(needsYou([done], at("08:45")).at(-1)?.why).toBe(
    "Trip 2 was proven opened or out of range. Check the goods before anyone uses them.",
  );
  const ended = (first: Trip["status"], second: Trip["status"]) =>
    shipmentWords(change(change(done, 1, { status: first }), 2, { status: second }), at("08:45"));
  expect(ended("warm", "warm")).toBe(
    "Order 204 arrived. Trips 1 and 2 were proven opened or out of range. Check the goods before anyone uses them.",
  );
  expect(ended("refunded", "delivered")).toBe(
    "Order 204 arrived. No proof was filed for trip 1. There is no proof for trip 2 yet. Check the goods before anyone uses them.",
  );
  expect(kinds(done, at("08:45"))).toEqual([
    "5 Bayline Depot reported a problem on trip 2",
    "6 Not every trip is proven sealed and cold",
  ]);
  expect(shipmentWords(change(done, 2, { status: "cold" }), at("08:45"))).toBe(
    "Order 204 arrived. Every trip is proven sealed and cold.",
  );
  // The clinic sees trip 3 only. One proven trip is not every trip.
  const clinic: Shipment = { ...done, role: "member", trips: done.trips.slice(2) };
  expect(shipmentWords(clinic, at("08:45"))).toBe("The box is at Harbor Street Clinic since 08:41.");
});

test("a box that was refused asks for nothing once its money is back, and is never counted from the year 1970", () => {
  const refused = {
    ...change(order204, 3, { status: "moving" }),
    reports: [
      {
        ...report(order204, 3, 0, "opened", at("08:41")),
        text: report(order204, 3, 0, "opened", at("08:41")).text.replace("opened", "refused"),
      },
    ],
  };
  expect(needsYou([refused], at("08:45"))[0]).toMatchObject({ kind: "refused", by: at("08:50") });
  // The money went back. No trip is watched any more, so the answer has no ledger time.
  const back = change(refused, 3, { status: "refunded", closedAt: at("08:51") });
  for (const now of [0, at("08:52")]) {
    const found = needsYou([back], now);
    expect(found.map((n) => n.kind)).toEqual(["again", "report"]);
    expect(found.map((n) => n.by)).toEqual([null, null]);
    expect(found.map((n) => n.why).join(" ")).not.toMatch(/can still sign|can come back/);
  }
});

test("an order that waits for a new plan says who really has its box", () => {
  const why = (shipment: Shipment) =>
    needsYou([shipment], at("08:52")).find((n) => n.kind === "again")?.why;
  const [one, two, three] = order204.trips as [Trip, Trip, Trip];
  const back = { status: "refunded", deliveredAt: null, closedAt: at("08:30") } as const;
  const none = { ...back, pickedAt: null };
  // Trip 1 was picked up and never signed for, so trip 2 went back with it. The box is with trip 1's carrier.
  const lost = {
    ...order204,
    trips: [
      { ...one, ...back },
      { ...two, ...none },
      { ...three, ...none },
    ],
  };
  const each = needsYou([lost], at("08:52")).filter((n) => n.kind === "again");
  expect(each.map((n) => n.why)).toEqual(
    Array(3).fill("Its money came back before the box arrived. Brine Line Marine still has the box."),
  );
  // It never left, and it stands where the last trip ended.
  expect(
    why({
      ...order204,
      trips: [
        { ...one, ...none },
        { ...two, ...none },
      ],
    }),
  ).toEndWith("The box is still at Sorrel Biologics.");
  expect(why({ ...order204, trips: [one, { ...two, ...none }] })).toEndWith(
    "The box is still at Pier 9 Cold Store.",
  );
  // The shipper may give up such an order. Not while money of another trip is locked.
  const asides = (s: Shipment) =>
    needsYou([s], at("08:52")).flatMap((n) => (n.kind === "again" ? [n.aside] : []));
  expect(asides(lost)).toEqual(["204/again/1.0", "204/again/2.0", "204/again/3.0"]);
  expect(isGivenUp(lost, asides(lost) as string[])).toBe(true);
  expect(isGivenUp(lost, ["204/again/1.0"])).toBe(false);
  expect(isGivenUp(order204, asides(lost) as string[])).toBe(false);
  const held = {
    ...lost,
    trips: [lost.trips[0], lost.trips[1], { ...three, status: "open", pickedAt: null }],
  };
  expect(asides(held as Shipment)).toEqual([undefined, undefined]);
});

test("a company that sees a part of an order is told of its own trips, and of no other", () => {
  const done = change(order204, 3, { status: "cold", deliveredAt: at("08:41"), closedAt: at("08:42") });
  const last: Shipment = { ...done, role: "member", trips: done.trips.slice(2) };
  expect(rowWords(last, 0)).toEqual({
    words: "Arrived 15 January. Trip 3 is proven sealed and cold.",
    tone: "outline",
  });
  // Trip 2 of this order was proven opened.
  expect(rowWords({ ...last, trips: done.trips.slice(1) }, 0)).toEqual({
    words: "Arrived 15 January. Trip 2 is not proven sealed and cold.",
    tone: "orange",
  });
  expect(rowWords({ ...last, trips: [done.trips[0], done.trips[2]] as Trip[] }, 0).words).toBe(
    "Arrived 15 January. Trips 1 and 3 are proven sealed and cold.",
  );
  expect(rowWords({ ...done, reports: [] }, 0).words).toBe(
    "Arrived 15 January. Not every trip is proven sealed and cold.",
  );
});

test("an order that arrived with goods missing says so in one line, and one that is whole says nothing", () => {
  const done = change(order204, 3, { status: "cold", deliveredAt: at("08:41"), closedAt: at("08:42") });
  const counted = (...reports: Report[]) => shortCount({ ...done, reports });
  const [middle, end] = [
    report(done, 2, 398, "intact", at("08:28")),
    report(done, 3, 398, "intact", at("08:41")),
  ];
  expect(counted()).toBeNull();
  expect(counted(middle, end)).toBe("398 of 400 counted at Harbor Street Clinic.");
  expect(counted(middle)).toBe("398 of 400 counted at Bayline Depot.");
  // The last stop has the last word, and so has its second count.
  expect(counted(middle, report(done, 3, 400, "intact", at("08:41")))).toBeNull();
  expect(counted(end, report(done, 3, 400, "opened", at("08:43")))).toBe(
    "400 of 400 counted at Harbor Street Clinic, opened.",
  );
  expect(shortCount({ ...order204, reports: [middle] })).toBeNull();
});

test("the shipment line follows the box", () => {
  expect(shipmentWords(SHIPMENT, START)).toBe("Order 204 has not started.");
  expect(shipmentWords(order204, NOW)).toBe(
    "The box is on trip 3 of 3, with Swift Wing Air since 08:33.",
  );
  expect(shipmentWords(order204, at("08:51"))).toBe(
    "The box is with Swift Wing Air since 08:33. It was never signed for.",
  );
  const resting = change(order204, 3, { status: "open", pickedAt: null });
  expect(shipmentWords(resting, NOW)).toBe("The box is at Bayline Depot since 08:28.");
  expect(boxAt(resting)?.stop?.position).toBe(2);
  // The carrier of trip 2 may not see trip 3, so its page does not say that the box still stands there.
  const carrier: Shipment = { ...order204, role: "member", trips: order204.trips.slice(1, 2) };
  expect(shipmentWords(carrier, NOW)).toBe(
    "Bayline Depot signed for the box at 08:28. It leaves there with the next carrier.",
  );
  expect(boxLeft(carrier)).toBe(true);
  // The stop between them sees both trips, and knows.
  const depot: Shipment = { ...resting, role: "member", trips: resting.trips.slice(1) };
  expect(shipmentWords(depot, NOW)).toBe("The box is at Bayline Depot since 08:28.");
  expect([boxLeft(depot), boxLeft(resting), boxLeft(order204), boxLeft(SHIPMENT)]).toEqual([
    false,
    false,
    false,
    false,
  ]);
});

test("a carrier who is also a stop on its own trip is refused before signing", () => {
  expect(planFault(SHIPMENT, START)).toBeNull();
  const words = "A carrier cannot also be the shipper or a stop on its own trip.";
  for (const side of [SHIPMENT.shipper, SHIPMENT.stops[1]?.company, SHIPMENT.stops[2]?.company])
    expect(planFault(change(SHIPMENT, 2, { carrier: side as Company }), START)).toBe(words);
  // The same company may be a stop on another trip.
  expect(
    planFault(change(SHIPMENT, 2, { carrier: SHIPMENT.stops[0]?.company as Company }), START),
  ).toBeNull();
});

test("a plan the contract would refuse is named before anybody signs", () => {
  const terms = (to: Partial<Trip["terms"]>) =>
    planFault(change(SHIPMENT, 3, { terms: { ...(DRAFT.trips[2] as Trip["terms"]), ...to } }), START);
  expect(terms({ deliverBy: 16 * 86_400 })).toBe(
    "The whole plan must end within 14 days of locking. Trip 3 ends on day 16. Lock it later, or shorten the plan.",
  );
  expect(terms({ bonus: "0" })).toContain("a price for the bonus");
  expect(terms({ deliverBy: 2459 })).toContain("one minute");
  expect(terms({ pickupBy: START - 1, deliverBy: START + 600 })).toContain("has passed");
  // A trip already on the ledger is the contract's business.
  expect(
    planFault(
      change(SHIPMENT, 3, { status: "open", terms: { ...DRAFT.trips[2], bonus: "0" } as Trip["terms"] }),
      START,
    ),
  ).toBeNull();
});

test("the lock button names its trips and its money", () => {
  const [one, two, three] = SHIPMENT.trips as [Trip, Trip, Trip];
  expect(lockWords([one, two, three], true)).toBe("Lock 235 XLM");
  expect(lockWords([three])).toBe("Lock trip 3, 40 XLM");
  expect(lockWords([two, three])).toBe("Lock trips 2 and 3, 155 XLM");
  expect(lockWords([{ ...two, attempt: 1 }])).toBe("Lock trip 2 again, 115 XLM");
});

test("typed amounts become stroops with no float in between", () => {
  expect(["15", "0.0000001", "70.5", "", "1e3", "-1", "0.00000001", "1,5"].map(stroops)).toEqual([
    150_000_000n,
    1n,
    705_000_000n,
    null,
    null,
    null,
    null,
    null,
  ]);
});

test("under two minutes the time says it is closing", () => {
  expect(left(NOW + 119, NOW)).toEqual({ words: "1 min left, closing soon", soon: true });
  expect(left(NOW + 120, NOW).soon).toBe(false);
});
