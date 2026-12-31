import { expect, test } from "bun:test";
import type { Shipment } from "@steed/sdk/shipment-wire";
import { createElement } from "react";
import { renderToStaticMarkup as render } from "react-dom/server";
import { fakePlay, fakeWorld } from "../../lib/ship/fake";
import { SEATS, SHIPMENT } from "../../lib/ship/sample";
import { ShipFault } from "../../lib/ship/types";
import {
  allShipments,
  called,
  Fault,
  NoCompany,
  newestOnly,
  pace,
  reportHref,
  reportQuery,
  type Session,
  Standing,
  screenOf,
  single,
  tripFor,
  tripsNow,
  whoYouAre,
} from "./company";

async function session(seat: number): Promise<Session> {
  const made = await fakeWorld(() => 1800000000);
  await fakePlay(made, made.id).ready;
  return {
    seats: made.seats,
    me: made.seats[seat - 1]!,
    api: (s) => made.api.as(s.signer.address),
    chain: made.chain,
    waybillId: made.chain.waybillId,
    own: () => ({}),
    preview: (token) => made.api.as("").preview(token),
    join: async () => made.seats[0]!,
    close() {},
    signOut: async () => {},
  };
}
const [hub, depot] = [6, 7] as const;
const acts = async (seat: number, search: string) =>
  (await tripFor(await session(seat), "fake-1", 2, reportQuery(search).roles)).seat.n;

test("a report is signed by the role in the link, and without one by the company in the seat", async () => {
  // Trip 2 runs from the hub to the depot, and this browser holds both.
  expect(await acts(hub, "")).toBe(hub);
  expect(await acts(depot, "")).toBe(depot);
  expect(await acts(hub, "?as=receiver")).toBe(depot);
  expect(await acts(depot, "?refused&as=receiver")).toBe(depot);
  expect(await acts(depot, "?as=giver")).toBe(hub);
  expect(await acts(hub, "?as=giver")).toBe(hub);
});

test("the company that was on the trip is asked first the next time", async () => {
  const held = await session(1);
  const asked: number[] = [];
  const watched: Session = {
    ...held,
    api: (seat) => {
      asked.push(seat.n);
      return held.api(seat);
    },
  };
  const found = await tripFor(watched, "fake-1", 3, ["receiver"]);
  expect(found.seat.n).toBe(8);
  expect(asked.length).toBeGreaterThan(1);
  asked.length = 0;
  await tripFor(watched, "fake-1", 3, ["receiver"], found.seat);
  expect(asked).toEqual([8]);
});

test("a seat found with an address made for the order stands for its company, which is not asked twice", async () => {
  const held = await session(1);
  const asked: number[] = [];
  const watched: Session = {
    ...held,
    api: (seat) => {
      asked.push(seat.n);
      return held.api(seat);
    },
  };
  const found = await tripFor(watched, "fake-1", 3, ["receiver"]);
  asked.length = 0;
  // The same company as it signs in this order: another object, with the company behind it.
  const made = { ...found.seat, usual: found.seat };
  await tripFor(watched, "fake-1", 3, ["receiver"], made);
  expect(asked).toEqual([8]);
  // Where nothing is found, every company is asked once, and that one is not asked a second time.
  asked.length = 0;
  await tripFor(watched, "fake-1", 9, ["receiver"], made).catch(() => {});
  expect(asked.filter((n) => n === 8)).toEqual([8]);
});

test("a stop whose device cannot open the order is told so, also where it signs with an address made for the order", async () => {
  const held = await session(depot);
  const closed = (privacy: Shipment["privacy"], me: string): Session => ({
    ...held,
    seats: [held.me!],
    api: (seat) => ({
      ...held.api(seat),
      get: async (id) => {
        const shipment = await held.api(seat).get(id);
        // On Stellar the stop has an address that this browser does not know.
        const trips = shipment.trips.map((t) => ({ ...t, receiver: { address: "GMADE", name: null } }));
        return { ...shipment, privacy, me, trips };
      },
    }),
  });
  const found = await tripFor(closed("closed", "GMADE"), "fake-1", 2, ["receiver"]);
  expect(found).toMatchObject({ seat: { n: depot }, shipment: { privacy: "closed" } });
  // Another company's stop stays closed to it, and an order that opened believes only what this browser keeps.
  for (const session of [closed("closed", "GOTHER"), closed("open", "GMADE")])
    expect(await tripFor(session, "fake-1", 2, ["receiver"]).catch((e: ShipFault) => e.status)).toBe(
      404,
    );
});

test("an answer about another shipment is not read, on a page or in a list", async () => {
  const held = await session(depot);
  // The server answers for one shipment and calls it another.
  const lying: Session = {
    ...held,
    api: (seat) => ({
      ...held.api(seat),
      get: async (id) => ({ ...(await held.api(seat).get(id)), id: "fake-2" }),
    }),
  };
  const words = "This answer was about another shipment. Nothing is shown.";
  for (const read of [
    tripFor(lying, "fake-1", 2, ["receiver"]),
    allShipments(lying.api(lying.me!)),
  ] as Promise<unknown>[]) {
    const error = await read.catch((e: unknown) => e);
    expect(error).toMatchObject({ status: 409, code: "OTHER_SHIPMENT", message: words });
    expect(render(createElement(Fault, { fault: error, name: "you", onRetry() {} }))).toContain(words);
  }
});

test("with no company the page asks for a sign-in, or says why it cannot tell", async () => {
  const nobody: Session = { ...(await session(1)), seats: [], me: null };
  const said = (s: Session) => tripFor(s, "fake-1", 1, ["receiver"]).catch((e: ShipFault) => e.status);
  expect(await said(nobody)).toBe(401);
  expect(await said({ ...nobody, fault: new ShipFault(0, "NO_ANSWER", "") })).toBe(0);
  const page = (s: Session | null) => render(createElement(NoCompany, { session: s }));
  expect(page(nobody)).toContain("Sign in to see this.");
  expect(page({ ...nobody, fault: new ShipFault(0, "NO_ANSWER", "") })).toContain(
    "Steed is not answering.",
  );
  expect(page(null)).toContain("Try again");
  // A company that acted last and is signed in no longer is told so, with the way to sign in again over this page.
  const ended = page({
    ...nobody,
    fault: new ShipFault(401, "SIGN_IN_ENDED", "Your sign-in ran out after an hour."),
  });
  expect(ended).toContain("Your sign-in ran out after an hour.");
  expect(ended).toMatch(/<button[^>]*aria-haspopup="dialog"[^>]*>Sign in<\/button>/);
  expect(ended).not.toContain("Sign in to see this.");
});

test("the seat menu opens each company's own screen, and the address names it", () => {
  const demo = (n: number) => ({ n: n as 1, name: SEATS[n - 1]?.name as string });
  expect([1, 2, 6, 9].map((n) => screenOf(demo(n)))).toEqual([
    "/board?seat=1",
    "/work?seat=2",
    "/arrivals?seat=6",
    "/work?seat=9",
  ]);
  // A person's own company starts on its board.
  expect(screenOf({ n: 9, name: "Delta Pharma" })).toBe("/board?seat=9");
});

test("the desk shows what the page has just read over an older play", () => {
  const moving = SHIPMENT.trips.map((t) => ({ ...t, status: "moving" as const }));
  const page = { ...SHIPMENT, trips: [{ ...moving[1]!, status: "delivered" as const }] };
  const states = (id: string) => tripsNow({ ...SHIPMENT, id, trips: moving }, page).map((t) => t.status);
  expect(states(SHIPMENT.id)).toEqual(["moving", "delivered", "moving"]);
  expect(states("another")).toEqual(["delivered"]);
});

test("a company that gave no name is called by its short address", () => {
  const address = `GABC${"D".repeat(48)}WXYZ`;
  expect(called({ address, name: null }, "the carrier")).toBe("GABC…WXYZ");
  expect(called({ address, name: "Swift" }, "the carrier")).toBe("Swift");
  expect(called(null, "the carrier")).toBe("the carrier");
});

test("the links to a report carry the role", () => {
  expect(reportHref("a", 2, "receiver")).toBe("/shipments/a/trips/2/report?as=receiver");
  expect(reportHref("a", 2, "receiver", true)).toBe("/shipments/a/trips/2/report?refused&as=receiver");
  expect(reportQuery("?refused&as=receiver")).toEqual({ roles: ["receiver"], refused: true });
  expect(reportQuery("?as=shipper")).toEqual({ roles: ["receiver", "giver"], refused: false });
});

test("two presses in one tick send once", async () => {
  const once = single();
  let sent = 0;
  const send = async () => {
    await Promise.resolve();
    sent++;
  };
  await Promise.all([once(send), once(send)]);
  expect(sent).toBe(1);
  // A send that failed does not hold the button.
  await once(() => Promise.reject(Error("x"))).catch(() => {});
  await once(send);
  expect(sent).toBe(2);
});

test("a page that is offline, or behind a slow Stellar, says what it is showing", () => {
  const ledger = { at: 1800000000, stale: true, reason: null, ledger: 1 };
  const said = (online: boolean, stale: boolean) =>
    render(createElement(Standing, { online, ledger: { ...ledger, stale } }));
  expect(said(true, true)).toContain("Stellar is slow to answer. This is what we saw at 08:00.");
  expect(said(false, true)).toContain(
    "You are offline. Nothing is sent while you are. This is what the page had at 08:00.",
  );
  expect(said(false, true)).not.toContain("slow");
  expect(said(true, false)).toBe("");
});

test("with no ledger time the page names none", () => {
  const ledger = { at: null, stale: true, reason: null, ledger: null };
  const said = (online: boolean) => render(createElement(Standing, { online, ledger }));
  expect(said(true)).toBe('<p class="stale">Stellar is slow to answer.</p>');
  expect(said(false)).toBe('<p class="stale">You are offline. Nothing is sent while you are.</p>');
});

test("an older read that ends after a newer one is dropped", () => {
  const reads = newestOnly();
  const [first, second] = [reads.ask(), reads.ask()];
  expect(second()).toBeTrue();
  expect(first()).toBeFalse();
  const third = reads.ask();
  reads.drop();
  expect(third()).toBeFalse();
  // A read slower than the timer still shows, as long as nothing newer has.
  const [slow] = [reads.ask(), reads.ask()];
  expect(slow()).toBeTrue();
});

test("a long list is read less often", () => {
  expect(pace(undefined)).toBe(10_000);
  expect(pace(Array(3))).toBe(10_000);
  expect(pace(Array(50))).toBe(50_000);
});

test("a person's own company is told its part in the trip, and a company of the demo its trade", async () => {
  const seat = (await session(hub)).me!;
  const own = { ...seat, n: 9 as const, name: "North Pier Foods", what: "Company with a passkey" };
  const me = { address: seat.signer.address, name: own.name };
  expect(whoYouAre(own, { receiver: me, giver: null })).toBe("You are North Pier Foods, the receiver.");
  expect(whoYouAre(own, { receiver: null, giver: me })).toBe(
    "You are North Pier Foods, the stop that hands the box on.",
  );
  // It was on the trip once and is on it no longer.
  expect(whoYouAre(own, { receiver: null, giver: null })).toBe(
    "You are North Pier Foods, the company with a passkey.",
  );
  expect(whoYouAre(seat, { receiver: me, giver: null })).toBe(
    `You are ${seat.name}, the ${seat.what.toLowerCase()}.`,
  );
});
