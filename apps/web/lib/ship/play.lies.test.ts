import { expect, test } from "bun:test";
import { carrierSeed, tripNonce } from "@steed/sdk/shipment";
import type { Shipment, Trip } from "@steed/sdk/shipment-wire";
import type { Act, Answer, Chain, Signer } from "@steed/sdk/waybill-types";
import {
  NO_SUCH_GIVER,
  NOT_KEPT,
  NOT_THE_LEDGER,
  NOT_THE_PLAN,
  NOT_THE_RECORD,
  notesOf,
  wholeId,
} from "./agreed";
import { fakeSigner, fakeWorld, playWorld } from "./fake";
import { makePlay, type PlayWorld } from "./play";
import { deliverBox, NotTheLedger, onLedger } from "./report";
import { START } from "./sample";
import { ownOf } from "./session";
import { StoreFault } from "./store";
import type { Seat, ShipApi } from "./types";

const XLM = 10_000_000n;
const code = (answer: Answer<unknown>) => (answer.kind === "refused" ? answer.code : answer.kind);

/** One browser with a ledger, a server that can be made to lie, and signers that count what they sign. */
async function browser() {
  let now = START;
  const world = await fakeWorld(() => now);
  const told = {
    lie: null as ((answer: Shipment) => Shipment) | null,
    on: ["get"] as string[],
    signed: 0,
  };
  const counted = (signer: Signer): Signer => ({
    address: signer.address,
    message: (...given) => (told.signed++, signer.message(...given)),
    authorize: (...given) => (told.signed++, signer.authorize(...given)),
    transaction: (...given) => (told.signed++, signer.transaction(...given)),
  });
  const seats: Seat[] = world.seats.map((seat) => ({ ...seat, signer: counted(seat.signer) }));
  const api = (seat: Seat): ShipApi =>
    new Proxy(world.api.as(seat.signer.address), {
      get(real, name) {
        const call = (real as unknown as Record<PropertyKey, unknown>)[name];
        if (typeof call !== "function") return call;
        return async (...given: unknown[]) => {
          const answer = await call.apply(real, given);
          return told.lie && told.on.includes(String(name)) ? told.lie(answer as Shipment) : answer;
        };
      },
    });
  const tab = (solo = false, over: Partial<PlayWorld> = {}) =>
    makePlay({ ...playWorld(world), seats, api, ...over }, world.id, solo);
  return {
    world,
    chain: world.chain,
    seats,
    told,
    tab,
    pass(seconds: number) {
      now += seconds;
    },
  };
}
const withTrip = (shipment: Shipment, position: number, change: (trip: Trip) => Trip): Shipment => ({
  ...shipment,
  trips: shipment.trips.map((trip) => (trip.position === position ? change(trip) : trip)),
});

test("a server that names the waybill of another real shipment gets no signature", async () => {
  const { chain, told, tab, pass } = await browser();
  const play = tab();
  await play.ready;
  expect(code(await play.get().press("lock", 1))).toBe("ok");
  // Another real waybill of the same four companies, with the same fees. Only its nonce and its logger differ.
  const alone = tab(true);
  await alone.ready;
  expect(code(await alone.get().press("lock", 1))).toBe("ok");
  const [mine, theirs] = [play.get(), alone.get()].map((p) => p.shipment.trips[0]?.waybillId);
  expect(theirs).not.toBe(mine);
  expect(chain.held()).toBe(315n * XLM);

  told.lie = (answer) => withTrip(answer, 1, (trip) => ({ ...trip, waybillId: theirs ?? null }));
  await play.refresh();
  pass(5);
  const [sent, signed] = [chain.sent.length, told.signed];
  for (const press of ["pickup", "deliver", "refund", "prove", "changeAnswer"] as const) {
    expect(code(await play.get().press(press, 1))).toBe("failed");
    expect(play.get().done).toBe(NOT_THE_LEDGER);
  }
  expect([chain.sent.length, told.signed, chain.held()]).toEqual([sent, signed, 315n * XLM]);

  told.lie = null;
  await play.refresh();
  expect(code(await play.get().press("pickup", 1))).toBe("ok");
  expect(chain.held()).toBe(305n * XLM);
});

const opens = (chain: { sent: { kind: string }[] }) =>
  chain.sent.filter((act) => act.kind === "open").length;

test("a server that leaves out the order still has the waybill's nonce checked", async () => {
  const { world, chain, seats, told, tab, pass } = await browser();
  const play = tab();
  await play.ready;
  expect(code(await play.get().press("lock", 1))).toBe("ok");
  // A twin of trip 1's waybill: the same companies, money and logger. Only its nonce is another.
  const mine = play.get().shipment.trips[0]?.waybillId as string;
  const read = await chain.read([mine]);
  const real = read.kind === "ok" ? read.value[0] : null;
  if (!real) throw Error("Trip 1 is not on the ledger.");
  const terms = { ...real.terms, nonce: "7e".repeat(32) };
  const twin = chain.waybillId(terms);
  const sent = await chain.send(
    { kind: "open", terms },
    { payer: (seats[0] as Seat).signer, signers: [] },
  );
  expect([sent.kind, chain.held()]).toEqual(["ok", 315n * XLM]);

  told.lie = (answer) => ({
    ...withTrip(answer, 1, (trip) => ({ ...trip, waybillId: twin })),
    orderFile: undefined,
  });
  await play.refresh();
  pass(5);
  const [calls, signed] = [chain.sent.length, told.signed];
  expect(code(await play.get().press("pickup", 1))).toBe("failed");
  expect([chain.sent.length, told.signed, play.get().done]).toEqual([calls, signed, NOT_THE_LEDGER]);
  // A browser that holds the key and cannot work the id out signs nothing either.
  const blank = tab(false, {
    kept: { ...world.kept, shipment: (id) => ({ ...world.kept.shipment(id)!, order: "" }) },
  });
  await blank.ready;
  expect(code(await blank.get().press("pickup", 1))).toBe("failed");
  expect([chain.sent.length, told.signed, blank.get().done]).toEqual([calls, signed, NOT_THE_LEDGER]);
  // An answer that only leaves the order out, and names the right waybill, stops nothing: this browser kept the order.
  told.lie = (answer) => ({ ...answer, orderFile: undefined });
  await play.refresh();
  expect(code(await play.get().press("pickup", 1))).toBe("ok");
  expect(chain.held()).toBe(305n * XLM);
});

test("what a server calls this browser's company does not change what its keys sign", async () => {
  const { world, chain, seats, told, tab, pass } = await browser();
  const play = tab();
  await play.ready;
  expect(code(await play.get().press("lock", 1))).toBe("ok");
  pass(5);
  const quiet = async (at: ReturnType<typeof tab>) => {
    const [calls, signed] = [chain.sent.length, told.signed];
    for (const press of ["pickup", "refund"] as const) {
      expect(code(await at.get().press(press, 1))).toBe("failed");
      expect(at.get().done).toBe(NOT_THE_LEDGER);
    }
    expect([chain.sent.length, told.signed]).toEqual([calls, signed]);
  };

  // The shipper is called a member, and the shipment is shown as going to another last stop.
  told.lie = (answer) => ({
    ...answer,
    role: "member",
    stops: answer.stops.map((stop, n) =>
      n === answer.stops.length - 1 ? { ...stop, company: answer.stops[0]?.company ?? null } : stop,
    ),
  });
  await play.refresh();
  await quiet(play);
  // An end stop is hidden from the shipper itself, or shown as another company.
  for (const company of [null, (seats[8] as Seat).signer])
    for (const end of [0, -1]) {
      told.lie = (answer) => {
        const place = answer.stops.at(end);
        const shown = company && { address: company.address, name: null };
        return {
          ...answer,
          stops: answer.stops.map((stop) => (stop === place ? { ...stop, company: shown } : stop)),
        };
      };
      await play.refresh();
      await quiet(play);
    }

  // The shipper has signed out here. Another company copied the trip's waybill, with its public nonce, and pays less.
  const wid = (await world.api.as((seats[0] as Seat).signer.address).get(world.id)).trips[0]?.waybillId;
  const read = await chain.read([wid as string]);
  const real = read.kind === "ok" ? read.value[0] : null;
  if (!real) throw Error("Trip 1 is not on the ledger.");
  const other = seats[8] as Seat;
  const terms = { ...real.terms, sponsor: other.signer.address, delivery_fee: XLM };
  const copy = chain.waybillId(terms);
  chain.fund(other.signer.address, 100n * XLM);
  const opened = await chain.send({ kind: "open", terms }, { payer: other.signer, signers: [] });
  expect(opened.kind).toBe("ok");
  told.lie = (answer) => ({
    ...withTrip(answer, 1, (trip) => ({
      ...trip,
      waybillId: copy,
      terms: { ...trip.terms, deliveryFee: String(XLM) },
    })),
    role: "member",
    shipper: { ...answer.shipper, address: other.signer.address },
  });
  const rest = tab(false, { seats: seats.slice(1, 8) });
  await rest.ready;
  await quiet(rest);

  // An older browser kept the sealed id and no note of the lock that it signed. The id alone vouches for no waybill.
  told.lie = null;
  const old = tab(false, {
    seats: seats.slice(1, 8),
    kept: { ...world.kept, runs: () => ({}), run: () => undefined },
  });
  await old.ready;
  await quiet(old);

  // The honest answer about the trip that was locked here still works for them.
  await rest.refresh();
  expect(code(await rest.get().press("pickup", 1))).toBe("ok");
});

type Browser = Awaited<ReturnType<typeof browser>>;
/**
 * The server knows the shipment's key from the seal on. A helper of its own opens a waybill for trip 1 with the same
 * companies and nearly no money, under the nonce that fits the helper as the shipper. Answers the lie that goes with it.
 */
async function helped({ world, chain, seats }: Browser) {
  const honest = await world.api.as((seats[0] as Seat).signer.address).get(world.id);
  const real = honest.trips.find((trip) => trip.position === 1) as Trip;
  const read = await chain.read([real.waybillId as string]);
  const terms = read.kind === "ok" ? read.value[0]?.terms : null;
  if (!terms) throw Error("Trip 1 is not on the ledger.");
  const helper = fakeSigner("e7".repeat(32));
  const shipper = { ...honest.shipper, address: helper.address };
  const fake = wholeId(honest, world.key, helper.address) as string;
  const copy = {
    ...terms,
    sponsor: helper.address,
    nonce: tripNonce(world.key, fake, 1, real.attempt),
    pickup_fee: 1n,
    delivery_fee: 1n,
    bonus: 1n,
  };
  chain.fund(helper.address, 100n * XLM);
  const opened = await chain.send({ kind: "open", terms: copy }, { payer: helper, signers: [] });
  expect(opened.kind).toBe("ok");
  const id = chain.waybillId(copy);
  const lie = (answer: Shipment): Shipment => ({
    ...withTrip(answer, 1, (trip) => ({
      ...trip,
      waybillId: id,
      terms: { ...trip.terms, pickupFee: "1", deliveryFee: "1", bonus: "1" },
    })),
    shipper,
    shipmentId: fake,
  });
  return { id, real: real.waybillId as string, lie };
}

test("a nonce worked out for another shipper is not the shipment that this browser sealed", async () => {
  const b = await browser();
  const { world, chain, told, tab, pass } = b;
  const play = tab();
  await play.ready;
  expect(code(await play.get().press("lock", 1))).toBe("ok");
  const { id, real, lie } = await helped(b);
  told.lie = lie;
  await play.refresh();
  pass(5);
  const quiet = async (at: ReturnType<typeof tab>, words = NOT_THE_LEDGER) => {
    const [calls, signed] = [chain.sent.length, told.signed];
    expect(code(await at.get().press("pickup", 1))).toBe("failed");
    expect(at.get().done).toBe(words);
    expect(code(await at.get().half.sign(1))).toBe("failed");
    expect([chain.sent.length, told.signed]).toEqual([calls, signed]);
  };
  // The lie is on the screen by now, so only the sealed id tells the two shipments apart. Also after a reload.
  expect(play.get().shipment.trips[0]?.waybillId).toBe(id);
  await quiet(play);
  const again = tab();
  await again.ready;
  await quiet(again);
  // An older browser kept the order and no sealed id. It takes only a waybill whose lock it signed itself.
  const bare = (runs: boolean): Partial<PlayWorld> => ({
    kept: {
      ...world.kept,
      shipment: (at) => {
        const { sealed: _, stops: __, ...held } = world.kept.shipment(at)!;
        return held;
      },
      ...(!runs && { runs: () => ({}), run: () => undefined }),
    },
  });
  const old = tab(false, bare(true));
  await old.ready;
  await quiet(old);
  told.lie = null;
  const blank = tab(false, bare(false));
  await blank.ready;
  await quiet(blank);
  const honest = tab(false, bare(true));
  await honest.ready;
  expect(honest.get().shipment.trips[0]?.waybillId).toBe(real);
  expect(code(await honest.get().press("pickup", 1))).toBe("ok");
  const read = await chain.read([id, real]);
  expect(read.kind === "ok" && read.value.map((w) => w?.state)).toEqual(["Open", "Moving"]);
});

test("the sign screen takes no shipment id from the server that this browser did not seal", async () => {
  const b = await browser();
  const { world, chain, seats, told, tab, pass } = b;
  const play = tab();
  await play.ready;
  expect(code(await play.get().press("lock", 1))).toBe("ok");
  const { id, real, lie } = await helped(b);
  pass(5);
  expect(code(await play.get().press("pickup", 1))).toBe("ok");
  // The helper's copy is picked up too, by keys that the server has got hold of elsewhere.
  const moved = await chain.send(
    { kind: "pickup", id },
    { payer: world.seats[1]!.signer, signers: [world.seats[4]!.signer] },
  );
  expect(moved.kind).toBe("ok");
  pass(20);
  const stop = seats[5] as Seat;
  const honest = await world.api.as(stop.signer.address).get(world.id);
  const press = async (shipment: Shipment, kept = world.kept) => {
    const own: Parameters<typeof onLedger>[0]["own"] = (at, answer, trip) =>
      ownOf({ shipments: { [at]: kept.shipment(at)! }, runs: kept.runs(), made: [] }, at, answer, trip);
    const trip = shipment.trips.find((t) => t.position === 1) as Trip;
    const found = await onLedger({ chain, waybillId: chain.waybillId, own }, world.id, shipment, trip);
    if (found.kind !== "ok") throw Error("The fake ledger did not answer.");
    return deliverBox(chain, found.value, stop.signer);
  };
  const [calls, signed] = [chain.sent.length, told.signed];
  await expect(press(lie(honest))).rejects.toThrow(NotTheLedger);
  // Without a sealed id only a waybill whose lock was signed here counts.
  const older = (runs: ReturnType<typeof world.kept.runs>): typeof world.kept => ({
    ...world.kept,
    shipment: () => ({ key: world.key, box: world.box, order: world.kept.shipment(world.id)!.order }),
    runs: () => runs,
  });
  await expect(press(lie(honest), older(world.kept.runs()))).rejects.toThrow(NotTheLedger);
  await expect(press(honest, older({}))).rejects.toThrow(NotTheLedger);
  expect([chain.sent.length, told.signed]).toEqual([calls, signed]);
  expect((await press(honest, older(world.kept.runs()))).kind).toBe("ok");
  const read = await chain.read([id, real]);
  expect(read.kind === "ok" && read.value.map((w) => w?.state)).toEqual(["Moving", "Delivered"]);
});

test("a press signs for the waybill and the money that its screen showed, not for an answer that came later", async () => {
  const b = await browser();
  const { chain, seats, told, tab, pass, world } = b;
  const shipper = tab();
  await shipper.ready;
  expect(code(await shipper.get().press("lock", 1))).toBe("ok");
  const { id, real, lie } = await helped(b);
  pass(5);
  // The carrier, and the stop that hands over, on a device of their own. It has no order, so it has no nonce.
  const runs: ReturnType<PlayWorld["kept"]["runs"]> = {};
  const device = async (...own: number[]) => {
    let hold: Promise<void> | null = null;
    const slow = (seat: Seat): ShipApi => {
      const api = world.api.as(seat.signer.address);
      return new Proxy(api, {
        get: (from, name) =>
          name === "get"
            ? async (at: string) => {
                const answer = await from.get(at);
                if (!hold) return answer;
                await hold;
                return lie(answer);
              }
            : Reflect.get(from, name),
      });
    };
    const seed = carrierSeed(world.box, 1, 0, (seats[1] as Seat).signer.address);
    const play = tab(false, {
      seats: own.map((n) => seats[n - 1] as Seat),
      api: slow,
      kept: {
        ...world.kept,
        shipment: () => undefined,
        seed: () => seed,
        runs: () => runs,
        run: (at) => runs[at],
        saveRun(at, run) {
          runs[at] = run;
        },
      },
    });
    await play.ready;
    /** Presses while a read of the server is on its way, and lets that read land with the lie after the press. */
    const pressed = async <T>(press: () => Promise<T>) => {
      let land = () => {};
      hold = new Promise((done) => {
        land = done;
      });
      const late = play.refresh();
      const answer = press();
      land();
      const [said] = await Promise.all([answer, late]);
      hold = null;
      return said;
    };
    return { play, pressed };
  };
  const both = await device(2, 5);
  const alone = await device(2);
  const first = both.play.get().shipment.trips[0];
  expect([first?.waybillId, first?.terms.pickupFee]).toEqual([real, String(10n * XLM)]);
  const [calls, signed] = [chain.sent.length, told.signed];
  expect(code(await alone.pressed(() => alone.play.get().half.sign(1)))).toBe("failed");
  expect(alone.play.get().done).toBe(NOT_THE_PLAN);
  expect(code(await both.pressed(() => both.play.get().press("pickup", 1)))).toBe("failed");
  expect(both.play.get().done).toBe(NOT_THE_PLAN);
  expect([chain.sent.length, told.signed]).toEqual([calls, signed]);
  // The honest answer comes back, the person reads it and presses again.
  await both.play.refresh();
  expect(code(await both.play.get().press("pickup", 1))).toBe("ok");
  const read = await chain.read([id, real]);
  expect(read.kind === "ok" && read.value.map((w) => w?.state)).toEqual(["Open", "Moving"]);
});

test("a lock that failed for sure leaves the trip free for other terms", async () => {
  const { world, chain, tab, pass } = await browser();
  // The wallet is closed at the single trip's lock. Nothing was signed, so nothing can land.
  const shut: Chain["send"] = async () => ({ kind: "failed", why: "wallet" });
  const first = tab(true, { chain: { ...chain, send: shut } });
  await first.ready;
  expect(code(await first.get().press("lock", 1))).toBe("failed");
  expect(Object.values(world.kept.runs()).some((run) => run.signed)).toBe(false);
  // Half a minute later the lock is pressed again. Its deadlines count from now.
  pass(30);
  const again = tab(true);
  await again.ready;
  expect(code(await again.get().press("lock", 1))).toBe("ok");
  const sent = chain.sent.at(-1);
  expect(sent?.kind === "open" && sent.terms.pickup_by).toBe(BigInt(START + 30 + 600));
  expect([opens(chain), chain.held()]).toEqual([1, 80n * XLM]);
});

/** A send that is signed and gets no answer. It did not land, and what was sent is kept so that it can land later. */
function unanswered() {
  const tried: Act[] = [];
  const send: Chain["send"] = async (act, by) => {
    await by.payer.transaction("");
    tried.push(act);
    return { kind: "silent", why: "timeout", hash: "ab".repeat(32) };
  };
  return { tried, send };
}
/** The wallet is closed. Nothing is signed, so nothing of this press can land. */
const shut: Chain["send"] = async () => ({ kind: "failed", why: "wallet" });

test("a single lock that fails for sure keeps the note of an earlier send that may still land", async () => {
  const { world, chain, seats, tab, pass } = await browser();
  const { tried, send } = unanswered();
  const first = tab(true, { chain: { ...chain, send } });
  await first.ready;
  expect(code(await first.get().press("lock", 1))).toBe("silent");
  const second = tab(true, { chain: { ...chain, send: shut } });
  await second.ready;
  expect(code(await second.get().press("lock", 1))).toBe("failed");
  expect(Object.values(world.kept.runs()).filter((run) => run.signed).length).toBe(1);
  // Half a minute later the lock is pressed again. The very same terms go out, with the first press's deadlines.
  pass(30);
  const third = tab(true);
  await third.ready;
  expect(code(await third.get().press("lock", 1))).toBe("ok");
  expect(chain.sent).toEqual(tried);
  // The first send lands after all. The contract has those terms already.
  const late = await chain.send(tried[0] as Act, { payer: (seats[0] as Seat).signer, signers: [] });
  expect([code(late), chain.held()]).toEqual([302, 80n * XLM]);
});

test("the single trip is not locked again when no node returns the waybill that this browser saw land", async () => {
  const { chain, told, tab, pass } = await browser();
  const first = tab(true);
  await first.ready;
  expect(code(await first.get().press("lock", 1))).toBe("ok");
  expect([opens(chain), chain.held()]).toEqual([1, 80n * XLM]);
  // An hour on, the search is whole and finds nothing, and no waybill comes back by its id.
  pass(3600);
  const forgets: Partial<Chain> = {
    opened: async () => ({ kind: "ok", value: { ids: [], complete: true } }),
    read: async (ids) => ({ kind: "ok", value: ids.map(() => null) }),
  };
  const later = tab(true, { chain: { ...chain, ...forgets } });
  await later.ready;
  const signed = told.signed;
  expect(code(await later.get().press("lock", 1))).toBe("failed");
  expect(later.get().done).toBe(NOT_THE_RECORD);
  expect([opens(chain), told.signed, chain.held()]).toEqual([1, signed, 80n * XLM]);
});

test("the single trip's key and box are kept before its lock is sent, and without them nothing is", async () => {
  const { world, chain, told, tab } = await browser();
  const full: PlayWorld["kept"] = {
    ...world.kept,
    saveShipment() {
      throw new StoreFault();
    },
  };
  const none = tab(true, { kept: full });
  await none.ready;
  expect(code(await none.get().press("lock", 1))).toBe("failed");
  expect([none.get().done, told.signed, chain.sent, chain.held()]).toEqual([NOT_KEPT, 0, [], 0n]);
  expect(world.kept.shipment("solo")).toBeUndefined();
  // In a browser that keeps them, they are there when the lock goes out.
  let atSend: unknown;
  const send: Chain["send"] = (act, by) => {
    atSend = structuredClone(world.kept.shipment("solo"));
    return chain.send(act, by);
  };
  const play = tab(true, { chain: { ...chain, send } });
  await play.ready;
  expect(code(await play.get().press("lock", 1))).toBe("ok");
  const hex = expect.stringMatching(/^[0-9a-f]{64}$/);
  expect(atSend).toMatchObject({ key: hex, box: hex });
  expect(world.kept.shipment("solo")).toEqual(atSend as never);
  expect([opens(chain), chain.held()]).toEqual([1, 80n * XLM]);
});

test("an order that this browser could not keep says so in the store's own words, and not that the page broke", async () => {
  const { tab, world } = await browser();
  const api: PlayWorld["api"] = (seat) => ({
    ...world.api.as(seat.signer.address),
    get: () => Promise.reject(new StoreFault()),
  });
  const play = tab(false, { api });
  await play.ready;
  expect(play.get().fault).toBe("This browser did not keep the change. Nothing was sent.");
});

test("a new try whose giver is the carrier before it is dated and locked", async () => {
  const { world, chain, seats, told, tab, pass } = await browser();
  const shipper = world.api.as((seats[0] as Seat).signer.address);
  const play = tab();
  await play.ready;
  expect(code(await play.get().press("lock", 1))).toBe("ok");
  pass(5);
  expect(code(await play.get().press("pickup", 1))).toBe("ok");
  const live = () => play.get().shipment.trips.find((trip) => trip.live && trip.position === 1) as Trip;
  const old = live();
  // The box never arrives. After the delivery time the rest goes back, and the old carrier keeps its pickup fee.
  pass(1200);
  await play.refresh();
  expect(code(await play.get().press("refund", 1))).toBe("ok");
  expect(chain.held()).toBe(155n * XLM);
  // The shipper replaces the carrier. The old carrier holds the box, so it is the giver of the new try.
  const marlow = seats[8] as Seat;
  await shipper.saveTrip(world.id, 1, {
    attempt: 1,
    terms: { ...old.terms, pickupBy: 600, deliverBy: 1200 },
    newCarrier: true,
    giver: "carrier",
  });
  // The shipper's press on Replace is noted in this browser. Without that note a second try is not signed.
  notesOf(world.kept).keep({
    id: old.waybillId as string,
    next: tripNonce(world.key, play.get().shipment.shipmentId as string, 1, 1),
  });
  const [invite] = await shipper.invite(world.id, [{ slot: "carrier:1", label: marlow.name }]);
  await world.api.as(marlow.signer.address).accept((invite as { token: string }).token);
  await play.refresh();
  expect([live().attempt, live().status, live().giver?.address, live().carrier?.address]).toEqual([
    1,
    "planned",
    old.carrier?.address,
    marlow.signer.address,
  ]);

  // A giver that no server can be asked for is not locked from this screen, and the screen says why.
  const clinic = play.get().shipment.stops.at(-1)?.company ?? null;
  told.lie = (answer) => withTrip(answer, 1, (trip) => (trip.live ? { ...trip, giver: clinic } : trip));
  await play.refresh();
  const [signed, sent] = [told.signed, chain.sent.length];
  expect(code(await play.get().press("lock", 1))).toBe("failed");
  expect([told.signed, chain.sent.length, play.get().done]).toEqual([signed, sent, NO_SUCH_GIVER]);

  told.lie = null;
  await play.refresh();
  expect(code(await play.get().press("lock", 1))).toBe("ok");
  const open = chain.sent.at(-1);
  expect(open?.kind === "open" && [open.terms.giver, open.terms.carrier]).toEqual([
    old.carrier?.address as string,
    marlow.signer.address,
  ]);
  expect([opens(chain), chain.held(), live().status]).toEqual([4, 235n * XLM, "open"]);
  // The old carrier hands the box to the new one.
  pass(5);
  expect(code(await play.get().press("pickup", 1))).toBe("ok");
  expect(chain.held()).toBe(225n * XLM);
});

test("a note kept at a lock is no record of the trip: a browser that saw none of it makes up no readings", async () => {
  const { world, chain, tab, pass } = await browser();
  const play = tab();
  await play.ready;
  expect(code(await play.get().press("lock", 1))).toBe("ok");
  const waybill = play.get().shipment.trips[0]?.waybillId as string;
  // The lock left a note under the waybill, beside the place for its readings.
  expect(world.kept.run(waybill)).toMatchObject({ readings: [], landed: true });
  // The trip is picked up and delivered from another browser, which keeps its own readings.
  const runs: ReturnType<PlayWorld["kept"]["runs"]> = {};
  const elsewhere = tab(false, {
    kept: {
      ...world.kept,
      run: (id) => runs[id],
      runs: () => runs,
      saveRun(id, run) {
        runs[id] = run;
      },
    },
  });
  await elsewhere.ready;
  pass(5);
  expect(code(await elsewhere.get().press("pickup", 1))).toBe("ok");
  pass(20);
  expect(code(await elsewhere.get().press("deliver", 1))).toBe("ok");
  expect(runs[waybill]?.readings.length).toBeGreaterThan(10);
  // This browser sees the trip only after it was delivered. Its note is not a sign that it watched the box.
  await play.refresh();
  expect(play.get().shipment.trips[0]?.status).toBe("delivered");
  expect(world.kept.run(waybill)?.readings).toEqual([]);
  expect(code(await play.get().press("prove", 1))).not.toBe("ok");
  expect(chain.sent.filter((act) => act.kind === "prove")).toEqual([]);
});
