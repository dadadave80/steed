// Who holds a place on the plan: taking a wrong company off it, and when that is too late.
import { expect, test } from "bun:test";
import type { Shipment, Trip } from "@steed/sdk/shipment-wire";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { type Held, notesOf, sealedOf } from "../../lib/ship/agreed";
import { liveTrips, removable } from "../../lib/ship/board";
import { fakeWorld } from "../../lib/ship/fake";
import { type Lock, lockTrips } from "../../lib/ship/lock";
import { type Office, takeBack, takeOff } from "../../lib/ship/office";
import { START } from "../../lib/ship/sample";
import type { Seat } from "../../lib/ship/types";
import { type PlanProps, PlanView } from "./plan";

const text = (html: string) =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/\s+/g, " ")
    .replace(/ ([.,?])/g, "$1");
const show = (shipment: Shipment, more: Partial<PlanProps> = {}) =>
  renderToStaticMarkup(
    createElement(PlanView, {
      shipment,
      me: { n: 1, name: "Alder Vale Medical" },
      now: START,
      at: { locking: false, busy: false, online: true, done: null },
      links: {},
      onDraft: async () => true,
      onInvite: async () => {},
      onRemove: async () => {},
      ...more,
    }),
  );
/** What each button that takes a company or an invitation off the plan says to somebody who cannot see it. */
const offs = (html: string) =>
  [...html.matchAll(/<button[^>]*aria-label="((?:Remove|Cancel) [^"]+)"[^>]*>(Remove|Cancel)</g)].map(
    (found) => found[1],
  );
async function world() {
  const w = await fakeWorld(() => START);
  const me = w.seats[0] as Seat;
  const api = w.api.as(me.signer.address);
  const read = () => api.get(w.id);
  const office: Office = {
    me,
    seats: w.seats,
    spare: null,
    api,
    chain: w.chain,
    secrets: () => w.kept.shipment(w.id) as Held,
    held: (id) => w.kept.shipment(id),
    signed: notesOf(w.kept),
    sealed: sealedOf(w.kept),
  };
  const off = async (slot: string) => takeOff(office, w.id, await read(), slot);
  return {
    w,
    office,
    api,
    read,
    off,
    lock: async () => (await lockTrips(office, w.id, await read())) as Lock,
  };
}
const said = (work: Promise<unknown>) =>
  work.then(
    () => "",
    (fault: Error) => fault.message,
  );
const live = (shipment: Shipment, n: number) =>
  liveTrips(shipment.trips).find((t) => t.position === n) as Trip;

test("a wrong company is taken off before the lock, and the next one is invited to its place", async () => {
  const { w, api, read, off } = await world();
  const before = show({ ...(await read()), shipmentId: null });
  expect(offs(before)).toEqual([
    "Remove Sorrel Biologics from stop 1",
    "Remove Brine Line Marine from trip 1",
    "Remove Pier 9 Cold Store from stop 2",
    "Remove Kestrel Freight from trip 2",
    "Remove Bayline Depot from stop 3",
    "Remove Swift Wing Air from trip 3",
    "Remove Harbor Street Clinic from stop 4",
  ]);
  expect(text(before)).toContain(
    "Is one of them wrong? Remove it now and invite again. After the lock you cannot.",
  );
  expect(text(before)).not.toContain("the plan is sealed");
  // A press on Lock seals the plan, also when nothing was sent after it. Its two ends stay from then on.
  const sealed = show(await read());
  expect(offs(sealed)).toEqual(offs(before).slice(1, -1));
  expect(text(sealed)).toContain(
    "The first and the last stop cannot change, because the plan is sealed.",
  );
  expect(await off("carrier:2")).toBe("Kestrel Freight is off this plan. Invite a company for trip 2.");
  expect(live(await read(), 2).carrier).toBeNull();
  expect(await off("stop:1")).toBe("Pier 9 Cold Store is off this plan. Invite a company for stop 2.");
  // A place is empty again, so there is an invitation to make. An open one can be cancelled.
  const [invite] = await api.invite(w.id, [{ slot: "carrier:2", label: "Marlow Haulage" }]);
  expect(offs(show(await read()))).toContain("Cancel the invitation for Marlow Haulage");
  expect(await off("carrier:2")).toBe(
    "The invitation for Marlow Haulage is cancelled. Its link opens nothing now.",
  );
  const ninth = w.api.as((w.seats[8] as Seat).signer.address);
  expect(await said(ninth.accept(invite?.token as string))).not.toBe("");
  const [other] = await api.invite(w.id, [{ slot: "carrier:2", label: "Marlow Haulage" }]);
  await ninth.accept(other?.token as string);
  expect(live(await read(), 2).carrier?.name).toBe("Marlow Haulage");
});

test("after the lock nobody is taken off, and the page says what to do instead", async () => {
  const { office, w, read, off, lock } = await world();
  const stale = await read();
  await lock();
  const locked = await read();
  expect(offs(show(locked))).toEqual([]);
  expect(text(show(locked))).toContain(
    "It is too late to remove a company from a locked trip. Take back the trip's money before the pickup to change its carrier.",
  );
  for (const slot of ["carrier:1", "stop:0", "stop:1", "stop:3"])
    expect(removable(locked, slot)).toBe(false);
  // A page that was opened before the lock may still show the button. The server refuses, and nothing changes.
  const late =
    "It is too late to remove Kestrel Freight. Its trip is locked, or its lock is on its way. Nothing changed.";
  expect(await said(takeOff(office, w.id, stale, "carrier:2"))).toBe(late);
  expect((await read()).trips).toEqual(locked.trips);
  // The ledger has given trip 2's money back. Its plan is made again in its own form, not by emptying the place.
  await takeBack(office, w.id, locked, live(locked, 2));
  expect(removable(await read(), "carrier:2")).toBe(false);
  expect(await said(off("stop:1"))).toContain("It is too late to remove Pier 9 Cold Store.");
});

test("a lock on its way counts as locked, and a sealed plan keeps its two ends", async () => {
  const { read } = await world();
  const plan = await read();
  const with2 = (change: Partial<Trip>): Shipment => ({
    ...plan,
    shipmentId: "ab".repeat(32),
    trips: plan.trips.map((t) => (t.position === 2 ? { ...t, ...change } : t)),
  });
  const waiting = with2({ status: "waiting", waybillId: "cd".repeat(32) });
  const free = ["stop:0", "stop:1", "stop:2", "stop:3", "carrier:1", "carrier:2", "carrier:3"].filter(
    (slot) => removable(waiting, slot),
  );
  expect(free).toEqual(["carrier:1", "carrier:3"]);
  expect(removable(with2({ status: "refunded", waybillId: "cd".repeat(32) }), "stop:1")).toBe(true);
  // An empty place has nobody to take off.
  expect(removable(with2({ carrier: null }), "carrier:2")).toBe(false);
});

test("a browser that did not write the order takes nobody off", async () => {
  const { read } = await world();
  const html = show(await read(), { elsewhere: true });
  expect(offs(html)).toEqual([]);
  expect(text(html)).not.toContain("Remove it now");
});
