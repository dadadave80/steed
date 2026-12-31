// A draft that is deleted, and an order that starts as a copy of another one.
import { expect, test } from "bun:test";
import type { Shipment } from "@steed/sdk/shipment-wire";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { type Held, readOrder } from "../../lib/ship/agreed";
import { isClock, planFault } from "../../lib/ship/board";
import { fakePlay, fakeWorld } from "../../lib/ship/fake";
import { deleteDraft } from "../../lib/ship/office";
import { memoryShelf } from "../../lib/ship/private/fake-wire";
import { SHIPMENT, START } from "../../lib/ship/sample";
import type { Seat } from "../../lib/ship/types";
import { copyOf, OrderView, readTyped, saveOrder } from "./order";
import { KEEPS, PlanEnds, type PlanProps, PlanView } from "./plan";

const DAY = 86_400;
const text = (html: string) =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/\s+/g, " ")
    .replace(/ ([.,?])/g, "$1");
const today = (START - DAY) * 1000;
const plan = (shipment: Shipment, more: Partial<PlanProps> = {}) =>
  renderToStaticMarkup(
    createElement(PlanView, {
      shipment,
      me: { n: 1, name: "Alder Vale Medical" },
      now: START,
      at: { locking: false, busy: false, online: true, done: null },
      links: {},
      onDraft: async () => true,
      onInvite: async () => {},
      onDelete: async () => {},
      ...more,
    }),
  );
async function shipper(number = "310") {
  const shelf = memoryShelf();
  const w = await fakeWorld(() => START, {}, undefined, { shelf });
  const api = w.api.as((w.seats[0] as Seat).signer.address);
  const copy = copyOf(SHIPMENT, undefined, today);
  const read = readTyped({ ...copy.typed, number }, today, false, copy.route);
  if ("faults" in read) throw Error(JSON.stringify(read.faults));
  return { w, api, copy, shelf, draft: read.draft };
}

test("a copy carries the goods, the stops and the prices, and no company, key, number or old deadline", async () => {
  const { w, api, copy, shelf, draft } = await shipper();
  expect(copy.typed).toEqual({
    number: "",
    goods: [{ name: "Vaccine, single-dose vials", quantity: "400", unit: "doses" }],
    to: "Harbor Street Clinic",
    town: "North point",
    needBy: "2027-01-15T09:00",
    note: "Keep between 2 and 8 °C.",
  });
  // A copy without its own number is not saved.
  const bare = readTyped(copy.typed, today, false, copy.route);
  expect("faults" in bare && bare.faults).toEqual({ number: "Give the order a number." });
  expect(draft.stops).toEqual(SHIPMENT.stops.map(({ name, place }) => ({ name, place })));
  expect(draft.trips.map((t) => [t.pickupFee, t.deliveryFee, t.bonus, t.mode])).toEqual(
    SHIPMENT.trips.map(({ terms: t, mode }) => [t.pickupFee, t.deliveryFee, t.bonus, mode]),
  );
  expect(readOrder(draft.orderFile)?.number).toBe("310");
  const old = w.kept.shipment(w.id) as Held;
  const id = await saveOrder({ api, held: shelf.held }, draft, "copy");
  expect(id).not.toBe(w.id);
  const copied = await api.get(id);
  expect(copied).toMatchObject({ shipmentId: null, tripCount: 3 });
  expect(copied.stops.map((s) => s.company)).toEqual([null, null, null, null]);
  expect(copied.trips.map((t) => t.carrier)).toEqual([null, null, null]);
  // What this browser keeps for the copy is its own, and nothing that was sent holds the old order's key.
  const own = shelf.held(id) as Held;
  expect([own.key === old.key, own.box === old.box]).toEqual([false, false]);
  expect(JSON.stringify(draft)).not.toContain(old.key);
  expect(JSON.stringify(draft)).not.toContain(old.box);
});

test("a copy of a shipment that ran gets new deadlines, and a day that has passed is asked for again", async () => {
  const w = await fakeWorld(() => START);
  const play = fakePlay(w, w.id);
  await play.ready;
  await play.get().press("lock", 1);
  const ran = await w.api.as((w.seats[0] as Seat).signer.address).get(w.id);
  expect(isClock(ran.trips[0]?.terms.pickupBy as number)).toBe(true);
  // An own order counts in days. Each trip starts after the one before it has to be there.
  const own = readTyped(
    { ...copyOf(ran, undefined, today).typed, number: "311" },
    today,
    false,
    copyOf(ran, undefined, today).route,
  );
  const times = "draft" in own ? own.draft.trips.map((t) => [t.pickupBy / DAY, t.deliverBy / DAY]) : [];
  expect(times).toEqual([
    [1, 3],
    [4, 5],
    [6, 7],
  ]);
  // The demo's shipper keeps the short ones.
  const demo = readTyped(
    { ...copyOf(ran, undefined, today).typed, number: "312" },
    today,
    true,
    copyOf(ran, undefined, today).route,
  );
  if ("faults" in demo) throw Error("faults");
  expect(demo.draft.trips.map((t) => t.pickupBy)).toEqual(SHIPMENT.trips.map((t) => t.terms.pickupBy));
  const fits = {
    ...ran,
    shipmentId: null,
    trips: ran.trips.map((t, n) => ({
      ...t,
      status: "planned" as const,
      terms: { ...t.terms, ...demo.draft.trips[n] },
    })),
  };
  expect(planFault(fits, START)).toBeNull();
  // Needed by a day that has gone.
  expect(copyOf(ran, undefined, Date.parse("2027-02-01T00:00:00Z")).typed.needBy).toBe("");
});

test("a copy is made from the order this browser wrote, before the one a server shows", () => {
  const mine = SHIPMENT.orderFile?.replace("400", "380");
  expect(copyOf(SHIPMENT, mine, today).typed.goods[0]?.quantity).toBe("380");
  // A text that is no order gives an empty form and still the stops.
  const none = copyOf({ ...SHIPMENT, orderFile: "{}" }, undefined, today);
  expect(none.typed).toMatchObject({ goods: [], note: "", to: "Harbor Street Clinic" });
});

test("the form says that it is a copy, and what it left behind", () => {
  const start = copyOf(SHIPMENT, undefined, today);
  const html = renderToStaticMarkup(
    createElement(OrderView, { saving: false, start, onSave: () => {} }),
  );
  expect(html).toContain('value="Harbor Street Clinic"');
  expect(html).toContain('value="400"');
  expect(text(html)).toContain(
    "Copied from order 204, with its goods, its stops and its prices. No company comes with it, so invite each one again.",
  );
  expect(text(html)).toContain("The copy needs a number of its own.");
  // The second step has the copied stops and prices, and says from where the order can be locked.
  const route = renderToStaticMarkup(
    createElement(OrderView, { saving: false, start, at: 2, onSave: () => {} }),
  );
  expect(route).toContain('value="Pier 9 Cold Store"');
  expect(text(route)).toContain("Trip 2 by truck, 115 XLM");
  expect(text(route)).toContain(
    "Lock and invite from this browser. If you clear it, money still comes back, but this order cannot be locked.",
  );
});

test("a draft is deleted in two presses, and a sealed plan is kept", async () => {
  const { w, api, draft } = await shipper();
  const { id } = await api.create(draft, "one");
  const shown = await api.get(id);
  const html = plan(shown);
  expect(text(html)).toContain("Delete this draft");
  expect(text(html)).toContain("Copy into a new order");
  expect(html).toContain(`href="/orders/new?copy=${id}"`);
  expect(KEEPS).toBe(
    "Steed deletes a draft after 7 days, and a shipment 30 days after its last deadline. The ledger keeps the payments.",
  );
  expect(text(html)).toContain(KEEPS);
  const sure = renderToStaticMarkup(
    createElement(PlanEnds, { shipment: shown, busy: false, sure: true, onDelete: async () => {} }),
  );
  expect(text(sure)).toContain(
    "Delete order 310? Its invitations stop working. Nothing was locked, so no money moves.",
  );
  expect(text(sure)).toMatch(/Yes, delete it.*Keep it/);
  expect(await deleteDraft({ api }, id)).toBeUndefined();
  expect(
    await api.get(id).then(
      () => "there",
      (fault) => fault.code,
    ),
  ).toBe("NOT_FOUND");
  // The sample is sealed. It is offered no delete, and a press from an old page changes nothing.
  const sealed = await api.get(w.id);
  expect(text(plan(sealed))).not.toContain("Delete this draft");
  expect(text(plan(sealed))).toContain("Copy into a new order");
  expect(await deleteDraft({ api }, w.id).catch((fault: Error) => fault.message)).toBe(
    "This plan is sealed now, so it is no draft any more. Nothing was deleted.",
  );
  expect((await api.get(w.id)).id).toBe(w.id);
});

test("the plan says before the lock what nobody can undo after a pickup", () => {
  const three = text(plan(SHIPMENT));
  expect(three).toContain(
    "Nobody can stop a trip after its pickup. If its box is not signed for in time, the money for the delivery and the bonus comes back.",
  );
  const one: Shipment = {
    ...SHIPMENT,
    trips: SHIPMENT.trips.slice(0, 1),
    stops: SHIPMENT.stops.slice(0, 2),
  };
  expect(text(plan(one))).toMatch(
    /Nobody can stop this trip after the pickup\. If the box is not signed for by 1[45] January, \d\d:\d\d UTC, 70 XLM comes back\./,
  );
  const words =
    "Lock and invite from this browser. If you clear it, money still comes back, but this order cannot be locked.";
  expect(three).toContain(words);
  expect(text(plan(SHIPMENT, { elsewhere: true }))).not.toContain(words);
  // With every trip locked there is nothing to say before a lock, and nothing stands in its place.
  const sealed = { ...SHIPMENT, shipmentId: "ab".repeat(32) };
  const locked = { ...sealed, trips: SHIPMENT.trips.map((t) => ({ ...t, status: "open" as const })) };
  expect(text(plan(locked))).not.toContain("Nobody can stop");
  expect(text(plan(locked))).not.toContain(words);
});
