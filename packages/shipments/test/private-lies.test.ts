// A server that lies about a private order. It has no key, so it can only change what stands beside a locked box, hold
// back boxes, or give an old one or the box of another place. Whatever it does, nothing is signed for a company, an
// address or an amount that the shipper's own browser does not have in its plan, and no trip is locked twice.
import { expect, test } from "bun:test";
import type { MySeat, OrderFacts, PrivateWire, SeatFacts, TripFacts } from "@steed/sdk/private-wire";
import type { Shipment } from "@steed/sdk/shipment-wire";
import { wholeId } from "../../../apps/web/lib/ship/agreed.ts";
import { sorryWords } from "../../../apps/web/lib/ship/office.ts";
import { memoryShelf } from "../../../apps/web/lib/ship/private/fake-wire.ts";
import { DRAFT } from "../../../apps/web/lib/ship/sample.ts";
import { ShipFault } from "../../../apps/web/lib/ship/types.ts";
import {
  between,
  browserOf,
  deskChain,
  deskOf,
  filled,
  locked,
  nameOf,
  press,
  written,
} from "./private-desk.ts";
import { EVERYBODY, fault, pretend, REFUSED, type Side } from "./private-world.ts";
import { address, type Who } from "./world.ts";

type Lie = (facts: OrderFacts) => OrderFacts;
/** The same server, that changes what it says about an order to one company, in every answer. */
const lying = (side: Side, who: Who, lie: Lie): Side =>
  between(
    side,
    who,
    (wire): Partial<PrivateWire> => ({
      get: async (...given) => lie(await wire.get(...given)),
      waybill: async (...given) => lie(await wire.waybill(...given)),
      forgetWaybill: async (...given) => lie(await wire.forgetWaybill(...given)),
      list: async (before) => {
        const page = await wire.list(before);
        return { ...page, orders: page.orders.map(lie) };
      },
    }),
  );
const seat =
  (slot: string, change: (one: SeatFacts, all: SeatFacts[]) => Partial<SeatFacts>): Lie =>
  (facts) => ({
    ...facts,
    seats: facts.seats?.map((s, _, all) => (s.slot === slot ? { ...s, ...change(s, all) } : s)),
  });
const trip =
  (position: number, change: (one: TripFacts) => Partial<TripFacts>): Lie =>
  (facts) => ({
    ...facts,
    trips: facts.trips.map((t) => (t.position === position ? { ...t, ...change(t) } : t)),
  });
const answerAt = (all: SeatFacts[], slot: string) => all.find((s) => s.slot === slot)?.reply ?? null;
const turned = (box: string | null) =>
  box && `${box.slice(0, -8)}${box.at(-8) === "A" ? "B" : "A"}${box.slice(-7)}`;

const holders = Object.fromEntries(EVERYBODY.map(([slot, who]) => [slot, address(who)]));
/** Every lock that went out is one of the shipper's own plan, and no trip has two. */
function own(sent: ReturnType<typeof deskChain>["sent"]) {
  expect(new Set(sent.map((t) => t.nonce)).size).toBe(sent.length);
  for (const terms of sent) {
    const position = DRAFT.trips.findIndex((t) => BigInt(t.deliveryFee) === terms.delivery_fee) + 1;
    expect(position).toBeGreaterThan(0);
    const plan = DRAFT.trips[position - 1];
    expect(terms).toMatchObject({
      sponsor: address("shipper"),
      carrier: holders[`carrier:${position}`],
      giver: holders[`stop:${position - 1}`],
      receiver: holders[`stop:${position}`],
      pickup_fee: BigInt(plan?.pickupFee ?? -1),
      bonus: BigInt(plan?.bonus ?? -1),
      prove_secs: plan?.proveSecs,
    });
  }
}
/** What came of a press: its answer, or the words that the page shows. */
const pressed = async (desk: ReturnType<typeof deskOf>, get: () => Promise<Shipment>) => {
  try {
    const { answer } = await press(desk, await get());
    return answer.kind === "unmatched" ? `unmatched ${answer.with}` : answer.kind;
  } catch (error) {
    return `${(error as { code?: string }).code}`;
  }
};
/** before: the lie starts before the shipper's browser has read any answer. */
async function against(lie: Lie, before: boolean) {
  const side = pretend();
  const order = await filled(side);
  if (!before) await order.shipper.api.get(order.id);
  const shipper = browserOf(lying(side, "shipper", lie), "shipper", { shelf: order.shipper.shelf });
  const ledger = deskChain(side);
  const desk = deskOf(shipper, ledger);
  const said = await pressed(desk, () => shipper.api.get(order.id));
  own(ledger.sent);
  return { said, sent: ledger.sent, shown: await shipper.api.get(order.id), shipper, order };
}

const PLACES: [string, string, Lie][] = [
  [
    "another company beside an answer",
    "stop:2",
    seat("stop:2", () => ({ company: address("carrier2b") })),
  ],
  [
    "another carrier beside an answer",
    "carrier:2",
    seat("carrier:2", () => ({ company: address("hub") })),
  ],
  [
    "an address that nobody signed for",
    "stop:3",
    seat("stop:3", () => ({ signs: address("carrier2b") })),
  ],
  [
    "the answer of another place",
    "stop:1",
    seat("stop:1", (_, all) => ({ company: address("factory"), reply: answerAt(all, "stop:0") })),
  ],
  [
    "the answer of another carrier",
    "carrier:3",
    seat("carrier:3", (_, all) => ({ company: address("carrier1"), reply: answerAt(all, "carrier:1") })),
  ],
  ["one changed character", "carrier:1", seat("carrier:1", (s) => ({ reply: turned(s.reply) }))],
  ["words instead of a box", "stop:0", seat("stop:0", () => ({ reply: "Alder Vale" }))],
];
for (const [title, slot, lie] of PLACES)
  test(`nothing is signed when a place says something else than its company did: ${title}`, async () => {
    const early = await against(lie, true);
    expect([early.sent, early.said]).toEqual([[], "unmatched plan"]);
    const { invites = [], stops, trips } = early.shown;
    expect(invites.filter((i) => i.bad).map((i) => i.slot)).toEqual([slot]);
    expect(invites.find((i) => i.slot === slot)?.acceptedBy).toBeNull();
    const n = Number(slot.split(":")[1]);
    const empty = slot.startsWith("stop") ? stops[n]?.company : trips[n - 1]?.carrier;
    expect(empty).toBeNull();
    // Later the browser has its company already. It keeps it, and stops where the server names another one.
    const late = await against(lie, false);
    expect(late.shown.invites?.some((i) => i.bad)).toBe(false);
    if (late.said === "ok") expect(late.sent).toHaveLength(3);
    else expect([late.said, late.sent]).toEqual(["ADDRESS_CHANGED", []]);
  });
test("a place that the server leaves empty, or hides, is locked by nobody", async () => {
  for (const lie of [
    seat("carrier:3", () => ({ company: null, reply: null, acceptedAt: null })),
    (facts: OrderFacts) => ({ ...facts, seats: facts.seats?.filter((s) => s.slot !== "stop:3") }),
    (facts: OrderFacts) => ({ ...facts, seats: [] }),
  ]) {
    const { said, sent } = await against(lie, true);
    expect([said, sent]).toEqual(["unmatched plan", []]);
  }
});

test("a company that was removed does not come back with its old answer", async () => {
  const side = pretend();
  const { shipper, id } = await written(side);
  const offer = async (slot: string, who: Who) => {
    const [link] = await shipper.api.invite(id, [{ slot, label: who }]);
    await browserOf(side, who).api.accept(link?.token as string);
  };
  for (const [slot, who] of EVERYBODY) if (slot !== "carrier:2") await offer(slot, who);
  await offer("carrier:2", "carrier2b");
  await shipper.api.get(id);
  const { seats = [] } = await side.wire("shipper").get(id);
  const old = seats.find((s) => s.slot === "carrier:2") as SeatFacts;
  await shipper.api.removeInvite(id, "carrier:2");
  await offer("carrier:2", "carrier2");
  // The first answer once more: in its own round, in the new one, and later than every other.
  const again = { company: old.company, reply: old.reply, removedAt: null, acceptedAt: side.now() + 60 };
  const lies: Lie[] = [
    (facts) => ({
      ...facts,
      seats: [...(facts.seats ?? []).filter((s) => s.slot !== "carrier:2"), { ...old, ...again }],
    }),
    seat("carrier:2", (s) => (s.round === 2 ? again : {})),
    seat("carrier:2", (s) => (s.round === 1 ? again : {})),
  ];
  for (const lie of lies) {
    const { shelf } = shipper;
    const other = browserOf(lying(side, "shipper", lie), "shipper", { shelf });
    const ledger = deskChain(side);
    const seen = await other.api.get(id);
    expect(seen.trips[1]?.carrier?.address).not.toBe(address("carrier2b"));
    expect(await pressed(deskOf(other, ledger), () => other.api.get(id))).not.toBe("ok");
    expect(ledger.sent).toEqual([]);
  }
});

const elsewhere = { ...DRAFT.trips[0], pickupBy: 1_900_000_000, deliverBy: 1_900_003_600, bonus: "1" };
const six = ({ mode: _, ...terms }: typeof elsewhere) => terms as NonNullable<TripFacts["terms"]>;
const WAYBILLS: [string, Lie][] = [
  ["another id", trip(1, () => ({ waybillId: "cd".repeat(32) }))],
  ["other amounts", trip(1, () => ({ terms: six({ ...elsewhere, deliveryFee: "9990000000" }) }))],
  ["other amounts for one that waits", trip(1, () => ({ state: null, terms: six(elsewhere) }))],
  ["another carrier", trip(1, () => ({ carrier: address("carrier2b") }))],
  ["another receiver", trip(1, () => ({ receiver: address("carrier2b") }))],
  ["one that is open already", trip(1, () => ({ state: "open", terms: six(elsewhere) }))],
  ["one that is refunded already", trip(1, () => ({ state: "refunded", terms: six(elsewhere) }))],
  ["no waybill at all", (facts) => ({ ...facts, trips: [] })],
];
for (const [title, lie] of WAYBILLS)
  test(`what is signed is the shipper's own plan, whatever the server says of a waybill: ${title}`, async () => {
    const { shown } = await against(lie, true);
    // A waybill that nobody has seen on the ledger has the amounts of the plan.
    const first = shown.trips[0];
    if (first?.status === "planned" || first?.status === "waiting")
      expect([first.terms.deliveryFee, first.terms.bonus]).toEqual([
        DRAFT.trips[0]?.deliveryFee as string,
        DRAFT.trips[0]?.bonus as string,
      ]);
  });

test("a server that has forgotten the locks, or calls a moving trip cold, brings no second lock", async () => {
  for (const lie of [
    (facts: OrderFacts) => ({ ...facts, trips: [] }),
    (facts: OrderFacts) => ({ ...facts, trips: facts.trips.map((t) => ({ ...t, state: null })) }),
    trip(1, () => ({ state: "refunded", closedAt: 1 })),
    trip(1, () => ({ state: "cold", closedAt: 1 })),
  ]) {
    const side = pretend();
    const { shipper, id, ledger } = await locked(side);
    await side.wait(5);
    const first = (await shipper.api.get(id)).trips[0]?.waybillId as string;
    side.chain.set(first, { state: "moving", picked: side.now() });
    await side.wait(5);
    const other = browserOf(lying(side, "shipper", lie), "shipper", { shelf: shipper.shelf });
    const desk = deskOf(other, ledger);
    await pressed(desk, () => other.api.get(id));
    expect(ledger.sent).toHaveLength(3);
    // Even one that is planned again, because the server calls it refunded.
    const seen = await other.api.get(id);
    const { terms, attempt } = seen.trips[0] as Shipment["trips"][number];
    const to = { ...terms, pickupBy: 600, deliverBy: 1200 };
    const planned = await fault(
      other.api.saveTrip(id, 1, { attempt: attempt + 1, terms: to, newCarrier: false, giver: "stop" }),
    );
    const said = await pressed(desk, () => other.api.get(id));
    if (planned === "done") expect(said).toBe("unmatched ledger");
    expect(ledger.sent).toHaveLength(3);
  }
});

/** What a company's own places say, changed. */
const mine =
  (change: (place: MySeat) => Partial<MySeat>): Lie =>
  (facts) => ({ ...facts, mine: facts.mine.map((m) => ({ ...m, ...change(m) })) });
test("a company is shown its own page, or what it had of it before, or nothing", async () => {
  const side = pretend();
  const { shipper, id, of } = await locked(side);
  await side.wait(5);
  const right = await of("carrier2").api.get(id);
  expect(right.privacy).toBe("open");
  const page = async (who: Who) => (await side.wire(who).get(id)).mine[0]?.page ?? null;
  const [other, stop] = [await page("carrier1"), await page("hub")];
  const lies: Lie[] = [
    mine(() => ({ page: other, pageRevision: 99 })),
    mine(() => ({ page: stop, slot: "stop:1", pageRevision: 99 })),
    mine((m) => ({ page: turned(m.page) })),
    mine(() => ({ page: null })),
  ];
  for (const lie of lies) {
    const changed = lying(side, "carrier2", lie);
    // In its own browser: what it had. In a new one with the same link: nothing at all.
    const had = await browserOf(changed, "carrier2", { shelf: of("carrier2").shelf }).api.get(id);
    if (had.privacy === "open") expect(had).toEqual(right);
    else expect(had.stops).toEqual([]);
    const shelf = structuredClone(of("carrier2").shelf.book());
    for (const entry of shelf.taken[id] ?? []) entry.page = null;
    const bare = browserOf(changed, "carrier2", {
      shelf: memoryShelf({}, { book: shelf }),
    });
    const closed = await bare.api.get(id);
    expect([closed.privacy, closed.number, closed.goods, closed.stops]).toEqual(["closed", "", [], []]);
  }
  // An older page of its own takes nothing back.
  const early = await page("carrier3");
  const { giver } = (await of("carrier3").api.get(id)).trips[0] as Shipment["trips"][number];
  await shipper.api.nameCompany("Alder Vale Two");
  await shipper.api.get(id);
  const now = await of("carrier3").api.get(id);
  expect(now.shipper.name).toBe("Alder Vale Two");
  const back = lying(
    side,
    "carrier3",
    mine(() => ({ page: early })),
  );
  const after = await browserOf(back, "carrier3", { shelf: of("carrier3").shelf }).api.get(id);
  expect([after.shipper.name, after.trips[0]?.giver]).toEqual(["Alder Vale Two", giver ?? null]);
});

test("the carrier's name on a plan comes from its own locked answer, and no server can swap two of them", async () => {
  const side = pretend();
  const { shipper, id } = await filled(side);
  const swap: Lie = (facts) => {
    const [one, two] = ["carrier:1", "carrier:2"].map((slot) =>
      facts.seats?.find((s) => s.slot === slot),
    );
    return {
      ...facts,
      seats: facts.seats?.map((s) =>
        s.slot === "carrier:1" && two
          ? { ...s, company: two.company, reply: two.reply }
          : s.slot === "carrier:2" && one
            ? { ...s, company: one.company, reply: one.reply }
            : s,
      ),
    };
  };
  const names = (seen: Shipment) =>
    seen.trips.map((t) => t.carrier && [t.carrier.address, t.carrier.name]);
  const right = (["carrier1", "carrier2", "carrier3"] as const).map((who) => [
    address(who),
    nameOf(who),
  ]);
  // Read for the first time from such a server, the two places stay empty.
  const fresh = browserOf(lying(side, "shipper", swap), "shipper", { shelf: shipper.shelf });
  expect(names(await fresh.api.get(id))).toEqual([null, null, right[2] as [string, string]]);
  const honest = pretend();
  const again = await filled(honest);
  expect(names(await again.shipper.api.get(again.id))).toEqual(right as [string, string][]);
  // Read once, they stay what they were.
  const later = browserOf(lying(honest, "shipper", swap), "shipper", { shelf: again.shipper.shelf });
  expect(names(await later.api.get(again.id))).toEqual(right as [string, string][]);
});

test("an invitation is one from the company that its page names", async () => {
  const side = pretend();
  const { shipper, id } = await written(side);
  const [link] = await shipper.api.invite(id, [{ slot: "stop:1", label: "x" }]);
  const token = link?.token as string;
  const changed = (change: object): Side => ({
    ...side,
    reader: {
      ...side.reader,
      invite: async (asked) => ({ ...(await side.reader.invite(asked)), ...change }) as never,
    },
  });
  for (const change of [
    { shipper: address("clinic") },
    { ref: `p${"0".repeat(32)}` },
    { slot: "stop:2" },
    { round: 2 },
  ]) {
    const { api, shelf } = browserOf(changed(change), "hub");
    for (const work of [api.preview(token), api.accept(token)])
      expect(await fault(work)).toBe("409 DAMAGED");
    expect(shelf.book().taken).toEqual({});
  }
  expect((await browserOf(side, "hub").api.preview(token)).shipper.address).toBe(address("shipper"));
});

test("an order is sealed and linked under its own id and key alone", async () => {
  const side = pretend();
  const { shipper, id } = await filled(side);
  const seen = await shipper.api.get(id);
  const whole = wholeId(seen, seen.key as string, address("shipper")) as string;
  const other = "ab".repeat(32);
  const no = "409 SOURCE_MISMATCH";
  // Before this browser has fixed the id, nothing is sealed or registered.
  expect(await fault(shipper.api.seal(id, seen.key as string, whole))).toBe(no);
  expect(await fault(shipper.api.link(id, 1, 0, other))).toBe(no);
  const { shelf } = shipper;
  const held = shelf.held(id);
  if (!held?.order) throw Error("The order is gone");
  const { order } = held;
  shelf.hold(id, { ...held, order, sealed: other });
  expect(await fault(shipper.api.link(id, 1, 0, other))).toBe(no);
  expect(await fault(shipper.api.seal(id, seen.key as string, other))).toBe(no);
  shelf.hold(id, { ...held, order, sealed: whole });
  expect(await fault(shipper.api.seal(id, other, whole))).toBe(no);
  expect(await fault(shipper.api.seal(id, seen.key as string, other))).toBe(no);
  expect((await shipper.api.seal(id, seen.key as string, whole)).shipmentId).toBe(whole);
  expect((await side.wire("shipper").get(id)).trips).toEqual([]);
});

test("an answer for another company is thrown away, and changes nothing in this browser", async () => {
  const side = pretend();
  const { shipper, id, of } = await filled(side);
  const before = structuredClone(shipper.shelf.book());
  const other: Lie = (facts) => ({ ...facts, me: address("hub") });
  const changed = browserOf(lying(side, "shipper", other), "shipper", { shelf: shipper.shelf });
  for (const work of [
    () => changed.api.get(id),
    () => changed.api.invite(id, [{ slot: "stop:1", label: "x" }]),
  ])
    expect(await fault(work())).toBe("409 OTHER_COMPANY");
  expect(shipper.shelf.book()).toEqual(before);
  expect(await fault(browserOf(side, "hub", { shelf: shipper.shelf }).api.savePlan(id, 0, DRAFT))).toBe(
    REFUSED.none,
  );
  expect((await of("hub").api.get(id)).me).toBe(address("hub"));
});

test("an answer without the shape of one changes nothing, and is said in plain words", async () => {
  const side = pretend();
  const { shipper, id, of, tokens } = await locked(side);
  await side.wait(5);
  const before = structuredClone(shipper.shelf.book());
  const wrong = (change: object) => (facts: OrderFacts) => ({ ...facts, ...change }) as OrderFacts;
  const first = (change: object) => trip(1, () => change as Partial<TripFacts>);
  const lies: Lie[] = [
    () => ({ me: address("shipper") }) as OrderFacts,
    wrong({ ref: "another" }),
    wrong({ role: "admin" }),
    wrong({ shipper: "Alder Vale" }),
    wrong({ updatedAt: "now" }),
    wrong({ ledger: null }),
    wrong({ trips: {} }),
    wrong({ seats: [{ slot: "stop:1" }] }),
    wrong({ mine: null }),
    wrong({ reports: [{ box: 1 }] }),
    first({ state: "won" }),
    first({ waybillId: "x" }),
    first({ carrier: null }),
    first({ terms: { pickupFee: 1 } }),
    first({ pickedAt: -1 }),
  ];
  for (const lie of lies) {
    const { api } = browserOf(lying(side, "shipper", lie), "shipper", { shelf: shipper.shelf });
    for (const work of [api.get(id), api.list()])
      await expect(work).rejects.toMatchObject({
        code: "BAD_ANSWER",
        message: "Steed gave an answer that this page cannot read. Load it again.",
      });
  }
  for (const change of [{ reply: 7 }, { acceptedAt: "9" }, { signs: "x" }]) {
    const lie = seat("stop:1", () => change as unknown as Partial<SeatFacts>);
    const { api } = browserOf(lying(side, "shipper", lie), "shipper", { shelf: shipper.shelf });
    expect(await fault(api.get(id))).toBe("502 BAD_ANSWER");
  }
  expect(shipper.shelf.book()).toEqual(before);
  // The same for whoever is invited, and for a link's reader.
  const nothing = {
    invite: async () => ({}),
    full: async () => ({}),
    result: async () => ({}),
  } as never;
  const token = tokens.get("stop:1") as string;
  const guest = browserOf({ ...side, reader: nothing }, "hub");
  for (const work of [guest.api.preview(token), guest.api.accept(token)])
    expect(await fault(work)).toBe("502 BAD_ANSWER");
  const odd = between(side, "hub", () => ({ open: async () => ({ ref: id, seat: {} }) as never }));
  expect(await fault(browserOf(odd, "hub").api.accept(token))).toBe("502 BAD_ANSWER");
  expect((await of("hub").api.get(id)).privacy).toBe("open");
});
test("the server's refusals are said in the words of an order", async () => {
  const side = pretend();
  const { shipper, id } = await filled(side);
  const said = async (code: string, status: number) => {
    const refusing = between(side, "shipper", () => ({
      get: async () => {
        throw new ShipFault(status, code, "This record is unavailable.");
      },
    }));
    const { api } = browserOf(refusing, "shipper", { shelf: shipper.shelf });
    return api.get(id).then(
      () => "",
      (error: Error) => error.message,
    );
  };
  expect(await said("NOT_FOUND", 404)).toBe("There is no shipment here for this company.");
  expect(await said("ALREADY_APPLIED", 409)).toBe("This cannot change any more. Load the page again.");
  expect(await said("LIMIT_EXCEEDED", 429)).toStartWith("An order has a limit");
  expect(await said("SOMETHING_NEW", 409)).toBe("This record is unavailable.");
  const full = between(side, "shipper", () => ({
    create: async () => {
      throw new ShipFault(
        429,
        "LIMIT_EXCEEDED",
        "The service has reached a limit. Try again later.",
        true,
      );
    },
  }));
  const { api, shelf } = browserOf(full, "shipper");
  await expect(api.create(DRAFT, "one too many")).rejects.toMatchObject({
    code: "TOO_MANY",
    message: expect.stringContaining("A company can send 10 a day"),
  });
  expect(shelf.book().written).toEqual({});
  // A server that has no such route misses no order: it only does not take one.
  const older = between(side, "shipper", () => ({
    create: async () => {
      throw new ShipFault(404, "NOT_FOUND", "This record is unavailable.");
    },
  }));
  const sorry = await browserOf(older, "shipper")
    .api.create(DRAFT, "one")
    .catch((error: unknown) => sorryWords(error, "Alder Vale Medical"));
  expect(sorry).toMatchObject({ head: "Steed is not answering." });
});

test("a server that has no private orders still shows the older ones, and says so to whoever has a private one", async () => {
  const side = pretend();
  const { shipper } = await filled(side);
  const down = (who: Who) =>
    between(side, who, () => ({
      list: async () => {
        throw new ShipFault(
          503,
          "SERVICE_UNAVAILABLE",
          "The service is unavailable. Try again later.",
          true,
        );
      },
    }));
  const stranger = browserOf(down("carrier2b"), "carrier2b");
  expect(await stranger.api.list()).toMatchObject({ shipments: [], next: null });
  const has = browserOf(down("shipper"), "shipper", { shelf: shipper.shelf });
  expect(await fault(has.api.list())).toBe("503 SERVICE_UNAVAILABLE");
});
