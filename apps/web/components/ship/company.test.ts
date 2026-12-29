import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup as render } from "react-dom/server";
import { fakePlay, fakeWorld } from "../../lib/ship/fake";
import {
  newestOnly,
  pace,
  reportHref,
  reportQuery,
  type Session,
  Standing,
  single,
  tripFor,
} from "./company";

async function session(seat: number): Promise<Session> {
  const made = await fakeWorld(() => 1800000000);
  await fakePlay(made, made.id).ready;
  return {
    seats: made.seats,
    me: made.seats[seat - 1]!,
    api: (s) => made.api.as(s.signer.address),
    time: () => made.chain.time(),
    preview: (token) => made.api.as("").preview(token),
    join: async () => made.seats[0]!,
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
