import { expect, test } from "bun:test";
import { orderHash, shipmentId } from "@steed/sdk/shipment";
import type { Shipment } from "@steed/sdk/shipment-wire";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ONLY_HERE, readOrder } from "../../lib/ship/agreed";
import { fakePlay, fakeWorld, storedWorld } from "../../lib/ship/fake";
import { sorryWords } from "../../lib/ship/office";
import { memoryShelf } from "../../lib/ship/private/fake-wire";
import {
  FINGERPRINT,
  KEPT_HERE,
  NOT_PRIVATE,
  NOTE_READERS,
  WHO_READS,
} from "../../lib/ship/private/words";
import { ORDER_FILE, SHIPMENT, START } from "../../lib/ship/sample";
import { StoreFault } from "../../lib/ship/store";
import { type Seat, ShipFault } from "../../lib/ship/types";
import { SorryLine } from "./office-parts";
import {
  NOT_KEPT_ORDER,
  notKept,
  OrderView,
  ofGoods,
  orderPresses,
  readTyped,
  routeOf,
  saveOrder,
  settled,
  staysWritten,
  type TypedOrder,
} from "./order";
import { goodsWords, orderLines, writeOrder } from "./order-text";
import { draftOf } from "./plan";

const typed: TypedOrder = {
  number: "204",
  goods: [{ name: "Vaccine, single-dose vials", quantity: "400", unit: "doses" }],
  to: "Harbor Street Clinic",
  town: "North point",
  needBy: "2027-01-15T09:00",
  note: "Keep between 2 and 8 °C.",
};
const today = (START - 86_400) * 1000;
/** What the second step of the form makes: the first stop has a name, and one trip leaves it. */
const route = { ...routeOf(false), stops: [{ name: "Sorrel Biologics", place: "West pier" }] };
const draft = (over: Partial<TypedOrder> = {}) => {
  const read = readTyped({ ...typed, ...over }, today, false, route);
  if ("faults" in read) throw Error(JSON.stringify(read.faults));
  return read.draft;
};
const faults = (over: Partial<TypedOrder>) => {
  const read = readTyped({ ...typed, ...over }, today, false, route);
  return "faults" in read ? read.faults : {};
};
const id = (file: string) =>
  shipmentId({
    key: "11".repeat(32),
    sponsor: SHIPMENT.shipper.address,
    origin: SHIPMENT.stops[0]?.company?.address as string,
    destination: SHIPMENT.stops[3]?.company?.address as string,
    orderHash: orderHash(new TextEncoder().encode(file)),
  });

test("Order 204 typed by hand is the sample's own order file, byte for byte", () => {
  expect(draft().orderFile).toBe(ORDER_FILE);
  const order = readOrder(ORDER_FILE);
  if (!order) throw Error("no order");
  expect(writeOrder(order)).toBe(ORDER_FILE);
});

test("Order 204 reads the same after a reload, and cannot change after a lock", async () => {
  const kept = new Map<string, string>();
  const storage = {
    getItem: (key: string) => kept.get(key) ?? null,
    setItem: (key: string, words: string) => void kept.set(key, words),
  };
  const world = await storedWorld(storage, () => START);
  const shipper = world.seats[0]?.signer.address as string;
  const before = await world.api.as(shipper).get(world.id);
  const again = await storedWorld(storage, () => START);
  const after = await again.api.as(shipper).get(again.id);
  expect(after.orderFile).toBe(ORDER_FILE);
  expect(orderLines(after)).toEqual(orderLines(before));
  const play = fakePlay(again, again.id);
  await play.ready;
  await play.get().press("lock", 1);
  const locked = await again.api.as(shipper).get(again.id);
  const change = again.api.as(shipper).savePlan(locked.id, locked.revision, {
    ...draftOf(locked),
    orderFile: ORDER_FILE.replace("400", "380"),
  });
  expect(await change.catch((fault) => fault)).toBeInstanceOf(ShipFault);
  expect((await again.api.as(shipper).get(again.id)).orderFile).toBe(ORDER_FILE);
});

test("one changed character gives another shipment id", () => {
  const other = draft({ note: "Keep between 2 and 9 °C." }).orderFile;
  expect(other).toHaveLength(ORDER_FILE.length);
  expect(id(other)).not.toBe(id(ORDER_FILE));
  expect(id(draft().orderFile)).toBe(id(ORDER_FILE));
});

test("a new order is a draft of one trip that the server takes", async () => {
  const world = await fakeWorld(() => START);
  const shipper = world.seats[0]?.signer.address as string;
  const made = await world.api.as(shipper).create(draft({ number: "205" }), "one");
  expect(made).toMatchObject({ number: "205", tripCount: 1, shipmentId: null, goods: SHIPMENT.goods });
  expect(made.stops.map((s) => s.name)).toEqual(["Sorrel Biologics", "Harbor Street Clinic"]);
  expect((await world.api.as(shipper).create(draft({ number: "205" }), "one")).id).toBe(made.id);
});

test("each wrong field says what it needs", () => {
  expect(faults({ goods: [{ name: "", quantity: "0", unit: "" }] })).toEqual({
    name0: "Say what it is.",
    quantity0: "Give a whole number more than 0.",
    unit0: "Say what you count, like doses.",
  });
  expect(faults({ needBy: "2027-01-14T23:00" })).toEqual({ needBy: "Give a date after today." });
  expect(faults({ needBy: "" })).toEqual({ needBy: "Give a date after today." });
  expect(faults({ note: "é".repeat(2000) })).toEqual({
    note: "This order is too long. Shorten the note.",
  });
});

test("a field that is changed is not called wrong any more, and the others still are", () => {
  const goods = [
    { name: "", quantity: "", unit: "" },
    { name: "", quantity: "1", unit: "box" },
  ];
  const wrong = faults({ number: "", goods });
  expect(Object.keys(wrong)).toEqual(["number", "name0", "quantity0", "unit0", "name1"]);
  expect(Object.keys(settled(wrong, (field) => field === "name0"))).toEqual([
    ...["number", "quantity0", "unit0", "name1"],
  ]);
  // A line that is removed moves the next one up, so nothing is said of a line until the next press.
  expect(Object.keys(settled(wrong, ofGoods))).toEqual(["number"]);
});

test("an order that cannot be saved because the sign-in is over has the sign-in beside the words", () => {
  const at = (fault: unknown) => {
    const sorry = createElement(SorryLine, { fault, who: "Kestrel", online: true });
    return renderToStaticMarkup(createElement(OrderView, { saving: false, at: 2, onSave() {}, sorry }));
  };
  for (const code of ["NO_SESSION", "NOT_AUTHORIZED"])
    expect(at(new ShipFault(401, code, ""))).toMatch(
      /role="alert">.*<button type="button" class="link" aria-haspopup="dialog">Sign in<\/button><\/p>/,
    );
  expect(at(new ShipFault(503, "BUSY", ""))).toMatch(/role="alert">Busy. Try again in a minute.<\/p>/);
});

test("a half-written order stays for the company that writes it, and nobody else sees it", () => {
  const office = (address: string) => ({ me: { signer: { address } } }) as never;
  // Nobody has begun, or the company is there.
  expect(staysWritten(undefined, undefined, "GA")).toBe(false);
  expect(staysWritten("GA", office("GA"), "GA")).toBe(true);
  // The same company signs in again. Its order stays while its office opens.
  expect(staysWritten("GA", undefined, "GA")).toBe(true);
  // Another company signed in, and its office has not opened yet or has.
  expect(staysWritten("GA", undefined, "GB")).toBe(false);
  expect(staysWritten("GA", office("GB"), "GB")).toBe(false);
  // It signed out.
  expect(staysWritten("GA", undefined, undefined)).toBe(false);
  expect(staysWritten("GA", null, "GA")).toBe(false);
});

const words = (html: string) =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/\s+/g, " ")
    .replace(/ ([.,:])/g, "$1");
const form = (over: Partial<Parameters<typeof OrderView>[0]> = {}) =>
  words(renderToStaticMarkup(createElement(OrderView, { saving: false, onSave: () => {}, ...over })));

test("the second step has the route, a price that is only a start, and says that nothing is locked", () => {
  const route = form({ at: 2 });
  expect(route).toContain("New order, step 2 of 3 Which way does it go?");
  expect(route).toContain("Trip 1, 80 XLM");
  expect(route).toContain("10 at pickup, 50 at delivery, 20 if sealed and cold.");
  expect(route).toContain(
    "The first prices and times are only a start. Change them before you invite anybody.",
  );
  expect(route).toContain("Nothing is locked and nobody is asked yet.");
  expect(route).toContain("The route as you write it. Not a map.");
  // A demo browser plays eight companies, so its order takes no fourth trip.
  const long = {
    typed,
    number: "204",
    route: {
      stops: ["A", "B", "C"].map((name) => ({ name, place: name })),
      trips: Array(3).fill(routeOf(true).trips[0]),
    },
  };
  expect(form({ at: 2, start: long, most: 3 })).toContain("enough for three trips");
  expect(form({ at: 2, start: long, most: 3 })).not.toContain("Add a stop before the last");
  expect(form({ at: 2, start: long, most: 6 })).toContain("Add a stop before the last");
});

test("a stop without a name or a place is no order", () => {
  const read = readTyped(typed, today, false, routeOf(false));
  expect("faults" in read && read.faults).toEqual({
    stop0: "Name this stop.",
    place0: "Say where it is.",
  });
});

/** A world whose browser keeps orders, until it does not. */
async function keeping() {
  let keeps = true;
  const shelf = memoryShelf({}, { keeps: () => keeps });
  const w = await fakeWorld(() => START, {}, undefined, { shelf });
  const api = w.api.as((w.seats[0] as Seat).signer.address);
  return {
    api,
    held: shelf.held,
    keep: (yes: boolean) => {
      keeps = yes;
    },
    count: async () => (await api.list()).shipments.length,
  };
}

test("an order is planned only when this browser kept its key and its text", async () => {
  const { api, held, keep, count } = await keeping();
  const order = draft({ number: "206" });
  const before = await count();
  keep(false);
  expect(await saveOrder({ api, held }, order, "one").catch((fault) => fault)).toBeInstanceOf(
    StoreFault,
  );
  expect(await count()).toBe(before);
  // Nothing went out, so no sentence may say that the order is saved.
  expect(NOT_KEPT_ORDER).toStartWith("This browser could not keep the order.");
  expect(NOT_KEPT_ORDER).not.toMatch(/is saved|refused/i);
  expect(notKept(new StoreFault())).toBe(NOT_KEPT_ORDER);
  // The next press sends the same key. Now the browser keeps what was typed.
  keep(true);
  const id = await saveOrder({ api, held }, order, "one");
  expect(id).toMatch(/^p[0-9a-f]{32}$/);
  expect(readOrder(held(id)?.order)).toMatchObject({ number: "206" });
  expect(await count()).toBe(before + 1);
});

test("a new order that is not private is an error, and the page asks the server to delete it", async () => {
  const w = await fakeWorld();
  const honest = w.api.as((w.seats[0] as Seat).signer.address);
  const count = async () => (await honest.list()).shipments.length;
  const before = await count();
  const made: string[] = [];
  const api = {
    ...honest,
    create: async (...given: Parameters<typeof honest.create>) => {
      const order = await honest.create(...given);
      made.push(order.id);
      return order;
    },
  };
  // The page of an older adapter would even hold the text. It is an error all the same.
  const holds = () => ({ key: "4b".repeat(32), box: "b0".repeat(32), order: ORDER_FILE });
  const fault = await saveOrder({ api, held: holds }, draft({ number: "210" }), "one").catch((f) => f);
  expect(fault).toBeInstanceOf(ShipFault);
  expect(sorryWords(fault, "Alder Vale Medical").head).toBe(NOT_PRIVATE);
  expect(NOT_PRIVATE).toContain("its server has what you typed");
  expect(made.length).toBe(1);
  expect(await count()).toBe(before);
  // Also where the server does not delete it, the page says the same and goes nowhere.
  const stubborn = { ...api, remove: () => Promise.reject(new ShipFault(500, "INTERNAL", "")) };
  expect(
    sorryWords(
      await saveOrder({ api: stubborn, held: holds }, draft({ number: "211" }), "two").catch((f) => f),
      "Alder Vale Medical",
    ).head,
  ).toBe(NOT_PRIVATE);
});

test("a private order counts as planned only when this browser holds the very text the adapter sent", async () => {
  const order = draft({ number: "209" });
  const ref = `p${"a1".repeat(16)}`;
  // The adapter composes its own text, keeps it and only then sends it. The page never writes it itself.
  const composed = `${order.orderFile} composed`;
  const honest = (await fakeWorld()).api.as("");
  const api = { ...honest, create: async () => ({ id: ref, orderFile: composed }) as Shipment };
  const holds = (text?: string) => () =>
    text === undefined ? undefined : { key: "4b".repeat(32), box: "b0".repeat(32), order: text };
  expect(await saveOrder({ api, held: holds(composed) }, order, "one")).toBe(ref);
  for (const text of [undefined, "", order.orderFile])
    expect(
      await saveOrder({ api, held: holds(text) }, order, "one").catch((fault) => fault),
    ).toBeInstanceOf(StoreFault);
  // An answer with no text proves nothing, also where the browser holds none.
  const bare = { ...honest, create: async () => ({ id: ref }) as Shipment };
  expect(
    await saveOrder({ api: bare, held: holds() }, order, "one").catch((fault) => fault),
  ).toBeInstanceOf(StoreFault);
});

test("the order form says who can read what before anything is typed", () => {
  const html = renderToStaticMarkup(createElement(OrderView, { saving: false, onSave() {} }));
  const read = html.replaceAll("&#x27;", "'");
  expect(read).toContain(WHO_READS);
  expect(read).toContain(FINGERPRINT);
  expect(read).not.toContain("Steed's server can read the order");
  expect(read).not.toContain("shipment link can read it");
  const noted = renderToStaticMarkup(
    createElement(OrderView, {
      saving: false,
      start: {
        number: "204",
        typed: { ...typed, needBy: "2027-01-15T09:00", note: "Keep cold." },
        route: routeOf(false),
      },
      onSave() {},
    }),
  );
  expect(noted.replaceAll("&#x27;", "'")).toContain(`Note. ${NOTE_READERS}`);
  const route = renderToStaticMarkup(createElement(OrderView, { saving: false, at: 2, onSave() {} }));
  expect(route.replaceAll("&#x27;", "'")).toContain(ONLY_HERE);
  expect(route.replaceAll("&#x27;", "'")).toContain(KEPT_HERE);
});

test("a second press after the browser kept nothing sends the same key, and it stays one shipment", async () => {
  const { api: honest, held, keep, count } = await keeping();
  const keys: string[] = [];
  const api = {
    ...honest,
    create: (...given: Parameters<typeof honest.create>) => {
      keys.push(given[1]);
      return honest.create(...given);
    },
  };
  const before = await count();
  // One order page. Its first press comes while the browser's store takes nothing.
  const press = orderPresses();
  const order = draft({ number: "207" });
  keep(false);
  expect(await press({ api, held }, order).catch((fault) => fault)).toBeInstanceOf(StoreFault);
  // The page stays, and the same order is pressed again. Now the browser keeps it. A third press changes nothing.
  keep(true);
  const id = await press({ api, held }, order);
  expect(await press({ api, held }, order)).toBe(id);
  expect(keys[0]).toMatch(/^[0-9a-f-]{36}$/);
  expect(keys).toEqual(Array(3).fill(keys[0]));
  expect([await count(), (await honest.get(id)).orderFile]).toEqual([before + 1, held(id)?.order]);
  // Another order typed on the same page goes out under another key, and is another shipment.
  await press({ api, held }, draft({ number: "208" }));
  expect(keys[3]).not.toBe(keys[0] as string);
  expect(await count()).toBe(before + 2);
});

test("the goods a shipper reads are those of the order's own text", () => {
  const order = readOrder(ORDER_FILE);
  if (!order) throw Error("no order");
  // The server lists 400 doses beside an order whose text, the part that is hashed, says 40.
  const text = writeOrder({ ...order, goods: order.goods.map((g) => ({ ...g, quantity: 40 })) });
  const lied = { goods: SHIPMENT.goods, orderFile: text };
  expect(SHIPMENT.goods[0]?.quantity).toBe(400);
  expect(orderLines(lied)[0]).toStartWith("40 doses of ");
  expect(orderLines(lied).join(" ")).not.toContain("400");
  // A carrier or a stop is given no order text, and reads the goods the server lists.
  expect(orderLines({ goods: SHIPMENT.goods })).toEqual(["400 doses of vaccine, single-dose vials."]);
  expect(goodsWords([{ name: "HPV vaccine", quantity: 1200, unit: "doses" }])).toBe(
    "1,200 doses of HPV vaccine",
  );
  // A note is a sentence of its own before the next one, whether or not its writer ended it.
  const noted = (note: string) =>
    orderLines({ goods: SHIPMENT.goods, orderFile: draft({ note }).orderFile })[0];
  for (const note of ["Keep the lid closed.", "Lid closed?", "Keep it shut!", "(Lid closed.)"])
    expect(noted(note)).toEndWith(` ${note}`);
  expect(noted("Keep the lid closed")).toEndWith(" Keep the lid closed.");
  expect(noted("")).toEndWith("vials.");
  // A text that is no order shows no goods at all, least of all the server's.
  for (const orderFile of [
    "",
    "{}",
    "not an order",
    JSON.stringify({ v: 1, goods: [{ name: "Vials" }] }),
  ])
    expect(orderLines({ goods: SHIPMENT.goods, orderFile }).join(" ")).not.toContain("400");
});
