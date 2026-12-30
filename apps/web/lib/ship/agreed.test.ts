import { expect, test } from "bun:test";
import { loggerSeed, tripNonce } from "@steed/sdk/shipment";
import type { Company, Shipment, Trip } from "@steed/sdk/shipment-wire";
import { waybillId } from "@steed/sdk/waybill";
import type { Waybill, WaybillTerms } from "@steed/sdk/waybill-types";
import {
  agreed,
  type Held,
  isOffset,
  lockable,
  loggerKey,
  notesOf,
  numbered,
  planAgreed,
  type Seen,
  sealedOf,
  signedBefore,
  wholeId,
} from "./agreed";
import { ORDER_FILE, SHIPMENT, START } from "./sample";
import { StoreFault } from "./store";

const other = { address: `G${"Z".repeat(55)}`, name: "Someone else" };
const withTrip = (shipment: Shipment, position: number, change: (trip: Trip) => Trip): Shipment => ({
  ...shipment,
  trips: shipment.trips.map((trip) => (trip.position === position ? change(trip) : trip)),
});

test("the ledger's waybill must be the trip on the screen", () => {
  const trip = SHIPMENT.trips[0] as Trip;
  const terms: WaybillTerms = {
    nonce: "11".repeat(32),
    sponsor: SHIPMENT.shipper.address,
    carrier: trip.carrier?.address ?? "",
    giver: trip.giver?.address ?? "",
    receiver: trip.receiver?.address ?? "",
    logger: "22".repeat(32),
    pickup_fee: BigInt(trip.terms.pickupFee),
    delivery_fee: BigInt(trip.terms.deliveryFee),
    bonus: BigInt(trip.terms.bonus),
    pickup_by: BigInt(START + 300),
    deliver_by: BigInt(START + 1200),
    prove_secs: trip.terms.proveSecs,
  };
  // A stand-in for the contract's hash: any change to the terms changes it.
  const idOf = (t: WaybillTerms) =>
    JSON.stringify(t, (_, part) => (typeof part === "bigint" ? `${part}` : part));
  const w = (change: Partial<WaybillTerms> = {}): Waybill => {
    const changed = { ...terms, ...change };
    return {
      id: idOf(changed),
      terms: changed,
      state: "Open",
      picked_at: 0,
      delivered_at: 0,
      closed_at: 0,
      root: null,
    };
  };
  const check = (waybill: Waybill, own: Parameters<typeof agreed>[4] = {}, on: Trip = trip) =>
    agreed(on, SHIPMENT.shipper.address, waybill, idOf, own);

  expect(check(w())).toBeNull();
  expect(check(w(), { nonce: terms.nonce, logger: terms.logger })).toBeNull();
  expect(
    check(w(), { signs: { carrier: terms.carrier, giver: terms.giver, receiver: terms.receiver } }),
  ).toBeNull();
  // Terms that do not hash back to the id they were read under.
  expect(check({ ...w(), id: "another id" })).toBe("id");
  expect(check(w(), {}, { ...trip, waybillId: "another id" })).toBe("id");
  expect(check(w({ sponsor: other.address }))).toBe("shipper");
  expect(check(w({ carrier: other.address }))).toBe("carrier");
  expect(check(w({ giver: other.address }))).toBe("giver");
  expect(check(w({ receiver: other.address }))).toBe("receiver");
  expect(check(w({ pickup_fee: terms.pickup_fee + 1n }))).toBe("pickup fee");
  expect(check(w({ delivery_fee: terms.delivery_fee + 1n }))).toBe("delivery fee");
  expect(check(w({ bonus: 0n }))).toBe("bonus");
  expect(check(w({ prove_secs: 1 }))).toBe("proof time");
  // What only this browser can know.
  expect(check(w(), { nonce: "33".repeat(32) })).toBe("nonce");
  expect(check(w(), { logger: "33".repeat(32) })).toBe("logger");
  // The key that signs must be the company the press is for.
  expect(check(w(), { signs: { giver: terms.carrier } })).toBe("giver's key");
  expect(check(w(), { signs: { receiver: other.address } })).toBe("receiver's key");
  // A trip with a company missing agrees with nothing.
  expect(check(w(), {}, { ...trip, carrier: null })).toBe("carrier");
});

test("a server's answer must be the plan the shipper saw", () => {
  const saw: Shipment = { ...SHIPMENT, orderFile: "ORDER 204" };
  const now = START + 40;
  expect(planAgreed(saw, saw, now)).toBeNull();
  // What the server may change: its own bookkeeping.
  expect(planAgreed(saw, { ...saw, revision: saw.revision + 1, updatedAt: now }, now)).toBeNull();
  expect(
    planAgreed(
      saw,
      withTrip(saw, 1, (t) => ({ ...t, waybillId: "ab".repeat(32) })),
      now,
    ),
  ).toBeNull();

  expect(planAgreed(saw, { ...saw, shipper: other }, now)).toBe("shipper");
  expect(planAgreed(saw, { ...saw, orderFile: "ORDER 205" }, now)).toBe("order");
  expect(planAgreed(saw, { ...saw, stops: saw.stops.slice(1) }, now)).toBe("stops");
  expect(
    planAgreed(
      saw,
      { ...saw, stops: saw.stops.map((s) => (s.position === 2 ? { ...s, company: other } : s)) },
      now,
    ),
  ).toBe("stop 2");
  expect(planAgreed(saw, { ...saw, trips: saw.trips.slice(0, 2) }, now)).toBe("trips");
  expect(
    planAgreed(
      saw,
      withTrip(saw, 2, (t) => ({ ...t, carrier: other })),
      now,
    ),
  ).toBe("trip 2 carrier");
  expect(
    planAgreed(
      saw,
      withTrip(saw, 2, (t) => ({ ...t, giver: t.receiver })),
      now,
    ),
  ).toBe("trip 2 giver");
  expect(
    planAgreed(
      saw,
      withTrip(saw, 3, (t) => ({ ...t, receiver: null })),
      now,
    ),
  ).toBe("trip 3 receiver");
  for (const part of ["pickupFee", "deliveryFee", "bonus"] as const)
    expect(
      planAgreed(
        saw,
        withTrip(saw, 1, (t) => ({ ...t, terms: { ...t.terms, [part]: "1" } })),
        now,
      ),
    ).toBe(`trip 1 ${part}`);
  expect(
    planAgreed(
      saw,
      withTrip(saw, 1, (t) => ({ ...t, terms: { ...t.terms, proveSecs: 1 } })),
      now,
    ),
  ).toBe("trip 1 proveSecs");
  expect(
    planAgreed(
      saw,
      withTrip(saw, 1, (t) => ({ ...t, terms: { ...t.terms, deliverBy: t.terms.deliverBy + 1 } })),
      now,
    ),
  ).toBe("trip 1 deliverBy");

  // Deadlines are seconds after the lock until the shipper locks. Then this browser adds the ledger's time to each.
  const plan = (lead: number, of: Shipment = saw): Shipment => ({
    ...of,
    trips: of.trips.map((t) => ({
      ...t,
      terms: {
        ...t.terms,
        pickupBy: isOffset(t.terms.pickupBy) ? lead + t.terms.pickupBy : t.terms.pickupBy,
        deliverBy: isOffset(t.terms.deliverBy) ? lead + t.terms.deliverBy : t.terms.deliverBy,
      },
    })),
  });
  const offsets: Shipment = {
    ...saw,
    trips: saw.trips.map((t, n) => ({
      ...t,
      terms: { ...t.terms, pickupBy: 300 + n * 900, deliverBy: 1200 + n * 900 },
    })),
  };
  expect(plan(now, offsets).trips.map((t) => t.terms.pickupBy)).toEqual([
    now + 300,
    now + 1200,
    now + 2100,
  ]);
  expect(planAgreed(plan(now, offsets), plan(now, offsets), now)).toBeNull();
  // Another tab of this browser may have written them a moment ago, all from one time.
  expect(planAgreed(offsets, plan(now - 20, offsets), now)).toBeNull();
  expect(planAgreed(offsets, plan(now - 61, offsets), now)).toBe("trip 1 pickupBy");
  expect(planAgreed(offsets, plan(now + 1, offsets), now)).toBe("trip 1 pickupBy");
  expect(
    planAgreed(
      offsets,
      withTrip(plan(now, offsets), 2, (t) => ({
        ...t,
        terms: { ...t.terms, deliverBy: t.terms.deliverBy + 3600 },
      })),
      now,
    ),
  ).toBe("trip 2 deliverBy");
  // Once they are times, they do not change again.
  expect(planAgreed(plan(now, offsets), plan(now - 20, offsets), now)).toBe("trip 1 pickupBy");

  // A trip's status is no part of the plan. A screen that reads the ledger itself is ahead of an honest server.
  for (const status of ["open", "moving", "delivered", "cold", "warm", "refunded"] as const) {
    const other = withTrip(saw, 1, (t) => ({ ...t, status }));
    expect([planAgreed(other, saw, now), planAgreed(saw, other, now)]).toEqual([null, null]);
  }
});

// A page offers to lock the trips it shows as waiting, and names their sum. Whether a trip is locked is the ledger's
// to say, so only a trip that the ledger does not hold must have waited on the page.
test("the guard signs only for a trip that the page showed as waiting", () => {
  const sponsor = SHIPMENT.shipper.address;
  const held: Held = { key: "4b".repeat(32), box: "b0".repeat(32), order: ORDER_FILE };
  const id = wholeId(SHIPMENT, held.key, sponsor) as string;
  const now = START + 40;
  const plan: Shipment = { ...SHIPMENT, shipmentId: id };
  const fixed = { ...held, sealed: id, stops: plan.stops.length };
  const status = (of: Shipment, position: number, to: Trip["status"]) =>
    withTrip(of, position, (t) => ({ ...t, status: to }));
  /** What the guard says, and what it would do for each trip, beside these waybills. */
  const asks = (saw: Shipment, answer: Shipment, ledger: Waybill[] = []) => {
    const seen: Seen = { sponsor, whole: true, ledger, signed: [], wanted: [], now };
    const verdict = lockable({ route: plan.id, saw, answer, sponsor, held: fixed, now }, seen);
    return verdict.kind === "go" ? verdict.steps.map((step) => step.kind) : verdict;
  };
  const not = { kind: "stop", with: "plan" } as const;
  expect(asks(plan, plan)).toEqual(["open", "open", "open"]);
  expect(asks(status(plan, 2, "waiting"), plan)).toEqual(["open", "open", "open"]);
  // The page did not offer trip 2, and the ledger does not hold it.
  for (const shown of ["open", "moving", "delivered", "cold", "warm", "refunded"] as const) {
    expect(asks(status(plan, 2, shown), plan)).toEqual(not);
    expect(asks(status(plan, 2, shown), status(plan, 2, "waiting"))).toEqual(not);
  }
  // A lock that landed since the page was read: a resume, or a second tab.
  expect(asks(plan, status(plan, 2, "open"))).toEqual(["open", "open"]);
  // A new plan is judged the same way before the server is asked to seal it.
  const fresh: Shipment = { ...plan, shipmentId: null };
  expect(asks(fresh, fresh)).toEqual({ kind: "seal", id });
  expect(asks(status(fresh, 2, "cold"), fresh)).toEqual(not);

  // The trip screen reads the ledger itself and shows trip 1 as open. An honest server that has not read the ledger
  // yet still calls it waiting. The ledger holds it, so nothing is signed for it and the other two are locked.
  const first = plan.trips[0] as Trip;
  const terms: WaybillTerms = {
    nonce: tripNonce(held.key, id, 1, 0),
    sponsor,
    carrier: first.carrier?.address as string,
    giver: first.giver?.address as string,
    receiver: first.receiver?.address as string,
    logger: loggerKey(loggerSeed(held.box, 1, 0)),
    pickup_fee: BigInt(first.terms.pickupFee),
    delivery_fee: BigInt(first.terms.deliveryFee),
    bonus: BigInt(first.terms.bonus),
    pickup_by: BigInt(START + 600),
    deliver_by: BigInt(START + 1200),
    prove_secs: first.terms.proveSecs,
  };
  const landed = { state: "Open", picked_at: 0, delivered_at: 0, closed_at: 0, root: null };
  const waybill = { id: waybillId(terms), terms, ...landed } as Waybill;
  const linked = withTrip(plan, 1, (t) => ({ ...t, status: "waiting", waybillId: waybill.id }));
  for (const shown of ["open", "moving", "delivered", "cold", "warm"] as const)
    expect(asks(status(linked, 1, shown), linked, [waybill])).toEqual(["locked", "open", "open"]);
  // A waybill that the server links and the ledger does not hold makes no trip locked.
  expect(asks(status(linked, 1, "open"), linked)).toEqual(not);
});

test("the sealed shipment id is kept once: the same id again is fine, and another is not taken", () => {
  const held: { [id: string]: Held } = { one: { key: "4b", box: "b0", order: "Order 204" } };
  const sealed = sealedOf({
    shipment: (id) => held[id],
    saveShipment(id, to) {
      held[id] = to;
    },
  });
  sealed.keep("one", "aa", 4);
  sealed.keep("one", "aa", 4);
  expect(() => sealed.keep("one", "bb", 4)).toThrow(StoreFault);
  // The number of stops is fixed with the id. One more stop would be one more trip under the same id.
  expect(() => sealed.keep("one", "aa", 5)).toThrow(StoreFault);
  expect([sealed.of("one"), sealed.stops("one")]).toEqual(["aa", 4]);
  expect(held.one).toEqual({ key: "4b", box: "b0", order: "Order 204", sealed: "aa", stops: 4 });
  // A shipment this browser holds no key for gets no id either.
  expect(() => sealed.keep("two", "aa", 4)).toThrow(StoreFault);
  expect(sealed.of("two")).toBeUndefined();
});

test("a plan whose stops do not count from 0 with none missing is no plan to sign", () => {
  const stops = (change: (position: number) => number): Shipment => ({
    ...SHIPMENT,
    stops: SHIPMENT.stops.map((stop) => ({ ...stop, position: change(stop.position) })),
  });
  expect(numbered(SHIPMENT)).toBe(true);
  // A gap before the last stop, stops that count from 1, and one number given twice.
  expect(numbered(stops((n) => (n === 3 ? 4 : n)))).toBe(false);
  expect(numbered(stops((n) => n + 1))).toBe(false);
  expect(numbered(stops((n) => (n === 2 ? 1 : n)))).toBe(false);
});

test("a note of a press on Replace counts only when the browser kept it", () => {
  const [id, next] = ["ab".repeat(32), "cd".repeat(32)];
  const runs: ReturnType<Parameters<typeof notesOf>[0]["runs"]> = {};
  // The store takes the run and loses the note, without saying so.
  const loses = notesOf({
    runs: () => runs,
    saveRun(at, run) {
      runs[at] = { ...run, next: undefined };
    },
  });
  expect(() => loses.keep({ id, next })).toThrow(StoreFault);
  const keeps = notesOf({
    runs: () => runs,
    saveRun(at, run) {
      runs[at] = run;
    },
  });
  keeps.keep({ id, next });
  expect(keeps.all()).toEqual([{ id, terms: undefined, landed: false, next }]);
});

// A new try's giver holds the box. Only the ledger says who that is: the stop before the trip, the shipper, or the
// carrier of the last earlier try, while its waybill shows a pickup, no delivery and a refund.
test("a later try's giver is the stop before it, the shipper, or a carrier the ledger shows holding the box", () => {
  const sponsor = SHIPMENT.shipper.address;
  const held: Held = { key: "4b".repeat(32), box: "b0".repeat(32), order: ORDER_FILE };
  const id = wholeId(SHIPMENT, held.key, sponsor) as string;
  const now = START + 40;
  const second = SHIPMENT.trips[1] as Trip;
  const [stop, old] = [second.giver?.address as string, second.carrier?.address as string];
  const nonce = (attempt: number) => tripNonce(held.key, id, 2, attempt);
  /** A waybill of trip 2's earlier try, as the ledger would hold it. */
  const tried = (attempt: number, more: Partial<Waybill> = {}, by = nonce(attempt)): Waybill => {
    const terms: WaybillTerms = {
      nonce: by,
      sponsor,
      carrier: old,
      giver: stop,
      receiver: second.receiver?.address as string,
      logger: loggerKey(loggerSeed(held.box, 2, attempt)),
      pickup_fee: BigInt(second.terms.pickupFee),
      delivery_fee: BigInt(second.terms.deliveryFee),
      bonus: BigInt(second.terms.bonus),
      pickup_by: BigInt(START + 600),
      deliver_by: BigInt(START + 1200),
      prove_secs: second.terms.proveSecs,
    };
    const w = { state: "Refunded", picked_at: 0, delivered_at: 0, closed_at: START + 30, root: null };
    return { id: waybillId(terms), terms, ...w, ...more } as Waybill;
  };
  /** Whether trip 2 may be locked for its try with this giver, beside these waybills. */
  const asks = (attempt: number, giver: string, ledger: Waybill[], carrier: Company = other) => {
    const plan: Shipment = {
      ...withTrip(SHIPMENT, 2, (t) => ({
        ...t,
        attempt,
        carrier,
        giver: { address: giver, name: "Whoever the server names" },
      })),
      shipmentId: id,
    };
    const seen: Seen = { sponsor, whole: true, ledger, signed: [], wanted: [nonce(attempt)], now };
    const fixed = { ...held, sealed: id, stops: plan.stops.length };
    const verdict = lockable(
      { route: plan.id, saw: plan, answer: plan, sponsor, held: fixed, now },
      seen,
    );
    return verdict.kind === "stop" ? verdict.with : verdict.kind;
  };
  const [picked, delivered] = [
    { picked_at: START + 5 },
    { picked_at: START + 5, delivered_at: START + 25 },
  ];

  // The stop before the trip gives the box, on any try.
  expect(asks(0, stop, [])).toBe("go");
  expect(asks(1, stop, [tried(0, delivered)])).toBe("go");
  // Picked up, never delivered, refunded: that carrier still holds the box.
  expect(asks(1, old, [tried(0, picked)])).toBe("go");
  // Delivered: the box is with the receiver, whatever happened to the proof.
  expect(asks(1, old, [tried(0, delivered)])).toBe("giver");
  // Never picked up: the box never left the stop.
  expect(asks(1, old, [tried(0)])).toBe("giver");
  // A try that is still on the road is not over. Its carrier is no giver for a third try.
  expect(asks(2, old, [tried(0, { ...picked, state: "Moving", closed_at: 0 }), tried(1)])).toBe("giver");
  expect(asks(2, old, [tried(0, picked), tried(1)])).toBe("go");
  // A carrier that holds the box of another waybill of this shipper does not hold this trip's.
  expect(asks(1, old, [tried(0, picked, "77".repeat(32)), tried(0)])).toBe("giver");
  // The shipper may start a later try, and never the first.
  expect(asks(1, sponsor, [tried(0)])).toBe("go");
  expect(asks(0, sponsor, [])).toBe("giver");
  // The carrier that still has the box goes on with it, and the shipper or the stop signs the pickup beside it.
  const same = second.carrier as Company;
  expect(asks(1, sponsor, [tried(0, picked)], same)).toBe("go");
  expect(asks(1, stop, [tried(0, picked)], same)).toBe("go");
  // It cannot take the box over from itself, and nobody else can start with a box that it still has.
  expect(asks(1, old, [tried(0, picked)], same)).toBe("holder");
  expect(asks(1, sponsor, [tried(0, picked)])).toBe("holder");
  expect(asks(1, stop, [tried(0, picked)])).toBe("holder");
  // Anyone else is no giver.
  expect(asks(1, other.address, [tried(0, picked)])).toBe("giver");
});

test("the guard lets only a browser that kept the order's own text lock it", () => {
  const sponsor = SHIPMENT.shipper.address;
  const [key, box] = ["4b".repeat(32), "b0".repeat(32)];
  const id = wholeId(SHIPMENT, key, sponsor) as string;
  const asks = (held: Held) =>
    lockable({ route: SHIPMENT.id, saw: SHIPMENT, answer: SHIPMENT, sponsor, held, now: START });
  expect(asks({ key, box, order: ORDER_FILE })).toEqual({ kind: "go", id, steps: [] });
  // A key, a box and even a shipment id are no order. A second browser gets them from a server or an old store.
  const not = { kind: "stop", with: "order" } as const;
  expect(asks({ key, box, order: "" })).toEqual(not);
  expect(asks({ key, box, order: "", sealed: id, stops: 4 })).toEqual(not);
  expect(asks({ key, box })).toEqual(not);
  // The page must show the very text this browser kept.
  expect(asks({ key, box, order: `${ORDER_FILE} ` })).toEqual({ kind: "stop", with: "sealed" });
});

/** The sample as a sealed plan with deadlines that are times, the browser that wrote it, and its guard. */
function desk() {
  const sponsor = SHIPMENT.shipper.address;
  const held: Held = { key: "4b".repeat(32), box: "b0".repeat(32), order: ORDER_FILE };
  const id = wholeId(SHIPMENT, held.key, sponsor) as string;
  const now = START + 40;
  const plan: Shipment = {
    ...SHIPMENT,
    shipmentId: id,
    trips: SHIPMENT.trips.map((trip) => ({
      ...trip,
      terms: { ...trip.terms, pickupBy: now + 600, deliverBy: now + 1200 },
    })),
  };
  const nothing: Seen = { sponsor, whole: true, ledger: [], signed: [], wanted: [], now };
  const fixed: Held = { ...held, sealed: id, stops: plan.stops.length };
  /** by: what the browser kept. seen: what the ledger and its notes hold. */
  const asks = (answer: Shipment, { by = fixed, saw = plan, seen = {} as Partial<Seen> } = {}) =>
    lockable({ route: plan.id, saw, answer, sponsor, held: by, now }, { ...nothing, ...seen });
  return { sponsor, held, id, now, plan, asks };
}

test("the guard gives a step only to a live trip, whatever a dead row says", () => {
  const { plan, asks } = desk();
  const row = (position: number): Trip => ({
    ...(plan.trips[position - 1] as Trip),
    live: false,
    carrier: other,
    terms: { ...(plan.trips[position - 1] as Trip).terms, deliveryFee: "9000000000" },
  });
  const verdict = asks({ ...plan, trips: [...plan.trips, row(1), row(3)] });
  const steps = verdict.kind === "go" ? verdict.steps.map((step) => step.trip) : verdict;
  expect(steps).toEqual(plan.trips);
  // Trip 2 waited on the page only as a dead row.
  const proven = withTrip(plan, 2, (t) => ({ ...t, status: "cold" }));
  const saw = { ...proven, trips: [...proven.trips, row(2)] };
  expect(asks(plan, { saw })).toEqual({ kind: "stop", with: "plan" });
});

test("a plan that the guard cannot read is no plan to sign", () => {
  const { plan, asks } = desk();
  const odd: [string, Shipment][] = [
    ["a fee", withTrip(plan, 2, (t) => ({ ...t, terms: { ...t.terms, bonus: "30.5" } }))],
    ["a deadline", withTrip(plan, 2, (t) => ({ ...t, terms: { ...t.terms, pickupBy: START + 0.5 } }))],
    ["no list of trips", { ...plan, trips: null as never }],
  ];
  for (const [name, answer] of odd)
    expect([name, asks(answer, { saw: answer })]).toEqual([name, { kind: "stop", with: "plan" }]);
});

test("a run without signed terms is no lock that was signed before", () => {
  const { held, plan, asks } = desk();
  const verdict = asks(plan);
  const signed = (verdict.kind === "go" ? verdict.steps : []).flatMap((step) =>
    step.kind === "open" && step.terms ? [{ id: waybillId(step.terms), terms: step.terms }] : [],
  );
  expect(signed.length).toBe(3);
  expect(signedBefore(plan, held, signed)).toBe(true);
  // The page's own play and the logger keep a run under the same id. One such run among three is enough to say no.
  const bare = signed.map((note, n) => (n === 1 ? { id: note.id } : note));
  expect(signedBefore(plan, held, bare)).toBe(false);
});

test("one logger of this box on any trip and any try says that it locked before, on the ledger or in the notes", () => {
  const { sponsor, held, id, plan, asks } = desk();
  const first = plan.trips[0] as Trip;
  /** A waybill of another shipment id with this logger. Only the logger ties it to this box. */
  const signedWith = (seed: string, by = sponsor) => {
    const terms: WaybillTerms = {
      nonce: "77".repeat(32),
      sponsor: by,
      carrier: first.carrier?.address as string,
      giver: first.giver?.address as string,
      receiver: first.receiver?.address as string,
      logger: loggerKey(seed),
      pickup_fee: 1n,
      delivery_fee: 1n,
      bonus: 1n,
      pickup_by: BigInt(START + 600),
      deliver_by: BigInt(START + 1200),
      prove_secs: 300,
    };
    return { id: waybillId(terms), terms };
  };
  const landed = { state: "Open", picked_at: 0, delivered_at: 0, closed_at: 0, root: null } as const;
  /** The first lock in a browser that has no sealed id, with this waybill in one of the two places. */
  const places = (one: ReturnType<typeof signedWith>): [string, Partial<Seen>][] => [
    ["ledger", { ledger: [{ ...one, ...landed }] }],
    ["notes", { signed: [one] }],
  ];
  for (const position of [1, 2, 3])
    for (const attempt of [0, 1, 15])
      for (const [place, seen] of places(signedWith(loggerSeed(held.box, position, attempt))))
        expect([place, position, attempt, asks(plan, { by: held, seen })]).toEqual([
          place,
          position,
          attempt,
          { kind: "stop", with: "sealed" },
        ]);
  // Another box, or another shipper's waybill, says nothing about this one.
  const strange = [
    signedWith(loggerSeed("b1".repeat(32), 1, 0)),
    signedWith(loggerSeed(held.box, 1, 0), first.carrier?.address),
  ];
  for (const one of strange)
    for (const [, seen] of places(one))
      expect(asks(plan, { by: held, seen })).toMatchObject({ kind: "go", id });
});
