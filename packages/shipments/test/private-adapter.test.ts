// Private orders as the pages have them: the adapter of every company, over the real server and over the pretend one.
import { expect, test } from "bun:test";
import { readPart } from "@steed/sdk/private";
import { orderHash } from "@steed/sdk/shipment";
import type { Draft, Shipment, Trip } from "@steed/sdk/shipment-wire";
import { WAYBILL_PIN } from "@steed/sdk/waybill-types";
import { wholeId } from "../../../apps/web/lib/ship/agreed.ts";
import { silence } from "../../../apps/web/lib/ship/fake.ts";
import { planAgain } from "../../../apps/web/lib/ship/office.ts";
import { gone, withPrivate, withPrivateReader } from "../../../apps/web/lib/ship/private/adapter.ts";
import { memoryShelf } from "../../../apps/web/lib/ship/private/fake-wire.ts";
import { DRAFT } from "../../../apps/web/lib/ship/sample.ts";
import { ShipFault } from "../../../apps/web/lib/ship/types.ts";
import {
  type Browser,
  browserOf,
  count,
  deskChain,
  deskOf,
  filled,
  locked,
  nameOf,
  olderPart,
  press,
  seatOf,
  written,
} from "./private-desk.ts";
import { DAY, fault, pretend, REFUSED, type Side, served } from "./private-world.ts";
import { address, create, fill, world } from "./world.ts";

const liveTrip = (s: Shipment, position: number) =>
  s.trips.find((t) => t.live && t.position === position) as Trip;
const refuse = async (): Promise<never> => {
  throw Error("Nobody asked for an address of its own");
};
async function until(done: () => Promise<boolean>) {
  for (let n = 0; n < 200; n++) {
    if (await done()) return;
    await Bun.sleep(5);
  }
  throw Error("It never happened");
}
const cases: [string, (side: Side) => Promise<void>][] = [];
const both = (name: string, run: (side: Side) => Promise<void>) => cases.push([name, run]);

both("an order is written, filled, and every company sees its own part", async (side) => {
  const { shipper, id } = await written(side);
  const first = await shipper.api.get(id);
  expect(id).toMatch(/^p[0-9a-f]{32}$/);
  expect(first).toMatchObject({
    ...{ id, privacy: "open", me: address("shipper"), role: "shipper", number: "204", revision: 0 },
    ...{ shipmentId: null, tripCount: 3, invites: [], reports: [] },
    shipper: { address: address("shipper"), name: nameOf("shipper") },
  });
  expect(first.log?.map((l) => l.kind)).toEqual(["order.written"]);
  // The same press again is the same order.
  expect((await shipper.api.create(DRAFT, "one")).id).toBe(id);
  expect((await shipper.api.create(DRAFT, "two")).id).not.toBe(id);
  expect(shipper.asked).toEqual([]);
});

both("a whole order: invited, accepted, locked, carried, counted and shared", async (side) => {
  const { shipper, id, of, lock, ledger, desk } = await locked(side);
  expect(lock.locked).toEqual([1, 2, 3]);
  await side.wait(5);
  const seen = await shipper.api.get(id);
  expect(seen.trips.map((t) => t.status)).toEqual(["open", "open", "open"]);
  expect(seen.stops.map((s) => s.company?.name)).toEqual(
    (["factory", "hub", "depot", "clinic"] as const).map(nameOf),
  );
  // Pressing Lock again sends nothing more.
  expect(await press(desk, seen)).toMatchObject({ answer: { kind: "ok" }, locked: [] });
  expect(ledger.sent).toHaveLength(3);

  const one = liveTrip(seen, 1);
  const waybill = one.waybillId as string;
  side.chain.set(waybill, { state: "moving", picked: side.now() });
  await side.wait(5);
  for (const who of ["shipper", "carrier1", "factory", "hub"] as const) {
    const s = await of(who).api.get(id);
    expect([who, liveTrip(s, 1).status]).toEqual([who, "moving"]);
    expect(liveTrip(s, 1).carrier?.name).toBe(nameOf("carrier1"));
  }
  side.chain.set(waybill, { state: "delivered", delivered: side.now() });
  await side.wait(5);
  const said = await count(side, "hub", waybill, { note: "One vial was broken." });
  const filed = await of("hub").api.report(id, said);
  expect(filed).toMatchObject({ waybillId: waybill, note: "One vial was broken." });
  // A lost answer and a second press file nothing twice.
  expect(await of("hub").api.report(id, said)).toEqual(filed);
  for (const who of ["shipper", "carrier1", "hub"] as const) {
    const { reports, badReports } = await of(who).api.get(id);
    expect([who, reports, badReports]).toEqual([
      who,
      [{ ...filed, signer: { address: address("hub"), name: nameOf("hub") } }],
      undefined,
    ]);
  }
});

both(
  "an invitation says what it is about, opens once, and its company comes back with it",
  async (side) => {
    const { shipper, id } = await written(side);
    const links = await shipper.api.invite(id, [
      { slot: "stop:1", label: "Port hub" },
      { slot: "carrier:2", label: " Kestrel " },
    ]);
    const token = links[0]?.token as string;
    expect(links.map((l) => [l.slot, l.expiresAt])).toEqual([
      ["stop:1", side.now() + 3 * DAY],
      ["carrier:2", side.now() + 3 * DAY],
    ]);
    const hub = browserOf(side, "hub");
    const asked = await hub.api.preview(token);
    expect(asked).toEqual({
      ...{
        ref: id,
        shipper: { address: address("shipper"), name: nameOf("shipper") },
        label: "Port hub",
      },
      ...{ role: "stop", position: 1, tripCount: 3, terms: null, shipperSigns: null, mine: [] },
      // Whoever is asked reads what it would carry or sign for, before it accepts.
      goods: [{ name: "Vaccine, single-dose vials", quantity: 400, unit: "doses" }],
      from: { name: "Sorrel Biologics", place: "West pier" },
      to: { name: "Bayline Depot", place: "East shore" },
      expiresAt: side.now() + 3 * DAY,
    });
    expect(await browserOf(side, "carrier2").api.preview(links[1]?.token as string)).toMatchObject({
      ...{ role: "carrier", position: 2, label: "Kestrel", shipperSigns: null },
      from: { name: "Pier 9 Cold Store" },
      to: { name: "Bayline Depot" },
      terms: { pickupFee: DRAFT.trips[1]?.pickupFee, pickupBy: DRAFT.trips[1]?.pickupBy },
    });
    expect((await shipper.api.get(id)).invites).toMatchObject([
      { slot: "carrier:2", label: "Kestrel", acceptedBy: null, token: links[1]?.token },
      { slot: "stop:1", label: "Port hub", acceptedBy: null, token },
    ]);

    await hub.api.nameCompany("Pier 9");
    expect(await hub.api.accept(token)).toEqual({ id });
    const seen = await hub.api.get(id);
    expect(seen).toMatchObject({
      ...{ id, privacy: "open", role: "member", me: address("hub"), number: "204", shipmentId: null },
      stops: [
        { position: 0 },
        { position: 1, company: { address: address("hub"), name: "Pier 9" } },
        {},
      ],
      trips: [{ position: 1 }, { position: 2 }],
    });
    for (const part of ["orderFile", "key", "invites", "log"] as const)
      expect(seen[part]).toBeUndefined();
    expect((await shipper.api.get(id)).invites?.[1]?.acceptedBy).toEqual({
      address: address("hub"),
      name: "Pier 9",
    });

    // Whoever has the link after that learns nothing with it, and the company itself opens its place again anywhere.
    for (const who of ["hub", "depot"] as const)
      expect(await fault(browserOf(side, who).api.preview(token))).toBe("409 ACCEPTED");
    expect(await fault(browserOf(side, "depot").api.accept(token))).toBe(REFUSED.none);
    const phone = browserOf(side, "hub");
    expect(await phone.api.get(id)).toMatchObject({ privacy: "closed", number: "", stops: [] });
    expect(await phone.api.accept(token)).toEqual({ id });
    // The shipper has written its page anew since.
    expect(await phone.api.get(id)).toEqual({ ...seen, revision: 2 });
    expect(phone.asked).toEqual([]);
  },
);

both(
  "a place is offered anew: the older link dies, and whoever was let go reads nothing",
  async (side) => {
    const { shipper, id } = await written(side);
    const offer = async (slot = "stop:1") =>
      (await shipper.api.invite(id, [{ slot, label: "Hub" }]))[0]?.token as string;
    const [first, second] = [await offer(), await offer()];
    const [hub, depot] = [browserOf(side, "hub"), browserOf(side, "depot")];
    expect(await fault(hub.api.accept(first))).toBe(REFUSED.none);
    await hub.api.accept(second);
    await shipper.api.get(id);
    // Somebody has it, so it is not offered again until that company is let go.
    expect(await fault(offer())).toBe(REFUSED.already);
    const after = await shipper.api.removeInvite(id, "stop:1");
    expect([after.invites, after.stops[1]?.company]).toEqual([[], null]);
    expect(await fault(hub.api.get(id))).toBe(REFUSED.none);
    const third = await offer();
    await depot.api.accept(third);
    const seen = await shipper.api.get(id);
    expect(seen.stops[1]?.company?.address).toBe(address("depot"));
    // One line for what was sent in one press or in the same second.
    expect(seen.log?.map((l) => [l.kind, l.position])).toEqual([
      ["order.written", null],
      ["invites.sent", null],
      ["invite.accepted", 1],
      ["invite.removed", 1],
      ["invite.accepted", 1],
    ]);
    expect(await fault(shipper.api.invite(id, [{ slot: "stop:4", label: "x" }]))).toBe(REFUSED.bad);
    expect(await fault(shipper.api.invite(id, [{ slot: "carrier:0", label: "x" }]))).toBe(REFUSED.bad);
    const twice = { slot: "stop:2", label: "x" };
    expect(await fault(shipper.api.invite(id, [twice, twice]))).toBe(REFUSED.bad);
    // A name that no page can carry is refused, and the place is as it was.
    expect(await fault(shipper.api.invite(id, [{ slot: "stop:2", label: "x".repeat(61) }]))).toBe(
      REFUSED.bad,
    );
    expect((await shipper.api.get(id)).invites?.map((i) => i.slot)).toEqual(["stop:1"]);
  },
);

both("the plan changes until the lock, and another tab's change is not written over", async (side) => {
  const { shipper, id, of } = await filled(side);
  const seen = await shipper.api.get(id);
  const [a, b, ...rest] = DRAFT.trips as [Draft["trips"][0], Draft["trips"][0], ...Draft["trips"]];
  const dearer = { ...DRAFT, trips: [a, { ...b, bonus: "310000000" }, ...rest] };
  expect(await fault(shipper.api.savePlan(id, 1, dearer))).toBe(REFUSED.stale);
  const next = await shipper.api.savePlan(id, 0, dearer);
  expect([next.revision, next.trips[1]?.terms.bonus]).toEqual([1, "310000000"]);
  expect(await fault(shipper.api.savePlan(id, 0, DRAFT))).toBe(REFUSED.stale);
  // The change reaches its carrier with the next reading of the page.
  await shipper.api.get(id);
  expect((await of("carrier2").api.get(id)).trips[0]?.terms.bonus).toBe("310000000");
  // Two stops fewer: their companies are let go on the server first.
  const short = { ...DRAFT, stops: DRAFT.stops.slice(0, 3), trips: DRAFT.trips.slice(0, 2) };
  const cut = await shipper.api.savePlan(id, 1, short);
  expect([cut.tripCount, cut.stops.length, cut.invites?.map((i) => i.slot)]).toEqual([
    2,
    3,
    ["carrier:1", "carrier:2", "stop:0", "stop:1", "stop:2"],
  ]);
  for (const who of ["clinic", "carrier3"] as const)
    expect(await fault(of(who).api.get(id))).toBe(REFUSED.none);
  expect(seen.revision).toBe(0);
  for (const wrong of [
    { ...short, trips: DRAFT.trips },
    { ...short, orderFile: "{}" },
    { ...short, trips: short.trips.map((t) => ({ ...t, bonus: "0" })) },
    { ...short, trips: short.trips.map((t) => ({ ...t, deliverBy: t.pickupBy })) },
    { ...short, stops: short.stops.map((s) => ({ ...s, name: "" })) },
  ])
    expect(await fault(shipper.api.savePlan(id, 2, wrong))).toBe(REFUSED.bad);
  expect(await shipper.api.get(id)).toEqual(cut);
});

both("a fixed order keeps its text and its two ends, and its terms may still change", async (side) => {
  const { shipper, id } = await filled(side);
  const desk = deskOf(shipper, deskChain(side));
  const seen = await shipper.api.get(id);
  desk.sealed.keep(id, wholeId(seen, seen.key as string, address("shipper")) as string, 4);
  expect((await shipper.api.get(id)).shipmentId).toBe(desk.sealed.of(id) as string);
  const other = DRAFT.orderFile.replace("400", "401");
  expect(await fault(shipper.api.savePlan(id, 0, { ...DRAFT, orderFile: other }))).toBe(REFUSED.already);
  for (const slot of ["stop:0", "stop:3"])
    expect(await fault(shipper.api.removeInvite(id, slot))).toBe(REFUSED.already);
  expect((await shipper.api.removeInvite(id, "stop:1")).stops[1]?.company).toBeNull();
  const trips = DRAFT.trips.map((t) => ({ ...t, bonus: "5" }));
  expect((await shipper.api.savePlan(id, 0, { ...DRAFT, trips })).trips[2]?.terms.bonus).toBe("5");
});

/**
 * Trip 2 starts, its time runs out, and it is planned again with another carrier. late: first with the same one, which
 * the shipper then removes, or changes in the plan.
 */
async function secondTry(side: Side, picked: boolean, late?: "removed" | "changed") {
  const order = await locked(side);
  const { shipper, id, people, desk } = order;
  await side.wait(5);
  const first = liveTrip(await shipper.api.get(id), 2);
  const waybill = first.waybillId as string;
  if (picked) side.chain.set(waybill, { state: "moving", picked: side.now() });
  await side.wait(DAY);
  side.chain.set(waybill, { state: "refunded", closed: side.now() });
  await side.wait(5);
  const terms = { ...first.terms, pickupBy: 900, deliverBy: 1800, bonus: "350000000" };
  const seen = await shipper.api.get(id);
  const carrier = late ? ("same" as const) : { label: "Marlow" };
  await planAgain(desk, id, seen, liveTrip(seen, 2), { ...terms, carrier });
  if (late) expect(liveTrip(await shipper.api.get(id), 2).carrier?.address).toBe(address("carrier2"));
  if (late === "removed") await shipper.api.removeInvite(id, "carrier:2");
  if (late === "changed")
    await shipper.api.saveTrip(id, 2, { attempt: 1, terms, newCarrier: true, giver: "carrier" });
  const planned = await shipper.api.get(id);
  const next = browserOf(side, "carrier2b");
  people.set("carrier2b", next);
  await next.api.nameCompany(nameOf("carrier2b"));
  const [link] = await shipper.api.invite(id, [{ slot: "carrier:2", label: "Marlow" }]);
  await next.api.accept(link?.token as string);
  return { ...order, first, planned, next, terms };
}
both("a second try has a new carrier, and the first one goes on reading its own", async (side) => {
  const { shipper, id, first, planned, next, terms, of, desk, ledger } = await secondTry(side, true);
  expect(planned.trips.map((t) => [t.position, t.attempt, t.live, t.status])).toEqual([
    [1, 0, true, "open"],
    [2, 0, false, "refunded"],
    [2, 1, true, "planned"],
    [3, 0, true, "open"],
  ]);
  const seen = await shipper.api.get(id);
  const again = liveTrip(seen, 2);
  expect(again).toMatchObject({
    terms,
    carrier: { address: address("carrier2b"), name: nameOf("carrier2b") },
    giver: { address: address("carrier2"), name: nameOf("carrier2") },
    receiver: { address: address("depot") },
  });
  // Before the lock nobody has a key of the new try.
  const seeds = (who: "carrier2" | "carrier2b") =>
    of(who)
      .shelf.book()
      .taken[id]?.map((t) => t.page?.seeds);
  await next.api.get(id);
  expect(seeds("carrier2b")).toEqual([{}]);
  expect(await press(desk, seen)).toMatchObject({ answer: { kind: "ok" }, locked: [2] });
  expect(ledger.sent).toHaveLength(4);
  await side.wait(5);
  const [mine, theirs] = [await next.api.get(id), await of("carrier2").api.get(id)];
  expect(mine.trips.map((t) => [t.attempt, t.status, t.carrier?.address])).toEqual([
    [1, "open", address("carrier2b")],
  ]);
  // The first carrier still has the box, so it sees the new try too. It gives it over.
  expect(theirs.trips.map((t) => [t.attempt, t.status, t.live])).toEqual([
    [0, "refunded", false],
    [1, "open", true],
  ]);
  expect(theirs.trips[0]?.waybillId).toBe(first.waybillId);
  // The shipper's other device sees which try holds the money now, and which one is over.
  const phone = await browserOf(side, "shipper").api.get(id);
  expect(phone.trips.map((t) => [t.position, t.attempt, t.live, t.status])).toEqual([
    [1, 0, true, "open"],
    [2, 0, false, "refunded"],
    [2, 1, true, "open"],
    [3, 0, true, "open"],
  ]);
  expect(Object.keys(seeds("carrier2")?.[0] ?? {})).toEqual(["2/0"]);
  expect(Object.keys(seeds("carrier2b")?.[0] ?? {})).toEqual(["2/1"]);
  for (const who of ["hub", "depot"] as const) {
    const { trips } = await of(who).api.get(id);
    // The hub gave the box to the first carrier, so the second try is not its business.
    expect([who, trips.filter((t) => t.position === 2).map((t) => t.attempt)]).toEqual([
      who,
      who === "hub" ? [0] : [0, 1],
    ]);
  }
  expect((await shipper.api.get(id)).log?.map((l) => l.kind)).toContain("trip.replaced");
});
for (const late of ["removed", "changed"] as const)
  both(
    `a carrier that is ${late} after a new try was planned still hands over the box`,
    async (side) => {
      const order = await secondTry(side, true, late);
      const { shipper, id, planned, next, terms, of, desk, ledger } = order;
      expect(liveTrip(planned, 2)).toMatchObject({ attempt: 1, status: "planned", carrier: null });
      if (late === "removed") {
        // The shipper was to sign for the carrier that has the box and goes on. Now somebody else carries on.
        const seen = await shipper.api.get(id);
        expect(liveTrip(seen, 2).giver?.address).toBe(address("shipper"));
        expect((await press(desk, seen)).answer).toEqual({ kind: "unmatched", with: "holder" });
        await shipper.api.saveTrip(id, 2, { attempt: 1, terms, newCarrier: false, giver: "carrier" });
      }
      const seen = await shipper.api.get(id);
      expect(liveTrip(seen, 2)).toMatchObject({
        carrier: { address: address("carrier2b") },
        giver: { address: address("carrier2") },
      });
      expect(await press(desk, seen)).toMatchObject({ answer: { kind: "ok" }, locked: [2] });
      expect(ledger.sent).toHaveLength(4);
      await side.wait(5);
      // It has had the box since its first try, so it reads both.
      const attempts = async (one: Browser) => (await one.api.get(id)).trips.map((t) => t.attempt);
      expect(await attempts(of("carrier2"))).toEqual([0, 1]);
      expect(await attempts(next)).toEqual([1]);
    },
  );
both("a carrier that is removed before it carried anything reads nothing more", async (side) => {
  const { shipper, id, next } = await secondTry(side, true);
  expect((await next.api.get(id)).trips).toHaveLength(1);
  await shipper.api.removeInvite(id, "carrier:2");
  expect(await fault(next.api.get(id))).toBe(REFUSED.none);
});
both("a try that was never picked up starts from its stop again", async (side) => {
  const { shipper, id, next, of, desk } = await secondTry(side, false);
  // Nobody has the box, so no carrier can hand it over.
  const live = liveTrip(await shipper.api.get(id), 2);
  const carried = { attempt: 1, terms: live.terms, newCarrier: false, giver: "carrier" } as const;
  expect(await fault(shipper.api.saveTrip(id, 2, carried))).toBe(REFUSED.bad);
  expect(live.giver?.address).toBe(address("hub"));
  await press(desk, await shipper.api.get(id));
  await side.wait(5);
  expect((await of("hub").api.get(id)).trips.map((t) => [t.position, t.attempt])).toEqual([
    [1, 0],
    [2, 0],
    [2, 1],
  ]);
  // The first carrier is told that its try is over, although it reads nothing of the next one.
  expect((await of("carrier2").api.get(id)).trips.map((t) => [t.attempt, t.live])).toEqual([[0, false]]);
  expect((await next.api.get(id)).trips.map((t) => [t.attempt, t.live])).toEqual([[1, true]]);
});

both("a trip's plan follows its waybill: same try, next try, and nothing in between", async (side) => {
  const { shipper, id, of } = await locked(side);
  await side.wait(5);
  const { terms } = liveTrip(await shipper.api.get(id), 1);
  const offsets = { ...terms, pickupBy: 600, deliverBy: 1200 };
  const to = (attempt: number, giver: "stop" | "carrier" | "shipper" = "stop") =>
    shipper.api.saveTrip(id, 1, { attempt, terms: offsets, newCarrier: false, giver });
  // It is on the ledger and open.
  for (const attempt of [0, 1, 2]) expect(await fault(to(attempt))).toBe(REFUSED.already);
  expect(await fault(shipper.api.removeInvite(id, "carrier:1"))).toBe(REFUSED.already);
  expect(await fault(shipper.api.remove(id))).toBe(REFUSED.already);
  const waybill = liveTrip(await shipper.api.get(id), 1).waybillId as string;
  side.chain.set(waybill, { state: "refunded", closed: side.now() });
  await side.wait(5);
  expect(await fault(to(0))).toBe(REFUSED.already);
  expect(await fault(to(2))).toBe(REFUSED.already);
  expect(await fault(to(1, "carrier"))).toBe(REFUSED.bad);
  const next = liveTrip(await to(1, "shipper"), 1);
  expect([next.attempt, next.giver?.address]).toEqual([1, address("shipper")]);
  // The same carrier goes on, and its new waybill is one more.
  expect(next.carrier?.address).toBe(address("carrier1"));
  await shipper.api.get(id);
  expect((await of("carrier1").api.get(id)).trips.map((t) => [t.attempt, t.live])).toEqual([
    [0, false],
    [1, true],
  ]);
});

both("the shipper in another browser reads the money back out, and nothing else", async (side) => {
  const { shipper, id } = await locked(side);
  await side.wait(5);
  const seen = await shipper.api.get(id);
  const phone = browserOf(side, "shipper");
  const closed = await phone.api.get(id);
  expect(closed).toMatchObject({
    ...{ id, privacy: "closed", role: "shipper", me: address("shipper"), number: "", shipmentId: null },
    ...{ goods: [], stops: [], reports: [], shipper: { address: address("shipper"), name: null } },
  });
  expect(closed.orderFile ?? closed.key ?? closed.invites).toBeUndefined();
  // What taking the money back needs: which waybills there are, and what the ledger says about them.
  for (const [n, trip] of closed.trips.entries()) {
    const there = seen.trips[n] as Trip;
    for (const part of [
      "position",
      "attempt",
      "live",
      "waybillId",
      "status",
      "terms",
      "logger",
    ] as const)
      expect(trip[part]).toEqual(there[part]);
    expect([trip.carrier, trip.giver, trip.receiver]).toEqual(
      [there.carrier, there.giver, there.receiver].map((c) => ({
        address: c?.address,
        name: null,
      })) as never,
    );
  }
  for (const work of [
    phone.api.savePlan(id, 0, DRAFT),
    phone.api.invite(id, [{ slot: "stop:1", label: "x" }]),
    phone.api.removeInvite(id, "stop:1"),
    phone.api.seal(id, seen.key as string, seen.shipmentId as string),
    phone.api.link(id, 1, 0, seen.trips[0]?.waybillId as string),
    phone.api.remove(id),
    phone.api.shareResult?.(id) ?? Promise.resolve(),
  ])
    expect(await fault(work)).toBe(REFUSED.none);
  const { shipments } = await phone.api.list();
  expect(shipments).toMatchObject([{ id, privacy: "closed", number: "" }]);
});

both("a result link gives the outcome and what the shipper wrote, and nothing else", async (side) => {
  const early = await filled(side);
  // Until the first lock the goods can still change under a link that is out already.
  expect(await fault(early.shipper.api.shareResult?.(early.id) as Promise<string>)).toBe(REFUSED.bad);
  const reader = withPrivateReader({ shared: gone, preview: gone }, side.reader);
  const { goods } = JSON.parse(DRAFT.orderFile);
  const last = DRAFT.stops.at(-1);
  const says = (outcome: string) => ({
    ...{ v: 1, goods, shipper: nameOf("shipper"), outcome },
    to: { name: last?.name, place: last?.place },
  });
  // How trip 3 ends, and whether its stop signed for the box. The two trips before it are cold.
  for (const [state, signed, outcome] of [
    ["cold", true, "proven"],
    ["warm", true, "not-proven"],
    ["refunded", true, "not-proven"],
    ["refunded", false, "not-arrived"],
  ] as const) {
    const { shipper, id } = await locked(side);
    const part = (await shipper.api.shareResult?.(id)) as string;
    expect(part).toMatch(/^r1\.[\w-]{43}$/);
    const secret = readPart("r1", part) as string;
    expect(await reader.result(secret)).toEqual(says("open") as never);
    const { trips } = await shipper.api.get(id);
    for (const { position, waybillId } of trips) {
      const picked = side.now();
      side.chain.set(waybillId as string, {
        ...{ state: position === 3 ? state : "cold", picked, closed: picked + 2 },
        ...((position < 3 || signed) && { delivered: picked + 1 }),
      });
    }
    await side.wait(5);
    expect(await reader.result(secret)).toEqual(says(outcome) as never);
    // The same link again, and another one opens nothing.
    expect(await shipper.api.shareResult?.(id)).toBe(part);
    expect(await fault(reader.result("ab".repeat(32)))).toBe(REFUSED.none);
  }
});

both("the list: whole pages, then the older orders, and a row for what is closed", async (side) => {
  const { shipper, id, of } = await filled(side);
  const ids = [id];
  for (let n = 1; n < 22; n++) {
    await side.wait(1);
    const orderFile = DRAFT.orderFile.replace("204", `${204 + n}`);
    if (n % 9 === 0) await side.wait(DAY);
    ids.unshift((await shipper.api.create({ ...DRAFT, orderFile }, `more ${n}`)).id);
  }
  const first = await shipper.api.list();
  expect(first.shipments.map((s) => s.id)).toEqual(ids.slice(0, 20));
  expect(first.next).toStartWith("p~");
  const second = await shipper.api.list(first.next as string);
  expect(second.shipments.map((s) => [s.id, s.number, s.privacy])).toEqual([
    [ids[20], "205", "open"],
    [ids[21], "204", "open"],
  ]);
  expect(second.next).toBeNull();
  // A company that holds a place reads its page once for the row.
  const { shipments } = await of("hub").api.list();
  expect(shipments).toMatchObject([
    { id, number: "204", role: "member", me: address("hub"), tripCount: 3, privacy: "open" },
  ]);
  expect((await browserOf(side, "hub").api.list()).shipments).toMatchObject([
    { id, number: "", privacy: "closed", shipper: { address: address("shipper"), name: null } },
  ]);
  expect((await browserOf(side, "carrier2b").api.list()).shipments).toEqual([]);
});

both("an order that is not locked goes, with its keys; a locked one stays", async (side) => {
  const { shipper, id, of, tokens } = await filled(side);
  await shipper.api.remove(id);
  expect([shipper.shelf.held(id), shipper.shelf.book().written[id]]).toEqual([undefined, undefined]);
  for (const who of ["shipper", "hub"] as const)
    expect(await fault(of(who).api.get(id))).toBe(REFUSED.none);
  expect(await fault(browserOf(side, "hub").api.preview(tokens.get("stop:1") as string))).toBe(
    REFUSED.none,
  );
  // Pressing twice, or with a lost answer in between, is no error for whoever still has the keys.
  const { shipper: other, id: next } = await written(side, DRAFT);
  const [held, plan] = [other.shelf.held(next), other.shelf.book().written[next]];
  await other.api.remove(next);
  other.shelf.hold(next, held as never);
  other.shelf.change((book) => void Object.assign(book.written, { [next]: plan }));
  await other.api.remove(next);
  expect(other.shelf.held(next)).toBeUndefined();
});

both("the full link opens every try for whoever has it", async (side) => {
  const { shipper, id, of } = await secondTry(side, true);
  const seen = await shipper.api.get(id);
  const link = {
    contract: WAYBILL_PIN.contract,
    waybillIds: [],
    key: seen.key as string,
    sponsor: address("shipper"),
    origin: address("factory"),
    destination: address("clinic"),
    orderHash: orderHash(new TextEncoder().encode(seen.orderFile)),
  };
  const anybody = withPrivateReader({ shared: gone, preview: gone }, side.reader);
  const shared = await anybody.full(link);
  expect(shared).toMatchObject({
    shipmentId: seen.shipmentId,
    ...{ number: "204", orderFile: seen.orderFile, reports: [] },
    shipper: { address: address("shipper"), name: nameOf("shipper") },
  });
  expect(shared.stops).toEqual(seen.stops);
  // Only a company's own page counts on from the ledger that was read last.
  const still = (trips: Trip[]) => trips.map((t) => ({ ...t, seenAt: null }));
  expect(still(shared.trips)).toEqual(still(seen.trips));
  expect(shared.badReports).toBeUndefined();
  const [first] = seen.trips;
  side.chain.set(first?.waybillId as string, { state: "delivered", picked: 1, delivered: side.now() });
  await side.wait(5);
  const filed = await of("hub").api.report(id, await count(side, "hub", first?.waybillId as string));
  expect((await anybody.full(link)).reports).toEqual([
    { ...filed, signer: { address: address("hub"), name: nameOf("hub") } },
  ]);
  // Another key opens nothing.
  expect(await fault(anybody.full({ ...link, key: "ab".repeat(32) }))).toBe(REFUSED.none);
});

both("a report is refused here before it is sent, with the codes of the older kind", async (side) => {
  const { id, of, shipper } = await locked(side);
  await side.wait(5);
  const waybill = liveTrip(await shipper.api.get(id), 1).waybillId as string;
  side.chain.set(waybill, { state: "delivered", picked: 1, delivered: side.now() });
  await side.wait(5);
  const good = await count(side, "hub", waybill, { note: "Wet." });
  const invalid = "422 INVALID_PROOF";
  const as = (who: "hub" | "depot" | "carrier1" | "factory", given: typeof good) =>
    fault(of(who).api.report(id, given));
  expect(await as("hub", { ...good, text: `${good.text} ` })).toBe(invalid);
  expect(await as("hub", { ...good, note: "Dry." })).toBe(invalid);
  const other = good.signature.startsWith("A") ? "B" : "A";
  expect(await as("hub", { ...good, signature: other + good.signature.slice(1) })).toBe(invalid);
  expect(await as("hub", await count(side, "hub", waybill, { role: "giver" }))).toBe(invalid);
  expect(await as("hub", await count(side, "hub", "cd".repeat(32)))).toBe("409 SOURCE_MISMATCH");
  // The depot is a stop of the order, and not one of this trip.
  expect(await as("depot", await count(side, "depot", waybill))).toBe("409 SOURCE_MISMATCH");
  expect(await as("factory", good)).toBe("403 NOT_AUTHORIZED");
  expect(await as("carrier1", good)).toBe("403 NOT_AUTHORIZED");
  expect(await as("factory", await count(side, "factory", waybill, { role: "giver" }))).toBe("done");
  expect(await as("hub", good)).toBe("done");
});

both(
  "a company in the browser that wrote the order has its shipment id, as one of the demo",
  async (side) => {
    const { shipper, id, tokens } = await filled(side);
    const here = browserOf(side, "hub", { shelf: shipper.shelf });
    await here.api.accept(tokens.get("stop:1") as string);
    expect((await here.api.get(id)).shipmentId).toBeNull();
    const lock = await press(deskOf(shipper, deskChain(side)), await shipper.api.get(id));
    expect(lock.answer.kind).toBe("ok");
    await side.wait(5);
    const { shipmentId } = await shipper.api.get(id);
    expect(shipmentId).toMatch(/^[0-9a-f]{64}$/);
    expect(await here.api.get(id)).toMatchObject({ role: "member", privacy: "open", shipmentId });
    const seen = await browserOf(side, "carrier1", { shelf: shipper.shelf }).api.get(id);
    expect(seen).toMatchObject({ privacy: "closed", shipmentId });
    // Everywhere else it is not known, and the server has never heard of it.
    const there = browserOf(side, "hub");
    await there.api.accept(tokens.get("stop:1") as string);
    expect(await there.api.get(id)).toMatchObject({ privacy: "open", shipmentId: null });
  },
);

both("a link that ran out opens nothing, and a new one does", async (side) => {
  const { shipper, id } = await written(side);
  const [old] = await shipper.api.invite(id, [{ slot: "stop:1", label: "Port hub" }]);
  await side.wait(3 * DAY);
  const hub = browserOf(side, "hub");
  for (const work of [hub.api.preview, hub.api.accept])
    expect(await fault(work(old?.token as string))).toBe(REFUSED.late);
  const [link] = await shipper.api.invite(id, [{ slot: "stop:1", label: "Port hub" }]);
  expect(link?.token).not.toBe(old?.token);
  expect((await hub.api.preview(link?.token as string)).mine).toEqual([]);
  await hub.api.accept(link?.token as string);
  // An invitation to a second place says which one the company has already.
  const [next] = await shipper.api.invite(id, [{ slot: "carrier:3", label: "Port hub" }]);
  expect((await hub.api.preview(next?.token as string)).mine).toEqual([{ slot: "stop:1", made: false }]);
  expect((await browserOf(side, "depot").api.preview(next?.token as string)).mine).toEqual([]);
});

test("a name that only the server has comes home, and the server lets go of it", async () => {
  await using w = await world();
  const side = served(w);
  const name = "Harbor Nine";
  await w.post("hub", "/company", { name });
  const shelf = memoryShelf();
  let quiet = false;
  const kept = () => w.get("hub", "/company").then((r) => r.data.name);
  /** The page as it loads: what it has asked before is forgotten. */
  const load = (on = shelf) =>
    withPrivate(
      seatOf("hub"),
      {
        ...olderPart("hub", []),
        company: async () => ({ address: address("hub"), name: await kept() }),
      },
      {
        ...side.wire("hub"),
        forgetName: async () => {
          if (quiet) throw new ShipFault(0, "NO_ANSWER", "Steed is not answering.", true);
          return side.wire("hub").forgetName();
        },
      },
      side.reader,
      on,
      { owns: async () => "yes", makeStop: refuse, signAgain: refuse, fill: refuse },
    );
  // A browser that keeps nothing leaves the name where it is.
  const full = memoryShelf({}, { keeps: () => false });
  expect((await load(full).company()).name).toBe(name);
  await Bun.sleep(5);
  expect(await kept()).toBe(name);

  quiet = true;
  expect(await load().company()).toEqual({ address: address("hub"), name });
  await Bun.sleep(5);
  expect([shelf.book().names, await kept()]).toEqual([{ [address("hub")]: name }, name]);
  // The next page that loads asks again. The name here is the one that counts from now on.
  quiet = false;
  const again = memoryShelf(undefined, { book: shelf.book() });
  await load(again).nameCompany("Harbor Ten");
  expect((await load(again).company()).name).toBe("Harbor Ten");
  await until(async () => (await kept()) === null);
  expect(again.book().named).toEqual([]);
  expect((await load(again).company()).name).toBe("Harbor Ten");
});
test("a name that an older order still shows stays on the server, and this browser knows that", async () => {
  await using w = await world();
  const side = served(w);
  await w.post("hub", "/company", { name: "Harbor Nine" });
  const { id } = await create(w);
  await fill(w, id, [["stop:1", "hub"]]);
  const shelf = memoryShelf();
  const older = {
    ...olderPart("hub", []),
    company: async () => ({ address: address("hub"), name: "Harbor Nine" }),
  };
  const api = withPrivate(seatOf("hub"), older, side.wire("hub"), side.reader, shelf);
  await api.company();
  await until(async () => shelf.book().named.length > 0);
  expect(shelf.book().named).toEqual([address("hub")]);
  expect((await w.get("hub", "/company")).data.name).toBe("Harbor Nine");
});

for (const [name, run] of cases) {
  test(`the server: ${name}`, async () => {
    await using w = await world();
    await run(served(w));
  });
  test(`the pretend server: ${name}`, async () => {
    try {
      await run(pretend());
    } finally {
      silence(0);
    }
  });
}
