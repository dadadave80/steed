import { afterEach, expect, test } from "bun:test";
import type { Trip } from "@steed/sdk/shipment-wire";
import type { Act, Answer, Chain } from "@steed/sdk/waybill-types";
import { type FakeChain, fakeWorld, playWorld, storedWorld } from "./fake";
import { type LivePlay, makePlay, nextPress, type PlayWorld } from "./play";
import { PLAY, SHIPMENT, START } from "./sample";
import { type Press, type ShipApi, ShipFault } from "./types";

const XLM = 10_000_000n;
const code = (answer: Answer<unknown>) => (answer.kind === "refused" ? answer.code : answer.kind);
const line = (play: LivePlay) =>
  [play.money.toLock, play.money.locked, play.money.carriers, play.money.back].map((n) =>
    String(n / XLM),
  );
const states = (play: LivePlay) => play.shipment.trips.map((trip) => trip.status);
const count = (chain: FakeChain, kind: Act["kind"]) =>
  chain.sent.filter((act) => act.kind === kind).length;
const tick = () => new Promise((done) => setTimeout(done, 0));

/** One browser: a ledger, a server and a store. Each tab is a play with its own memory. */
async function browser() {
  let now = START;
  const world = await fakeWorld(() => now);
  const tab = (over: Partial<PlayWorld> = {}, solo = false) =>
    makePlay(
      {
        ...playWorld(world),
        wait: async (ms) => {
          now += Math.ceil(ms / 1000);
        },
        ...over,
      },
      world.id,
      solo,
    );
  return {
    world,
    chain: world.chain,
    tab,
    pass(seconds: number) {
      now += seconds;
    },
  };
}
const fetched: string[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
  fetched.push(String(input));
  throw Error("No test here may fetch.");
}) as unknown as typeof fetch;
afterEach(() => {
  expect(fetched).toEqual([]);
});
process.on("exit", () => {
  globalThis.fetch = realFetch;
});

test("resume_after_one_lock_sends_two", async () => {
  const { world, chain, tab } = await browser();
  // Stellar goes quiet after the first of the three locks.
  let opens = 0;
  const quiet: Chain["send"] = async (act, by) =>
    act.kind === "open" && ++opens > 1 ? { kind: "silent", why: "down" } : chain.send(act, by);
  const first = tab({ chain: { ...chain, send: quiet } });
  await first.ready;
  expect(code(await first.get().press("lock", 1))).toBe("silent");
  expect([states(first.get()), chain.held()]).toEqual([["open", "waiting", "waiting"], 80n * XLM]);
  expect(first.get().done).toBe(
    "Stellar did not answer. That is not a refusal. Nothing moved. Send it again.",
  );

  // The tab is closed. A new play has the ledger, the server and the store, and no memory.
  const second = tab();
  await second.ready;
  expect([second.get().next, line(second.get())]).toEqual([
    { press: "lock", position: 2, seat: 1 },
    ["155", "80", "0", "0"],
  ]);
  expect(code(await second.get().press("lock", 2))).toBe("ok");
  expect(count(chain, "open")).toBe(3);
  expect(chain.held()).toBe(2_350_000_000n);
  expect(states(second.get())).toEqual(["open", "open", "open"]);
  expect(second.get().done).toBe("Done as Alder Vale Medical: 235 XLM locked in 3 waybills.");
  expect(new Set(chain.sent.map((act) => (act.kind === "open" ? act.terms.nonce : ""))).size).toBe(3);

  // A third start finds nothing missing and sends nothing.
  const third = tab();
  await third.ready;
  expect(third.get().next).toEqual({ press: "pickup", position: 1, seat: 5 });
  expect(code(await third.get().press("lock", 1))).toBe("ok");
  expect([count(chain, "open"), chain.held()]).toEqual([3, 235n * XLM]);
  expect(world.api.dump().rows[0]?.tries.every((t) => t.waybillId)).toBe(true);
});

test("two_presses_send_once", async () => {
  const { chain, world, tab, pass } = await browser();
  const play = tab();
  await play.ready;
  // One tab, two presses in one tick.
  const locks = await Promise.all([play.get().press("lock", 1), play.get().press("lock", 1)]);
  expect(locks.map(code)).toEqual(["ok", "failed"]);
  expect([count(chain, "open"), chain.held(), play.get().busy]).toEqual([3, 235n * XLM, null]);
  expect(play.get().done).toBe("Done as Alder Vale Medical: 235 XLM locked in 3 waybills.");
  pass(5);
  const pickups = await Promise.all([play.get().press("pickup", 1), play.get().press("pickup", 1)]);
  expect(pickups.map(code)).toEqual(["ok", "failed"]);
  expect([count(chain, "pickup"), chain.balance(world.seats[1]!.signer.address)]).toEqual([
    1,
    10n * XLM,
  ]);

  // Two tabs over one store press the same thing in the same tick. One sends, the other waits for the ledger.
  const [here, there] = [tab(), tab()];
  await Promise.all([here.ready, there.ready]);
  pass(15);
  const both = await Promise.all([here.get().press("deliver", 1), there.get().press("deliver", 1)]);
  expect(both.map(code).sort()).toEqual(["failed", "ok"]);
  expect([count(chain, "deliver"), chain.held()]).toEqual([1, 175n * XLM]);
  await Promise.all([here.refresh(), there.refresh()]);
  expect([states(here.get())[0], states(there.get())[0]]).toEqual(["delivered", "delivered"]);
  // A tab that has not looked since presses a step the other tab already sent. It reads first and sends nothing.
  const late = tab();
  await late.ready;
  pass(5);
  expect(code(await here.get().press("prove", 1))).toBe("ok");
  expect(code(await late.get().press("prove", 1))).toBe("ok");
  expect(count(chain, "prove")).toBe(1);
});

test("two_tabs_lock_once_and_302_is_never_an_error_on_screen", async () => {
  const { chain, tab } = await browser();
  const [here, there] = [tab(), tab()];
  await Promise.all([here.ready, there.ready]);
  const both = await Promise.all([here.get().press("lock", 1), there.get().press("lock", 1)]);
  expect(both.map(code).sort()).toEqual(["failed", "ok"]);
  expect([count(chain, "open"), chain.held()]).toEqual([3, 235n * XLM]);
  await there.refresh();
  expect([states(here.get()), states(there.get())]).toEqual([
    ["open", "open", "open"],
    ["open", "open", "open"],
  ]);

  // A browser with no locks. The first tab's three opens are still on their way when the second tab reads the
  // ledger, so the second sends the same three. They land, and the first tab's then get Exists, 302, from the
  // contract. That is "already locked". Nothing is locked twice and no error is shown.
  const other = await browser();
  let land = () => {};
  const held = new Promise<void>((done) => {
    land = done;
  });
  const slow: Chain["send"] = async (act, by) => {
    await held;
    return other.chain.send(act, by);
  };
  const free: PlayWorld["alone"] = (_, work) => work();
  const first = other.tab({ chain: { ...other.chain, send: slow }, alone: free });
  const second = other.tab({ alone: free });
  await Promise.all([first.ready, second.ready]);
  const early = first.get().press("lock", 1);
  for (let n = 0; n < 50 && first.get().shipment.trips[2]?.status !== "waiting"; n++) await tick();
  expect(states(first.get())).toEqual(["waiting", "waiting", "waiting"]);
  expect(code(await second.get().press("lock", 1))).toBe("ok");
  expect([count(other.chain, "open"), other.chain.held()]).toEqual([3, 235n * XLM]);
  land();
  expect(code(await early)).toBe("ok");
  // One more open went out, got 302, and the page then read the ledger and sent no more.
  expect([count(other.chain, "open"), other.chain.held()]).toEqual([4, 235n * XLM]);
  expect(first.get().done).toBe("Done as Alder Vale Medical: 235 XLM locked in 3 waybills.");
  expect(states(first.get())).toEqual(["open", "open", "open"]);
});

test("silent_after_sending_reads_before_it_sends_again", async () => {
  const { chain, world, tab, pass } = await browser();
  // Every send lands, and its answer is lost on the way back.
  let blind = 0;
  let thenBlind = 0;
  const lost: Chain["send"] = async (act, by) => {
    const sent = await chain.send(act, by);
    blind = thenBlind;
    return sent.kind === "ok" ? { kind: "silent", why: "timeout", hash: sent.value.hash } : sent;
  };
  const read: Chain["read"] = async (ids) =>
    blind-- > 0 ? { kind: "silent", why: "down" } : chain.read(ids);
  const play = tab({ chain: { ...chain, send: lost, read } });
  await play.ready;
  // The page looks each one up, finds it on the ledger and says so. Nothing is sent a second time.
  expect(code(await play.get().press("lock", 1))).toBe("ok");
  expect([count(chain, "open"), chain.held()]).toEqual([3, 235n * XLM]);
  pass(5);
  expect(code(await play.get().press("pickup", 1))).toBe("ok");
  expect(play.get().done).toBe(
    "Done as Sorrel Biologics and Brine Line Marine: pickup signed. Brine Line has 10.",
  );
  expect(count(chain, "pickup")).toBe(1);

  // Now the look-up gets no answer either. The page says it may have landed, and never "refused".
  pass(15);
  thenBlind = 1;
  expect(code(await play.get().press("deliver", 1))).toBe("silent");
  thenBlind = 0;
  expect(play.get().done).toBe(
    "Stellar took too long to answer. That is not a refusal. It was sent and may have landed. Steed reads the ledger before anything is sent again.",
  );
  expect(world.chain.balance(world.seats[1]!.signer.address)).toBe(60n * XLM);
  // The next press reads first, sees the delivery and sends nothing.
  await play.refresh();
  expect(states(play.get())[0]).toBe("delivered");
  expect(code(await play.get().press("deliver", 1))).toBe("ok");
  expect([count(chain, "deliver"), chain.held()]).toEqual([1, 175n * XLM]);
});

test("the_next_pickup_waits_for_the_delivery", async () => {
  const { chain, tab, pass } = await browser();
  // The proof of trip 1 takes its time on the way to the ledger.
  let land = () => {};
  const held = new Promise<void>((done) => {
    land = done;
  });
  const slow: Chain["send"] = async (act, by) => {
    if (act.kind === "prove") await held;
    return chain.send(act, by);
  };
  const play = tab({ chain: { ...chain, send: slow } });
  await play.ready;
  await play.get().press("lock", 1);
  expect(play.get().next).toEqual({ press: "pickup", position: 1, seat: 5 });
  // The box has not left the factory. Trip 2 cannot start.
  expect(code(await play.get().press("pickup", 2))).toBe("failed");
  expect(play.get().done).toBe("The box is still on trip 1.");
  pass(5);
  await play.get().press("pickup", 1);
  expect(play.get().next).toEqual({ press: "openBox", position: 1, seat: 2 });
  expect(code(await play.get().press("pickup", 2))).toBe("failed");
  pass(15);
  await play.refresh();
  expect(play.get().next).toEqual({ press: "deliver", position: 1, seat: 6 });
  expect(code(await play.get().press("pickup", 2))).toBe("failed");
  expect(count(chain, "pickup")).toBe(1);
  await play.get().press("deliver", 1);
  await play.get().press("changeAnswer", 1);
  await play.get().press("swapReadings", 1);
  expect(play.get().next).toEqual({ press: "prove", position: 1, seat: 1 });

  // The proof is sent, and the next pickup goes ahead while it is on its way.
  const proof = play.get().press("prove", 1);
  for (let n = 0; n < 50 && !play.get().proving.includes(1); n++) await tick();
  expect([play.get().proving, play.get().busy, states(play.get())[0]]).toEqual([[1], null, "delivered"]);
  expect(play.get().next).toEqual({ press: "pickup", position: 2, seat: 6 });
  expect(play.get().done).toBe("Sent as Alder Vale Medical: the proof of trip 1. Anyone can send one.");
  pass(5);
  expect(code(await play.get().press("pickup", 2))).toBe("ok");
  // The two lies are on the ledger as failed calls. The proof is not there yet.
  expect([states(play.get()), count(chain, "prove")]).toEqual([["delivered", "moving", "open"], 2]);
  land();
  expect(code(await proof)).toBe("ok");
  expect(count(chain, "prove")).toBe(3);
  expect([states(play.get()), play.get().proving]).toEqual([["cold", "moving", "open"], []]);
  // The later press keeps its own line on the slip.
  expect(play.get().done).toBe(
    "Done as Pier 9 Cold Store and Kestrel Freight: pickup signed. Kestrel has 15.",
  );
});

const presses: Record<string, Press> = {
  "Lock 235 XLM": "lock",
  "Sign the pickup": "pickup",
  "Open the box": "openBox",
  "Sign for 400 doses": "deliver",
  "Change the answer": "changeAnswer",
  "Swap the readings": "swapReadings",
  "Settle with the real proof": "prove",
  "File the proof": "prove",
};
test("both_routes_match_the_sample", async () => {
  for (const route of ["shut", "trip1Warm", "pagePlaysTrip1"] as const) {
    const { chain, tab, pass } = await browser();
    const play = tab();
    const seen: string[] = [];
    // A trip whose waybill is registered and not on the ledger yet is still to lock. The sample calls it planned.
    const now = (p: LivePlay) =>
      JSON.stringify([states(p).map((state) => (state === "waiting" ? "planned" : state)), line(p)]);
    play.subscribe((p) => {
      if (p.ready && seen.at(-1) !== now(p)) seen.push(now(p));
    });
    await play.ready;
    const steps = PLAY[route].map((step) => ({
      ...step,
      want: JSON.stringify([
        step.states,
        [step.money.toLock, step.money.locked, step.money.carriers, step.money.back],
      ]),
    }));
    for (const step of steps) {
      const press = presses[step.button];
      const itself = step.button === "or let the page play this trip";
      if (!press && !itself) continue;
      pass(5);
      if (press === "deliver") pass(15);
      await play.refresh();
      // Every pressed step starts from the sample's states and money, and is offered to the sample's seat.
      expect([route, step.at, now(play.get())]).toEqual([route, step.at, step.want]);
      const next = play.get().next;
      expect<unknown[]>([route, step.at, next?.press, next?.seat, play.get().me.n]).toEqual([
        route,
        step.at,
        itself ? "pickup" : press,
        step.seat,
        step.seat,
      ]);
      if (itself) await play.get().playItself(next?.position ?? 0);
      else if (press === "changeAnswer" || press === "swapReadings")
        expect(code(await play.get().press(press, next?.position ?? 0))).toBe(307);
      else expect(code(await play.get().press(press as Press, next?.position ?? 0))).toBe("ok");
    }
    // Every money step of the sample was on screen, in the sample's order, and nothing else was.
    const wanted = steps.map((step) => step.want).filter((want, n, all) => want !== all[n - 1]);
    expect([route, seen]).toEqual([route, wanted]);
    const last = steps.at(-1);
    expect<unknown[]>([play.get().next, play.get().me.n, chain.held()]).toEqual([null, last?.seat, 0n]);
    if (route === "pagePlaysTrip1") expect(play.get().pagePlayed).toEqual([1]);
  }
});

test("solo_plays_one_trip_with_no_server", async () => {
  const { chain, world, tab, pass } = await browser();
  const server: string[] = [];
  const api = () =>
    new Proxy({} as ShipApi, {
      get: (_, route) => () => {
        server.push(String(route));
        throw Error("A single trip never asks the server.");
      },
    });
  const play = tab({ api }, true);
  await play.ready;
  expect([play.get().shipment.trips.length, play.get().shipment.stops.length]).toEqual([1, 2]);
  expect(play.get().next).toEqual({ press: "lock", position: 1, seat: 1 });
  expect(code(await play.get().press("lock", 1))).toBe("ok");
  expect([chain.held(), line(play.get())]).toEqual([80n * XLM, ["0", "80", "0", "0"]]);
  expect(play.get().done).toBe("Done as Alder Vale Medical: 80 XLM locked in 1 waybill.");
  pass(5);
  expect(play.get().next).toEqual({ press: "pickup", position: 1, seat: 5 });
  await play.get().press("pickup", 1);

  // A reload in the middle: the trip is found again on the ledger, by its nonce.
  const again = tab({ api }, true);
  await again.ready;
  expect(states(again.get())).toEqual(["moving"]);
  await again.get().press("openBox", 1);
  pass(20);
  await again.refresh();
  expect(again.get().next).toEqual({ press: "deliver", position: 1, seat: 6 });
  await again.get().press("deliver", 1);
  expect(line(again.get())).toEqual(["0", "20", "60", "0"]);
  expect(code(await again.get().press("prove", 1))).toBe("ok");
  expect([states(again.get()), line(again.get()), chain.held()]).toEqual([
    ["warm"],
    ["0", "0", "60", "20"],
    0n,
  ]);
  expect(again.get().next).toBeNull();
  // 80 locked, then 60 and 20. Neither the play nor anything under it asked the server or fetched.
  expect(chain.balance(world.seats[1]!.signer.address)).toBe(60n * XLM);
  expect([count(chain, "open"), server]).toEqual([1, []]);
});

test("no_reading_leaves_the_browser", async () => {
  const { world, chain, tab, pass } = await browser();
  const out: string[] = [];
  const words = (value: unknown) =>
    JSON.stringify(value, (_, part) => (typeof part === "bigint" ? String(part) : part)) ?? "";
  const tapped = <T extends object>(target: T, name: string): T =>
    new Proxy(target, {
      get(from, key) {
        const found = Reflect.get(from, key);
        return typeof found !== "function"
          ? found
          : (...given: unknown[]) => {
              out.push(`${name}.${String(key)} ${words(given)}`);
              return found.apply(from, given);
            };
      },
    });
  const play = tab({
    chain: tapped(chain, "chain"),
    api: (seat) => tapped(world.api.as(seat.signer.address), "server"),
  });
  await play.ready;
  await play.get().press("lock", 1);
  pass(5);
  await play.get().press("pickup", 1);
  pass(3);
  await play.get().press("openBox", 1);
  pass(9);
  play.get().closeBox(1);
  pass(8);
  await play.get().press("deliver", 1);
  expect(code(await play.get().press("changeAnswer", 1))).toBe(307);
  expect(code(await play.get().press("swapReadings", 1))).toBe(307);
  expect(code(await play.get().press("prove", 1))).toBe("ok");
  expect(states(play.get())[0]).toBe("warm");

  const run = world.kept.run(play.get().shipment.trips[0]!.waybillId!)!;
  expect(run.readings.length).toBeGreaterThan(20);
  expect(run.readings.some((r) => r.opened) && run.readings.some((r) => r.centi > 800)).toBe(true);
  expect(
    out.some((sent) => sent.startsWith("chain.send")) && out.some((sent) => sent.startsWith("server.")),
  ).toBe(true);
  // Nothing sent to Stellar or to the server names a reading, a seal state, a temperature or the record's salt.
  // chain.opened is the SDK's name for "the waybills this shipper opened". It carries an address and no seal.
  const all = out.map((sent) => sent.replace(/^chain\.opened /, "chain.mine ")).join("\n");
  expect(
    out
      .filter((sent) => sent.startsWith("chain.opened"))
      .every((sent) => /^chain\.opened \["G[A-Z2-7]{55}"\]$/.test(sent)),
  ).toBe(true);
  expect(all).not.toMatch(/readings|centi|opened|salt|seal/i);
  expect(all).not.toContain(run.salt);
  for (const reading of new Set(run.readings.filter((r) => r.centi > 800).map((r) => String(r.centi))))
    expect(all).not.toContain(`:${reading}`);
  expect(all).not.toContain(words(run.readings).slice(1, 40));
  expect(fetched).toEqual([]);
});

test("an_opened_box_stays_opened_after_a_reload", async () => {
  let now = START;
  const kept = new Map<string, string>();
  const storage = {
    getItem: (key: string) => kept.get(key) ?? null,
    setItem: (key: string, value: string) => void kept.set(key, value),
  };
  const before = await storedWorld(storage, () => now);
  const play = makePlay(playWorld(before), before.id);
  await play.ready;
  await play.get().press("lock", 1);
  now += 5;
  await play.get().press("pickup", 1);
  expect(play.get().boxes[1]).toMatchObject({ open: false, opened: false, centi: 460, signed: false });
  now += 4;
  expect(code(await play.get().press("openBox", 1))).toBe("ok");
  expect(play.get().boxes[1]).toMatchObject({ open: true, opened: true });
  expect(play.get().done).toBe("Done as Brine Line Marine: box opened. The seal is broken.");
  now += 2;
  play.get().closeBox(1);
  // Closing the box does not close the seal.
  expect(play.get().boxes[1]).toMatchObject({ open: false, opened: true });

  // A hard reload: a new world from the storage, and a play with no memory.
  const after = await storedWorld(storage, () => now);
  const again = makePlay(playWorld(after), after.id);
  await again.ready;
  expect(again.get().boxes[1]).toMatchObject({ open: false, opened: true, signed: false });
  now += 15;
  await again.refresh();
  await again.get().press("deliver", 1);
  const box = again.get().boxes[1]!;
  expect([box.signed, box.opened, box.slots.length, box.openedFrom]).toEqual([true, true, 16, 4]);
  expect(box.failing).toBe(13);
  // The seal broke, so the cheat is the carrier's.
  expect(again.get().next).toEqual({ press: "changeAnswer", position: 1, seat: 2 });
  expect(code(await again.get().press("prove", 1))).toBe("ok");
  expect(again.get().shipment.trips[0]!.status).toBe("warm");

  // The next trip starts with a new, closed seal.
  now += 5;
  await again.get().press("pickup", 2);
  expect(again.get().boxes[2]).toMatchObject({ open: false, opened: false });
  now += 20;
  await again.refresh();
  await again.get().press("deliver", 2);
  expect(again.get().boxes[2]).toMatchObject({ opened: false, failing: 0, signed: true });
  expect(code(await again.get().press("prove", 2))).toBe("ok");
  expect(again.get().shipment.trips.map((t) => t.status)).toEqual(["warm", "cold", "open"]);
});

test("a refund before its time says when the money can come back", async () => {
  const { chain, tab, pass } = await browser();
  const play = tab();
  await play.ready;
  await play.get().press("lock", 1);
  pass(5);
  await play.get().press("pickup", 1);
  // Moving, 1,195 seconds before the delivery deadline.
  for (const press of ["refund", "withdraw"] as const) {
    expect(code(await play.get().press(press, 1))).toBe(306);
    expect(play.get().done).toBe(
      "The contract answered Early. This money cannot come back before 08:20.",
    );
  }
  pass(15);
  await play.get().press("deliver", 1);
  expect(code(await play.get().press("refund", 1))).toBe(306);
  expect(play.get().done).toBe("The contract answered Early. This money cannot come back before 08:05.");
  // A delivery that is too soon keeps its own words.
  pass(5);
  await play.get().press("prove", 1);
  await play.get().press("pickup", 2);
  expect(code(await play.get().press("deliver", 2))).toBe(306);
  expect(play.get().done).toBe("The contract answered Early. A few more seconds.");
  expect(chain.held()).toBe(140n * XLM);
});

test("a shipment the server will not show is never shown as the sample", async () => {
  const { chain, tab } = await browser();
  const shut = new Proxy({} as ShipApi, {
    get: () => async () => {
      throw new ShipFault(401, "NO_SESSION", "Sign in to see this.");
    },
  });
  const play = tab({ api: () => shut });
  await play.ready;
  expect([play.get().ready, play.get().fault, play.get().next]).toEqual([
    false,
    "Sign in to see this.",
    null,
  ]);
  expect(code(await play.get().press("lock", 1))).toBe("failed");
  expect(chain.sent).toEqual([]);
});

test("the next press is a pure reading of the shipment and the ledger", () => {
  // The sample standing still, with no ledger rows: the shipper locks.
  expect(nextPress(SHIPMENT, [], START)).toEqual({ press: "lock", position: 1, seat: 1 });
  const trips: Trip[] = SHIPMENT.trips.map((trip) => ({
    ...trip,
    status: "open",
    waybillId: String(trip.position).repeat(64),
    terms: {
      ...trip.terms,
      pickupBy: START + trip.terms.pickupBy,
      deliverBy: START + trip.terms.deliverBy,
    },
  }));
  const at = (first: Partial<Trip>, now: number, own = {}) =>
    nextPress({ ...SHIPMENT, trips: [{ ...trips[0]!, ...first }, trips[1]!, trips[2]!] }, [], now, own);
  expect(at({}, START)).toEqual({ press: "pickup", position: 1, seat: 5 });
  // Past a deadline the one thing left is to return the money, and anyone may.
  expect(at({}, START + 600)).toEqual({ press: "refund", position: 1, seat: 1 });
  const moving = { status: "moving" as const, pickedAt: START + 10 };
  expect(at(moving, START + 24)).toEqual({ press: "openBox", position: 1, seat: 2 });
  expect(at(moving, START + 25)).toEqual({ press: "deliver", position: 1, seat: 6 });
  expect(at(moving, START + 1200)).toEqual({ press: "refund", position: 1, seat: 1 });
  const delivered = { ...moving, status: "delivered" as const, deliveredAt: START + 30 };
  expect(at(delivered, START + 31)).toEqual({ press: "prove", position: 1, seat: 2 });
  expect(at(delivered, START + 329)).toEqual({ press: "prove", position: 1, seat: 2 });
  expect(at(delivered, START + 330)).toEqual({ press: "refund", position: 1, seat: 1 });
  expect(at(delivered, START + 31, { proving: new Set([1]) })).toEqual({
    press: "pickup",
    position: 2,
    seat: 6,
  });
  const cheat = (opened: boolean, done: Press[]) => ({
    cheat: { position: 1, opened, lies: done.map((press) => ({ press, hash: "" })) as never },
  });
  expect(at(delivered, START + 31, cheat(true, []))).toEqual({
    press: "changeAnswer",
    position: 1,
    seat: 2,
  });
  expect(at(delivered, START + 31, cheat(false, []))).toEqual({
    press: "changeAnswer",
    position: 1,
    seat: 1,
  });
  expect(at(delivered, START + 31, cheat(false, ["changeAnswer"]))).toEqual({
    press: "swapReadings",
    position: 1,
    seat: 1,
  });
  expect(at(delivered, START + 31, cheat(true, ["changeAnswer", "swapReadings"]))).toEqual({
    press: "prove",
    position: 1,
    seat: 2,
  });
  // A trip that went back before the box arrived stops the path until it is replaced.
  expect(at({ ...moving, status: "refunded" }, START + 1300)).toBeNull();
  expect(at({ ...delivered, status: "warm" }, START + 40)).toEqual({
    press: "pickup",
    position: 2,
    seat: 6,
  });
});
