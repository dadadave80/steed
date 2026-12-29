// SPDX-License-Identifier: Apache-2.0
// The reader's check, against a ledger held in memory. One test for each run of the Testnet rehearsal, with the
// verdict it had there, and one for each line of the protocol's attack table (13.10). Nothing here reaches a network.
import { expect, test } from "bun:test";
import { parseReport, reportText, type ShipmentLink, shipmentId, tripNonce } from "@steed/sdk/shipment";
import { checkShipment, type ShipmentCheck } from "@steed/sdk/shipment-check";
import { waybillId } from "@steed/sdk/waybill";
import type { Answer, Chain, Waybill, WaybillState, WaybillTerms } from "@steed/sdk/waybill-types";
import v from "./fixtures/shipment-vectors.json";

const CONTRACT = v.contract.address;
const P = Object.fromEntries(Object.entries(v.parties).map(([name, p]) => [name, p.address])) as Record<
  keyof typeof v.parties,
  string
>;
const [A, B, C, D] = [P.carrier1, P.carrier2, P.carrier3, P.carrier2b];
// An account that belongs to nobody in the shipment.
const STRANGER = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const T = 1_800_000_000;
const XLM = 10_000_000n;
const MISSING = "The numbers are wrong or a trip is not shown";

type End =
  | "open"
  | "moving"
  | "delivered"
  | "cold"
  | "warm"
  | "no-proof"
  | "not-delivered"
  | "withdrawn"
  | "expired";
const STATE: Record<End, WaybillState> = {
  open: "Open",
  moving: "Moving",
  delivered: "Delivered",
  cold: "Cold",
  warm: "Warm",
  "no-proof": "Refunded",
  "not-delivered": "Refunded",
  withdrawn: "Refunded",
  expired: "Refunded",
};
/** A waybill as the contract would hold it: picked up at `at`, signed for 20 seconds later. */
function held(terms: WaybillTerms, end: End, at: number): Waybill {
  const picked = end === "open" || end === "withdrawn" || end === "expired" ? 0 : at;
  const delivered = ["delivered", "cold", "warm", "no-proof"].includes(end) ? at + 20 : 0;
  const closed = {
    open: 0,
    moving: 0,
    delivered: 0,
    cold: delivered + 5,
    warm: delivered + 5,
    "no-proof": delivered + terms.prove_secs,
    "not-delivered": Number(terms.deliver_by),
    withdrawn: Number(terms.pickup_by) - 20,
    expired: Number(terms.pickup_by),
  }[end];
  return {
    id: waybillId(terms, CONTRACT),
    terms,
    state: STATE[end],
    picked_at: picked,
    delivered_at: delivered,
    closed_at: closed,
    root: end === "cold" || end === "warm" ? "11".repeat(32) : null,
  };
}
type Search = { found?: string[]; complete?: boolean; silent?: boolean };
type Asked = { at?: number; ids?: string[]; search?: Search };
const ok = <T>(value: T): Answer<T> => ({ kind: "ok", value });
const SILENT = { kind: "silent", why: "down" } as const;
/** The three reads the check is allowed. The search finds every waybill of the shipper unless told otherwise. */
function ledger(waybills: Waybill[], o: Asked = {}) {
  const calls: string[] = [];
  const chain: Pick<Chain, "time" | "read" | "opened"> = {
    async time() {
      calls.push("time");
      return ok({ ledger: 7, at: o.at ?? T + 5000 });
    },
    async read(ids) {
      calls.push("read");
      return ok(ids.map((id) => waybills.find((w) => w.id === id) ?? null));
    },
    async opened(sponsor) {
      calls.push("opened");
      if (o.search?.silent) return SILENT;
      const mine = waybills.filter((w) => w.terms.sponsor === sponsor).map((w) => w.id);
      return ok({ ids: o.search?.found ?? mine, complete: o.search?.complete ?? true });
    },
  };
  return { chain, calls };
}
type Over = Partial<
  Pick<WaybillTerms, "carrier" | "giver" | "receiver" | "sponsor" | "logger" | "nonce">
> & {
  at?: number;
};
/** One shipment and the three legs of the sample: factory to hub, hub to depot, depot to clinic. */
function shipment(over: Partial<Omit<ShipmentLink, "waybillIds" | "contract">> = {}) {
  const base = {
    key: v.shipment.key,
    sponsor: P.shipper,
    origin: P.factory,
    destination: P.clinic,
    orderHash: v.shipment.order_hash,
    ...over,
  };
  const id = shipmentId(base);
  const legs = [
    [A, base.origin, P.hub],
    [B, P.hub, P.depot],
    [C, P.depot, base.destination],
  ] as const;
  /** Trip `index`, try `attempt + 1`, planned for 100 seconds after the trip before it. */
  const made = (
    index: number,
    attempt: number,
    end: End,
    { at = T + 100 * index, ...terms }: Over = {},
  ) => {
    const [carrier, giver, receiver] = legs[index - 1]!;
    return held(
      {
        nonce: tripNonce(base.key, id, index, attempt),
        sponsor: base.sponsor,
        carrier,
        giver,
        receiver,
        logger: (index * 16 + attempt).toString(16).padStart(64, "0"),
        pickup_fee: 10n * XLM,
        delivery_fee: 50n * XLM,
        bonus: 20n * XLM,
        pickup_by: BigInt(at + 30),
        deliver_by: BigInt(at + 90),
        prove_secs: 60,
        ...terms,
      },
      end,
      at,
    );
  };
  const link = (waybills: Waybill[], ids?: string[]): ShipmentLink => ({
    contract: CONTRACT,
    ...base,
    waybillIds: ids ?? waybills.map((w) => w.id),
  });
  const check = (waybills: Waybill[], o: Asked = {}) =>
    checkShipment(id, link(waybills, o.ids), ledger(waybills, o).chain, CONTRACT);
  return { id, base, made, link, check };
}
const S = shipment();
const whole = () => [S.made(1, 0, "cold"), S.made(2, 0, "warm"), S.made(3, 0, "cold")];
const HOLDS = {
  onLedger: "holds",
  oneShipment: "holds",
  custody: "holds",
  destination: "holds",
  money: "holds",
  results: "holds",
  hidden: "holds",
} as const;
const shown = (c: ShipmentCheck) => c.tries.map((t) => `${t.index}.${t.attempt + 1} ${t.waybill.state}`);
const gap = (trip: string, holder: string, giver: string) =>
  `Gap before ${trip}: the box was with ${holder}, but ${giver} handed it over`;

// The four that must be exact.

test("no member at all fails with: None of these waybills belongs to this shipment", async () => {
  const theirs = shipment({ key: "4c".repeat(32) });
  const others = [theirs.made(1, 0, "cold"), theirs.made(2, 0, "cold"), theirs.made(3, 0, "cold")];
  const c = await checkShipment(S.id, S.link(others), ledger(others).chain, CONTRACT);
  expect(c.state).toBe("fails");
  expect(c.faults).toEqual(["None of these waybills belongs to this shipment"]);
  expect(c.tries).toEqual([]);
  expect(c.box).toBeNull();
  expect(c.dropped).toEqual(
    others.map((w) => ({ id: w.id, why: "Its nonce belongs to no trip of this shipment" })),
  );
  expect(c.rows).toMatchObject({ oneShipment: "does-not-hold", custody: "does-not-hold" });
  // With no waybill of its own, the check cannot say that none is hidden.
  expect(c.rows.hidden).toBe("cannot-check");
  // The same for ids the contract does not hold, and for the rehearsal's other four links.
  const absent = await S.check([], { ids: ["ab".repeat(32)] });
  expect([absent.state, absent.faults]).toEqual([
    "fails",
    ["None of these waybills belongs to this shipment"],
  ]);
  expect(absent.dropped).toEqual([{ id: "ab".repeat(32), why: "Not on the ledger" }]);
  expect(absent.rows.onLedger).toBe("does-not-hold");
  expect(absent.rows.hidden).toBe("cannot-check");
  const real = whole();
  for (const other of [
    { orderHash: v.negatives.changed_order.order_hash },
    { destination: P.hub },
    { key: "4c".repeat(32) },
    { sponsor: STRANGER },
  ]) {
    const wrong = shipment(other);
    const read = await checkShipment(wrong.id, wrong.link(real), ledger(real).chain, CONTRACT);
    expect([read.state, read.faults]).toEqual([
      "fails",
      ["None of these waybills belongs to this shipment"],
    ]);
  }
});

test("a link without trip 3 is so-far, never arrived", async () => {
  const [one, two, three] = whole() as [Waybill, Waybill, Waybill];
  const cut = [one.id, two.id];
  const depot = { with: P.depot, since: two.delivered_at };
  // Every kind of search that does not find trip 3: none, one that failed, one cut short, and one whose seven
  // days no longer reach back to these trips.
  for (const search of [
    { silent: true },
    { found: [], complete: false },
    { found: cut, complete: false },
    { found: [], complete: true },
  ]) {
    const c = await S.check([one, two, three], { ids: cut, search });
    expect(c.state).toBe("so-far");
    expect(c.box).toEqual(depot);
    expect(shown(c)).toEqual(["1.1 Cold", "2.1 Warm"]);
    expect(c.rows).toEqual({ ...HOLDS, destination: "does-not-hold", hidden: "cannot-check" });
    expect([c.faults, c.notes]).toEqual([[], []]);
  }
  // Trip 3 was never opened: the search covers both trips and finds nothing more. Still not arrived.
  const early = await S.check([one, two], { ids: cut });
  expect([early.state, early.box, early.rows.hidden]).toEqual(["so-far", depot, "holds"]);
  // The search finds trip 3. Then the reader shows it, says the link left it out, and checks the lot.
  const found = await S.check([one, two, three], { ids: cut });
  expect(shown(found)).toEqual(["1.1 Cold", "2.1 Warm", "3.1 Cold"]);
  expect(found.notes).toEqual(["The link did not list trip 3, try 1. The search found it"]);
  expect(found.rows.hidden).toBe("does-not-hold");
  expect(found.state).toBe("arrived");
});

test("a twin is a note unless both were picked up", async () => {
  const twin = (end: End, at?: number) => S.made(2, 0, end, { carrier: D, logger: "77".repeat(32), at });
  const said = "Two waybills claim to be trip 2, try 1";
  for (const end of ["open", "withdrawn", "expired"] as const) {
    const c = await S.check([...whole(), twin(end)]);
    expect([c.state, c.faults, c.notes]).toEqual(["arrived", [], [said]]);
    expect(c.rows).toEqual(HOLDS);
    expect(shown(c).filter((line) => line.startsWith("2.1"))).toHaveLength(2);
  }
  // The box moved on the twin and not on the other one: still a note.
  const moved = await S.check([
    S.made(1, 0, "cold"),
    S.made(2, 0, "withdrawn"),
    twin("cold"),
    S.made(3, 0, "cold"),
  ]);
  expect([moved.state, moved.faults, moved.notes]).toEqual(["arrived", [], [said]]);
  // A box was picked up on both.
  const both = await S.check([...whole(), twin("cold", T + 230)]);
  expect(both.state).toBe("fails");
  expect(both.faults[0]).toBe(said);
  expect(both.notes).toEqual([]);
  expect(both.rows).toMatchObject({ oneShipment: "does-not-hold", custody: "does-not-hold" });
});

test("a silent chain is unread, never fails", async () => {
  const waybills = whole();
  const unread: ShipmentCheck = {
    state: "unread",
    rows: {
      onLedger: "cannot-check",
      oneShipment: "cannot-check",
      custody: "cannot-check",
      destination: "cannot-check",
      money: "cannot-check",
      results: "cannot-check",
      hidden: "cannot-check",
    },
    tries: [],
    box: null,
    faults: [],
    notes: [],
    dropped: [],
  };
  for (const why of ["busy", "down", "timeout"] as const)
    for (const dead of ["time", "read", "both"]) {
      const { chain } = ledger(waybills);
      const silent = async () => ({ kind: "silent", why }) as const;
      if (dead !== "read") chain.time = silent;
      if (dead !== "time") chain.read = silent;
      expect(await checkShipment(S.id, S.link(waybills), chain, CONTRACT)).toEqual(unread);
    }
  // A read that throws is no answer either.
  const { chain } = ledger(waybills);
  chain.read = async () => {
    throw Error("offline");
  };
  expect(await checkShipment(S.id, S.link(waybills), chain, CONTRACT)).toEqual(unread);
  // Only the search is silent: everything else is checked, and nothing is said about hidden waybills.
  const partly = await S.check(waybills, { search: { silent: true } });
  expect([partly.state, partly.rows]).toEqual(["arrived", { ...HOLDS, hidden: "cannot-check" }]);
  // The search found waybills that cannot then be read.
  const late = ledger(waybills);
  let reads = 0;
  const read = late.chain.read;
  late.chain.read = async (ids) => (reads++ ? SILENT : read(ids));
  const cut = await checkShipment(S.id, S.link(waybills, [waybills[0]!.id]), late.chain, CONTRACT);
  expect([cut.state, cut.rows.hidden, shown(cut)]).toEqual(["so-far", "cannot-check", ["1.1 Cold"]]);
});

test("a read that is behind the search is no answer", async () => {
  // The search and the read can be answered by two nodes. A waybill named in an Opened event exists, so a
  // read that does not hold it is an old read. It is not a fault, and it does not show that nothing is hidden.
  const [one, two, three] = whole() as [Waybill, Waybill, Waybill];
  const all = [one.id, two.id, three.id];
  // The search finds trip 3, and the read of it comes back empty.
  const lagging = await S.check([one, two], { ids: [one.id, two.id], search: { found: all } });
  expect([lagging.state, shown(lagging)]).toEqual(["so-far", ["1.1 Cold", "2.1 Warm"]]);
  expect(lagging.rows.hidden).toBe("cannot-check");
  expect([lagging.faults, lagging.notes, lagging.dropped]).toEqual([[], [], []]);
  // The search finds trips 2 and 3, and only trip 3 can be read. Trip 2 is not said to be missing.
  const half = await S.check([one, three], { ids: [one.id], search: { found: all } });
  expect([half.state, shown(half), half.rows.hidden]).toEqual(["so-far", ["1.1 Cold"], "cannot-check"]);
  expect([half.faults, half.notes]).toEqual([[], []]);
  // The search finds a waybill the link lists, and the read of it comes back empty.
  for (const read of [[], [two, three]]) {
    const old = await S.check(read, { ids: all, search: { found: all } });
    expect(old.state).toBe("unread");
    expect(Object.values(old.rows)).toEqual(Array(7).fill("cannot-check"));
    expect([old.tries, old.faults, old.notes, old.dropped]).toEqual([[], [], [], []]);
  }
  // An id that no event names and no read holds is still said to be missing.
  const never = await S.check([one, two, three], { ids: [...all, "ab".repeat(32)] });
  expect(never.dropped).toEqual([{ id: "ab".repeat(32), why: "Not on the ledger" }]);
  expect([never.state, never.rows.onLedger]).toEqual(["arrived", "does-not-hold"]);
});

// The eleven runs of the rehearsal, each with the verdict the rehearsal's reader gave.

test("run probe2: a delivery and the next pickup in one ledger second, arrived", async () => {
  const c = await S.check([
    S.made(1, 0, "cold"),
    S.made(2, 0, "cold", { at: T + 120 }),
    S.made(3, 0, "cold"),
  ]);
  expect(c.state).toBe("arrived");
  expect(c.rows).toEqual(HOLDS);
  expect(c.notes).toEqual([
    "Trip 2, try 1 was picked up in the same ledger second as the delivery before it",
  ]);
});

test("run whole: eight companies, cold, warm, cold, arrived", async () => {
  const c = await S.check(whole());
  expect(c).toEqual({
    state: "arrived",
    rows: HOLDS,
    tries: whole().map((waybill, n) => ({ index: n + 1, attempt: 0, waybill })),
    box: { with: P.clinic, since: T + 320 },
    faults: [],
    notes: [],
    dropped: [],
  });
});

test("run seven: the shipper is also the factory, arrived", async () => {
  const seven = shipment({ origin: P.shipper });
  const c = await seven.check([
    seven.made(1, 0, "cold"),
    seven.made(2, 0, "warm"),
    seven.made(3, 0, "cold"),
  ]);
  expect([c.state, c.rows, c.faults]).toEqual(["arrived", HOLDS, []]);
  expect(c.notes).toEqual([`One address has 2 roles (shipper, stop): ${P.shipper}`]);
});

test("run withdrawn: trip 2 withdrawn and opened again with another carrier, arrived", async () => {
  const c = await S.check([
    S.made(1, 0, "cold"),
    S.made(2, 0, "withdrawn"),
    S.made(2, 1, "cold", { carrier: D, at: T + 230 }),
    S.made(3, 0, "cold", { at: T + 330 }),
  ]);
  expect([c.state, c.rows, c.faults, c.notes]).toEqual(["arrived", HOLDS, [], []]);
  expect(shown(c)).toEqual(["1.1 Cold", "2.1 Refunded", "2.2 Cold", "3.1 Cold"]);
});

test("run expired: nobody came for trip 2, a second try, arrived", async () => {
  const waybills = [
    S.made(1, 0, "cold"),
    S.made(2, 0, "expired"),
    S.made(2, 1, "cold", { carrier: D, at: T + 260 }),
    S.made(3, 0, "cold", { at: T + 360 }),
  ];
  const c = await S.check(waybills);
  expect([c.state, c.rows, c.faults, c.notes]).toEqual(["arrived", HOLDS, [], []]);
  // Before anyone sends the refund the first try is still Open on the ledger. It can no longer be picked up.
  const waiting = await S.check(
    [waybills[0]!, S.made(2, 0, "open"), S.made(3, 0, "open", { at: T + 360 })],
    {
      at: T + 240,
    },
  );
  expect([waiting.state, waiting.box, waiting.notes]).toEqual([
    "so-far",
    { with: P.hub, since: T + 120 },
    [],
  ]);
});

test("run late: trip 2 ran out and the same carrier started again, trip 3 opened again, arrived", async () => {
  const c = await S.check([
    S.made(1, 0, "cold"),
    S.made(2, 0, "not-delivered"),
    S.made(2, 1, "no-proof", { at: T + 300 }),
    S.made(3, 0, "expired", { at: T + 280 }),
    S.made(3, 1, "cold", { at: T + 400 }),
  ]);
  expect([c.state, c.rows, c.faults]).toEqual(["arrived", HOLDS, []]);
  expect(c.notes).toEqual(["Trip 2, try 2 is a restart. The same carrier kept the box"]);
  expect(c.box).toEqual({ with: P.clinic, since: T + 420 });
  // The same carrier may also be handed the box again by the shipper.
  const again = await S.check([
    S.made(1, 0, "cold"),
    S.made(2, 0, "not-delivered"),
    S.made(2, 1, "cold", { at: T + 300, giver: P.shipper }),
  ]);
  expect([again.state, again.faults]).toEqual(["so-far", []]);
  // Nobody else can: a restart names the giver of the trip that ran out, or the shipper.
  for (const giver of [P.depot, P.factory, STRANGER]) {
    const handed = await S.check([
      S.made(1, 0, "cold"),
      S.made(2, 0, "not-delivered"),
      S.made(2, 1, "cold", { at: T + 300, giver }),
    ]);
    expect([handed.state, handed.faults]).toEqual(["fails", [gap("Trip 2, try 2", B, giver)]]);
    expect(handed.notes.some((note) => note.includes("restart"))).toBe(false);
  }
  // It is a gap when the second try starts while the first could still be signed for.
  const early = await S.check([
    S.made(1, 0, "cold"),
    S.made(2, 0, "not-delivered"),
    S.made(2, 1, "cold", { at: T + 250 }),
  ]);
  expect(early.faults).toEqual(["Two trips were live for one box before Trip 2, try 2"]);
});

test("run handed: carrier B gave up and carrier D took the box from B, arrived", async () => {
  const waybills = [
    S.made(1, 0, "cold"),
    S.made(2, 0, "not-delivered"),
    S.made(2, 1, "cold", { carrier: D, giver: B, at: T + 300 }),
    S.made(3, 0, "cold", { at: T + 400 }),
  ];
  const c = await S.check(waybills);
  expect([c.state, c.rows, c.faults]).toEqual(["arrived", HOLDS, []]);
  expect(c.notes).toEqual([`One address has 2 roles (carrier, stop): ${B}`]);
  // While carrier B still holds the box.
  const before = await S.check([waybills[0]!, waybills[1]!, S.made(3, 0, "open", { at: T + 400 })], {
    at: T + 295,
  });
  expect([before.state, before.box]).toEqual(["so-far", { with: B, since: T + 200 }]);
});

test("run dock: no proof for trip 2 and the clinic refused trip 3, no gap so far", async () => {
  const c = await S.check([
    S.made(1, 0, "cold"),
    S.made(2, 0, "no-proof"),
    S.made(3, 0, "not-delivered"),
  ]);
  expect(c.state).toBe("so-far");
  expect(c.rows).toEqual({ ...HOLDS, destination: "does-not-hold" });
  expect(c.box).toEqual({ with: C, since: T + 300 });
  expect([c.faults, c.notes]).toEqual([[], []]);
});

test("run order: trip 3 picked up before trip 2, does not check", async () => {
  const c = await S.check([
    S.made(1, 0, "cold"),
    S.made(2, 0, "cold", { at: T + 160 }),
    S.made(3, 0, "cold", { at: T + 150 }),
  ]);
  expect(c.state).toBe("fails");
  expect(c.faults).toEqual([
    gap("Trip 3, try 1", P.hub, P.depot),
    `Trip 3, try 1 came after trip 1. ${MISSING}`,
    gap("Trip 2, try 1", P.clinic, P.hub),
    `Trip 2, try 1 is out of order: picked up at ${T + 160}, before the last signature at ${T + 170}`,
    `Trip 2, try 1 came after trip 3. ${MISSING}`,
  ]);
  expect(c.rows).toEqual({ ...HOLDS, custody: "does-not-hold", destination: "does-not-hold" });
});

test("run numbers: two trip numbers swapped and a twin of trip 1, does not check", async () => {
  const c = await S.check([
    S.made(1, 0, "cold"),
    S.made(1, 0, "withdrawn", { carrier: D, logger: "77".repeat(32) }),
    S.made(3, 0, "cold", { carrier: B, giver: P.hub, receiver: P.depot, at: T + 200 }),
    S.made(2, 0, "cold", { carrier: C, giver: P.depot, receiver: P.clinic, at: T + 300 }),
  ]);
  expect(c.state).toBe("fails");
  expect(c.faults).toEqual([
    `Trip 3, try 1 came after trip 1. ${MISSING}`,
    `Trip 2, try 1 came after trip 3. ${MISSING}`,
  ]);
  expect(c.notes).toEqual(["Two waybills claim to be trip 1, try 1"]);
  // The box did reach the clinic, hand to hand. The numbers inside the signed terms are what is wrong.
  expect(c.rows).toEqual({ ...HOLDS, custody: "does-not-hold" });
  expect(c.box).toEqual({ with: P.clinic, since: T + 320 });
});

test("run double: a second try opened without withdrawing the first, both picked up, does not check", async () => {
  const c = await S.check([S.made(1, 0, "cold"), S.made(1, 1, "cold", { carrier: D, at: T + 105 })]);
  expect(c.state).toBe("fails");
  expect(c.faults).toEqual([
    gap("Trip 1, try 2", P.hub, P.factory),
    `Trip 1, try 2 is out of order: picked up at ${T + 105}, before the last signature at ${T + 120}`,
    `Trip 1, try 2 came after trip 1. ${MISSING}`,
  ]);
});

// The attack table, protocol 13.10.

test("A1 a stranger with the key opens a look-alike trip: dropped, it is not the shipper's", async () => {
  const forged = S.made(2, 1, "open", { sponsor: STRANGER, carrier: D });
  const c = await S.check([...whole(), forged]);
  expect([c.state, c.rows, c.faults, c.notes]).toEqual(["arrived", HOLDS, [], []]);
  expect(c.dropped).toEqual([{ id: forged.id, why: `Another company opened it: ${STRANGER}` }]);
  expect(shown(c)).toEqual(["1.1 Cold", "2.1 Warm", "3.1 Cold"]);
  // Put in place of the real trip 2, it leaves a hole.
  const [one, , three] = whole();
  const swapped = await S.check([one!, forged, three!]);
  expect(swapped.state).toBe("fails");
  expect(swapped.faults).toEqual([
    "Trip 2 is not shown",
    gap("Trip 3, try 1", P.hub, P.depot),
    `Trip 3, try 1 came after trip 1. ${MISSING}`,
  ]);
});

test("A2 a stranger cannot take the shipper's id by opening first", async () => {
  const [one] = whole();
  const first = { ...one!.terms, sponsor: STRANGER };
  expect(waybillId(first, CONTRACT)).not.toBe(one!.id);
  const c = await S.check([held(first, "open", T + 100), ...whole()]);
  expect([c.state, c.dropped.length, c.tries.length]).toEqual(["arrived", 1, 3]);
});

test("A3 a waybill made to trick a stop is never listed among the shipment's trips", async () => {
  const fake = S.made(2, 0, "open", { sponsor: STRANGER, nonce: "ee".repeat(32) });
  // The shipper's own waybill for another shipment does not belong either.
  const other = shipment({ key: "4c".repeat(32) }).made(2, 0, "open");
  const c = await S.check([...whole(), fake, other]);
  expect(c.tries.map((t) => t.waybill.id)).toEqual(whole().map((w) => w.id));
  expect(c.dropped).toEqual([
    { id: fake.id, why: `Another company opened it: ${STRANGER}` },
    { id: other.id, why: "Its nonce belongs to no trip of this shipment" },
  ]);
  // A waybill whose terms do not make the id it is stored under is not believed.
  const lying = { ...whole()[1]!, id: "cd".repeat(32) };
  const lied = await S.check([whole()[0]!, lying, whole()[2]!]);
  expect(lied.dropped).toEqual([{ id: lying.id, why: "The terms do not make this id" }]);
  expect([lied.state, lied.rows.onLedger]).toEqual(["fails", "does-not-hold"]);
});

test("A4 two histories: a hole shows at once, a hidden twin or later try only through the search", async () => {
  const [one, two, three] = whole() as [Waybill, Waybill, Waybill];
  const hole = await S.check([one, two, three], { ids: [one.id, three.id], search: { silent: true } });
  expect(hole.state).toBe("fails");
  expect(hole.faults).toEqual([
    "Trip 2 is not shown",
    gap("Trip 3, try 1", P.hub, P.depot),
    `Trip 3, try 1 came after trip 1. ${MISSING}`,
  ]);
  expect(hole.rows).toMatchObject({ oneShipment: "does-not-hold", custody: "does-not-hold" });
  // A first try that failed is hidden, and the second one is shown as if it were the only one.
  const hidden = S.made(2, 0, "not-delivered", { at: T + 130 });
  const second = S.made(2, 1, "cold", { giver: B, carrier: D, at: T + 230 });
  const all = [one, hidden, second, S.made(3, 0, "cold", { at: T + 330 })];
  const ids = all.filter((w) => w !== hidden).map((w) => w.id);
  // Inside the seven days the search finds it.
  const searched = await S.check(all, { ids });
  expect(searched.notes).toContain("The link did not list trip 2, try 1. The search found it");
  expect(searched.rows.hidden).toBe("does-not-hold");
  expect(shown(searched)).toContain("2.1 Refunded");
  // Without it the missing try number still shows.
  const alone = await S.check(all, { ids, search: { silent: true } });
  expect(alone.faults).toContain("Trip 2, try 1 is not shown");
  // A twin leaves no hole. Once the search no longer reaches back, nobody can see it.
  const twin = S.made(2, 0, "cold", { carrier: D, at: T + 215 });
  const shownOnly = [one, two, three].map((w) => w.id);
  const seen = await S.check([one, two, three, twin], { ids: shownOnly });
  expect([seen.state, seen.rows.hidden]).toEqual(["fails", "does-not-hold"]);
  const old = await S.check([one, two, three, twin], {
    ids: shownOnly,
    search: { found: [], complete: true },
  });
  expect([old.state, old.rows.hidden, old.faults]).toEqual(["arrived", "cannot-check", []]);
});

test("A5 another order does not fit the link, and its own shipment id fits no waybill", async () => {
  const { chain, calls } = ledger(whole());
  const changed = { ...S.link(whole()), orderHash: v.negatives.changed_order.order_hash };
  const c = await checkShipment(S.id, changed, chain, CONTRACT);
  expect([c.state, c.faults]).toEqual(["fails", ["The link's parts do not make this shipment id"]]);
  expect(c.rows.oneShipment).toBe("does-not-hold");
  // Nothing is read for a link that does not fit its own id, or that names another contract.
  expect(calls).toEqual([]);
  const own = await checkShipment(v.negatives.changed_order.shipment_id, changed, chain, CONTRACT);
  expect([own.state, own.faults]).toEqual([
    "fails",
    ["None of these waybills belongs to this shipment"],
  ]);
  const elsewhere = await checkShipment(
    S.id,
    { ...S.link(whole()), contract: CONTRACT },
    ledger(whole()).chain,
  );
  expect([elsewhere.state, elsewhere.faults]).toEqual(["fails", ["The link names another contract"]]);
  const damaged = await S.check(whole(), { ids: ["not an id"] });
  expect([damaged.state, damaged.faults]).toEqual(["fails", ["The link is damaged"]]);
});

test("A6 nobody: a sham shipment that every stop signed checks like a real one", async () => {
  const sham = shipment({ key: "5d".repeat(32) });
  const c = await sham.check([
    sham.made(1, 0, "cold"),
    sham.made(2, 0, "cold"),
    sham.made(3, 0, "cold"),
  ]);
  expect([c.state, c.rows, c.faults]).toEqual(["arrived", HOLDS, []]);
});

test("A7 a sham second try after a failed trip breaks the walk", async () => {
  const [one, two] = whole() as [Waybill, Waybill];
  const sham = S.made(2, 1, "cold", { carrier: D, at: T + 400 });
  // Shown both: the box was already at the depot when the sham says the hub handed it over.
  const both = await S.check([one, two, sham]);
  expect(both.state).toBe("fails");
  expect(both.faults).toEqual([
    gap("Trip 2, try 2", P.depot, P.hub),
    `Trip 2, try 2 came after trip 2. ${MISSING}`,
  ]);
  // Shown only the sham, after trip 3 was picked up.
  const three = S.made(3, 0, "cold");
  const only = await S.check([one, two, sham, three], {
    ids: [one.id, sham.id, three.id],
    search: { silent: true },
  });
  expect(only.state).toBe("fails");
  expect(only.faults).toContain("Trip 2, try 1 is not shown");
  expect(only.faults).toContain(gap("Trip 3, try 1", P.hub, P.depot));
});

test("A8 nobody: one company behind two addresses looks like two companies", async () => {
  // Say carrier A also runs the hub, under the hub's own address. The ledger compares addresses.
  const c = await S.check(whole());
  expect([c.state, c.notes]).toEqual(["arrived", []]);
});

test("A9 one address in two roles is a note", async () => {
  const c = await S.check([
    S.made(1, 0, "cold"),
    S.made(2, 0, "cold"),
    S.made(3, 0, "cold", { carrier: P.hub }),
  ]);
  expect([c.state, c.faults]).toEqual(["arrived", []]);
  expect(c.notes).toEqual([`One address has 2 roles (stop, carrier): ${P.hub}`]);
});

test("A10 nobody: a record invented by whoever holds the logger key reads as the contract's own result", async () => {
  const logger = "99".repeat(32);
  const c = await S.check([
    S.made(1, 0, "cold"),
    S.made(2, 0, "warm", { logger }),
    S.made(3, 0, "warm", { logger }),
  ]);
  expect([c.state, c.rows.results, c.faults]).toEqual(["arrived", "holds", []]);
  // What a reader can see is that two trips trust one logger.
  expect(c.notes).toEqual(["Two trips name one logger"]);
});

/** The tries a report can be about: it names their waybill, and its signer is that waybill's stop in that role. */
const fits = (c: ShipmentCheck, text: string) => {
  const report = parseReport(text);
  return c.tries.filter(
    (t) => report && t.waybill.id === report.waybill && t.waybill.terms[report.role] === report.stop,
  );
};
const sample = () => {
  const at = [T + 100, T + 700, T + 1500];
  return v.trips.slice(0, 3).map((trip, n) => {
    const terms = {
      ...trip.terms,
      pickup_fee: BigInt(trip.terms.pickup_fee),
      delivery_fee: BigInt(trip.terms.delivery_fee),
      bonus: BigInt(trip.terms.bonus),
      pickup_by: BigInt(trip.terms.pickup_by),
      deliver_by: BigInt(trip.terms.deliver_by),
    };
    return held(terms, "cold", at[n]!);
  });
};

test("A11 a report names its waybill, so it fits one trip and no other", async () => {
  const c = await S.check(sample());
  expect([c.state, c.tries.map((t) => t.waybill.id)]).toEqual(["arrived", v.link.waybill_ids]);
  expect(fits(c, v.stop_report.text).map((t) => t.index)).toEqual([2]);
  // The same report with trip 3's id in it: the depot is not trip 3's receiver.
  expect(parseReport(v.stop_report.replayed_text)?.waybill).toBe(v.link.waybill_ids[2]!);
  expect(fits(c, v.stop_report.replayed_text)).toEqual([]);
  // A report about a waybill that is not in the shipment fits nothing.
  const fields = parseReport(v.stop_report.text)!;
  expect(fits(c, reportText({ ...fields, waybill: "ab".repeat(32) }))).toEqual([]);
});

test("A12 two reports from one stop that disagree both fit the trip, and the check picks neither", async () => {
  const c = await S.check(sample());
  const [damaged, opened] = [v.stop_report.text, v.sample_stop_reports.trip_2_opened.text];
  expect([parseReport(damaged)?.condition, parseReport(opened)?.condition]).toEqual([
    "damaged",
    "opened",
  ]);
  expect(fits(c, damaged)).toEqual(fits(c, opened));
  expect(fits(c, opened).map((t) => t.index)).toEqual([2]);
});

test("A13 nobody: a report dated before its trip began still fits", async () => {
  const c = await S.check(sample());
  const fields = parseReport(v.stop_report.text)!;
  expect(fields.time).toBeGreaterThan(c.tries[1]!.waybill.picked_at);
  expect(fits(c, reportText({ ...fields, time: 1 })).map((t) => t.index)).toEqual([2]);
});

test("A14 a text that is not a stop report is not read as one", async () => {
  const c = await S.check(sample());
  const lines = v.stop_report.text.split("\n");
  expect(lines[0]).toBe("Steed stop report 1");
  for (const first of ["Steed sign in 1", "Steed stop report 2", ""])
    expect(fits(c, [first, ...lines.slice(1)].join("\n"))).toEqual([]);
});

test("A15 the old pickup signed after the replacement is open: two live trips for one box", async () => {
  const one = S.made(1, 0, "cold");
  // Both are open and the first can still be picked up.
  const open = await S.check([one, S.made(2, 0, "open"), S.made(2, 1, "open", { carrier: D })], {
    at: T + 210,
  });
  expect([open.state, open.notes]).toEqual(["so-far", ["Trip 2, try 1 was replaced but not withdrawn"]]);
  // Past its pickup time the first try is no longer live, and the note goes.
  const past = await S.check([one, S.made(2, 0, "open"), S.made(2, 1, "open", { carrier: D })], {
    at: T + 230,
  });
  expect(past.notes).toEqual([]);
  // Both were picked up.
  const both = await S.check(
    [one, S.made(2, 0, "moving"), S.made(2, 1, "moving", { carrier: D, at: T + 210 })],
    {
      at: T + 215,
    },
  );
  expect(both.state).toBe("fails");
  expect(both.faults).toEqual([
    gap("Trip 2, try 2", B, P.hub),
    "Two trips were live for one box before Trip 2, try 2",
  ]);
});

test("A16 a stop hands the box on before it signed for it", async () => {
  // Seen while both are on the road.
  const early = await S.check([S.made(1, 0, "moving"), S.made(2, 0, "moving", { at: T + 115 })], {
    at: T + 117,
  });
  expect(early.state).toBe("fails");
  expect(early.faults).toEqual([
    gap("Trip 2, try 1", A, P.hub),
    `Trip 2, try 1 came after trip 1, which was not delivered. ${MISSING}`,
    "Two trips were live for one box before Trip 2, try 1",
  ]);
  // Seen after both were delivered: the pickup is older than the signature it needed.
  const late = await S.check([S.made(1, 0, "cold"), S.made(2, 0, "cold", { at: T + 115 })]);
  expect(late.faults).toEqual([
    `Trip 2, try 1 is out of order: picked up at ${T + 115}, before the last signature at ${T + 120}`,
  ]);
});

test("A17 a list from the server in another order checks the same, and a list with a trip left out does not", async () => {
  const waybills = whole();
  const ids = waybills.map((w) => w.id);
  expect(await S.check(waybills, { ids: [ids[2]!, ids[0]!, ids[1]!, ids[0]!] })).toEqual(
    await S.check(waybills),
  );
  const cut = await S.check(waybills, { ids: ids.slice(1), search: { silent: true } });
  expect(cut.faults).toEqual([
    "Trip 1 is not shown",
    gap("Trip 2, try 1", P.factory, P.hub),
    `Trip 2, try 1 came after trip 0. ${MISSING}`,
  ]);
});

test("A18 a leaked link lets its finder read, and the check itself only reads", async () => {
  const { chain, calls } = ledger(whole());
  expect(Object.keys(chain).sort()).toEqual(["opened", "read", "time"]);
  const c = await checkShipment(S.id, S.link(whole()), chain, CONTRACT);
  expect(c.state).toBe("arrived");
  expect(calls.sort()).toEqual(["opened", "read", "time"]);
});

test("A19 nobody: the time a box sat at a stop is shown, and no trip covers it", async () => {
  const c = await S.check(whole());
  const [one, two] = c.tries;
  expect(two!.waybill.picked_at - one!.waybill.delivered_at).toBe(80);
  expect([c.state, c.faults, c.notes]).toEqual(["arrived", [], []]);
});

test("A20 nobody: the check has no row about the goods in the box", async () => {
  const c = await S.check([S.made(1, 0, "cold"), S.made(2, 0, "cold"), S.made(3, 0, "cold")]);
  expect(Object.keys(c.rows).sort()).toEqual(Object.keys(HOLDS).sort());
  expect(
    JSON.stringify(c, (_, value) => (typeof value === "bigint" ? String(value) : value)),
  ).not.toMatch(/goods|count/i);
});

test("A21 a trip that failed its proof costs the carrier its bonus and does not break the shipment", async () => {
  const c = await S.check([S.made(1, 0, "warm"), S.made(2, 0, "no-proof"), S.made(3, 0, "cold")]);
  expect([c.state, c.rows, c.faults, c.notes]).toEqual(["arrived", HOLDS, [], []]);
  // The ledger never says a box was opened, so the check never does.
  expect(JSON.stringify([c.faults, c.notes, c.dropped, c.rows, c.state])).not.toMatch(/open/i);
});

test("A22 a stop's report and a proof can disagree, and the check keeps the contract's word", async () => {
  const c = await S.check(sample());
  const opened = v.sample_stop_reports.trip_2_opened.text;
  expect(parseReport(opened)?.condition).toBe("opened");
  const [about] = fits(c, opened);
  expect([about?.index, about?.waybill.state]).toEqual([2, "Cold"]);
  expect([c.state, c.rows.results, c.faults]).toEqual(["arrived", "holds", []]);
});

// What else the page needs.

test("a shipment on its way says who has the box and since when", async () => {
  const none = await S.check([S.made(1, 0, "open")], { at: T + 50 });
  expect([none.state, none.box, none.rows.destination]).toEqual(["so-far", null, "does-not-hold"]);
  const road = await S.check([S.made(1, 0, "moving"), S.made(2, 0, "open")], { at: T + 110 });
  expect([road.state, road.box]).toEqual(["so-far", { with: A, since: T + 100 }]);
  const stop = await S.check([S.made(1, 0, "delivered"), S.made(2, 0, "open")], { at: T + 130 });
  expect([stop.state, stop.box, stop.rows.money]).toEqual([
    "so-far",
    { with: P.hub, since: T + 120 },
    "holds",
  ]);
  // The destination holds the box as a carrier. It has not signed for it as the last stop.
  const carried = await S.check([S.made(1, 0, "cold"), S.made(2, 0, "moving", { carrier: P.clinic })], {
    at: T + 210,
  });
  expect([carried.state, carried.box]).toEqual(["so-far", { with: P.clinic, since: T + 200 }]);
  // The last trip is signed for and its proof is still to come: the box has arrived.
  const signed = await S.check([S.made(1, 0, "cold"), S.made(2, 0, "cold"), S.made(3, 0, "delivered")], {
    at: T + 330,
  });
  expect([signed.state, signed.box]).toEqual(["arrived", { with: P.clinic, since: T + 320 }]);
});

test("a contract that is not the pinned one is a fault, and stored values that cannot be are not money that adds up", async () => {
  const { chain } = ledger(whole());
  chain.read = async () => ({ kind: "failed", why: "other" });
  const c = await checkShipment(S.id, S.link(whole()), chain, CONTRACT);
  expect([c.state, c.faults, c.tries]).toEqual([
    "fails",
    ["The contract is not the one this reader knows"],
    [],
  ]);
  expect(c.rows.onLedger).toBe("does-not-hold");
  const [one, two, three] = whole() as [Waybill, Waybill, Waybill];
  for (const wrong of [
    { ...two, delivered_at: 0 },
    { ...two, root: null },
    { ...two, picked_at: Number(two.terms.pickup_by) },
    { ...two, closed_at: two.delivered_at + two.terms.prove_secs },
    { ...two, state: "Open" as const },
    { ...two, state: "Refunded" as const },
  ]) {
    const odd = await S.check([one, wrong, three]);
    expect(odd.rows.money).toBe("does-not-hold");
  }
});
