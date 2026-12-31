import { afterEach, expect, test } from "bun:test";
import { carrierSeed } from "@steed/sdk/shipment";
import type { Company, Shipment, Trip } from "@steed/sdk/shipment-wire";
import type { Act, Answer, Chain, WaybillTerms } from "@steed/sdk/waybill-types";
import { LATE_PLAN, NOT_ALL_READ, NOT_THE_PLAN } from "./agreed";
import { type FakeChain, fakeWorld, playWorld, storedWorld } from "./fake";
import { type Kept, type LivePlay, makePlay, nextPress, type PlayWorld, type Run } from "./play";
import { PLAY, SHIPMENT, START } from "./sample";
import { SOLO } from "./store";
import { type Press, type Seat, type ShipApi, ShipFault } from "./types";
import { answerWords } from "./words";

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
    "80 XLM is locked in 1 waybill. Stellar did not answer. That is not a refusal. Trips 2 and 3 were not locked. Send it again.",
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
  expect(second.get().done).toBe("Done as Alder Vale Medical: 155 XLM locked in 2 waybills.");
  expect(new Set(chain.sent.map((act) => (act.kind === "open" ? act.terms.nonce : ""))).size).toBe(3);

  // A third start finds nothing missing and sends nothing.
  const third = tab();
  await third.ready;
  expect(third.get().next).toEqual({ press: "pickup", position: 1, seat: 5 });
  expect(code(await third.get().press("lock", 1))).toBe("ok");
  expect(third.get().done).toBe("Trips 1, 2 and 3 were already locked.");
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
  expect(first.get().done).toBe("Trips 1, 2 and 3 were already locked.");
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

test("a proof that lands late does not take the screen away from the trip that goes on", async () => {
  const { chain, tab, pass } = await browser();
  let land = () => {};
  const held = new Promise<void>((done) => {
    land = done;
  });
  // The ledger that is read may be behind the one that took the proof.
  let behind = 0;
  let old: Awaited<ReturnType<Chain["read"]>> | null = null;
  const play = tab({
    chain: {
      ...chain,
      send: async (act, by) => {
        if (act.kind !== "prove") return chain.send(act, by);
        await held;
        const answer = await chain.send(act, by);
        behind = 2;
        return answer;
      },
      read: async (ids) => {
        if (old && behind-- > 0) return old;
        old = structuredClone(await chain.read(ids));
        return old;
      },
    },
  });
  await play.ready;
  await play.get().press("lock", 1);
  await play.get().press("pickup", 1);
  pass(15);
  await play.refresh();
  await play.get().press("deliver", 1);
  await play.get().press("changeAnswer", 1);
  await play.get().press("swapReadings", 1);
  const proof = play.get().press("prove", 1);
  for (let n = 0; n < 50 && !play.get().proving.includes(1); n++) await tick();
  await play.get().press("pickup", 2);
  const seen: string[] = [];
  const look = ({ me, next }: LivePlay) => seen.push(`${me.name}: ${next?.press} ${next?.position}`);
  look(play.get());
  play.watch(look);
  land();
  expect(code(await proof)).toBe("ok");
  await play.refresh();
  await play.refresh();
  expect([...new Set(seen)]).toEqual(["Kestrel Freight: openBox 2"]);
  expect([states(play.get()), play.get().proving]).toEqual([["cold", "moving", "open"], []]);
});

const presses: Record<string, Press> = {
  "Lock 235 XLM": "lock",
  "Sign the pickup": "pickup",
  "Open the box": "openBox",
  "Sign for 400 doses, intact": "deliver",
  "Sign for 400 doses, opened": "deliver",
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
    if (route !== "pagePlaysTrip1") continue;
    expect(play.get().pagePlayed).toEqual([1]);
    // A reload still knows that the page played trip 1, so the cheat stays on trip 2.
    const again = tab();
    await again.ready;
    expect([again.get().pagePlayed, again.get().cheat]).toEqual([[1], 2]);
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

test("the slip counts all that a carrier of two trips has", async () => {
  const { world, chain, tab, pass } = await browser();
  const [shipper, brine] = world.seats.map((seat) => seat.signer.address) as [string, string];
  // Brine Line Marine takes trip 2 as well as trip 1.
  const api = world.api.as(shipper);
  const { terms } = (await api.get(world.id)).trips[1] as Trip;
  await api.saveTrip(world.id, 2, { attempt: 0, terms, newCarrier: true, giver: "stop" });
  const [invite] = await api.invite(world.id, [{ slot: "carrier:2", label: "Brine Line Marine" }]);
  await world.api.as(brine).accept(invite!.token);
  const play = tab();
  await play.ready;
  const press = async (p: Press, position: number) => {
    expect(code(await play.get().press(p, position))).toBe("ok");
    return play.get().done;
  };
  await press("lock", 1);
  await press("pickup", 1);
  pass(20);
  await press("deliver", 1);
  // With one trip paid so far, the words are the sample's.
  expect(await press("prove", 1)).toEndWith("Brine Line has all 80.");
  for (const [p, has] of [
    ["pickup", 95],
    ["deliver", 165],
    ["prove", 195],
  ] as const) {
    if (p === "deliver") pass(20);
    expect(await press(p, 2)).toEndWith(` Brine Line has ${has}.`);
    expect(chain.balance(brine)).toBe(BigInt(has) * XLM);
  }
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

test("an amount that cannot be read stops the trip screen only until the server is right again", async () => {
  const { chain, world, tab } = await browser();
  let bad = true;
  /** How many more reads are honest before the bad one. */
  let good = 0;
  const api: PlayWorld["api"] = (seat) => {
    const real = world.api.as(seat.signer.address);
    return new Proxy(real, {
      get: (from, name) =>
        name !== "get"
          ? Reflect.get(from, name)
          : async (id: string) => {
              const answer = await from.get(id);
              const trips = answer.trips.map((t) => ({ ...t, terms: { ...t.terms, bonus: "30.5" } }));
              return bad && good-- <= 0 ? { ...answer, trips } : answer;
            },
    });
  };
  const play = tab({ api });
  await play.ready;
  expect(play.get()).toMatchObject({ ready: false, next: null });
  bad = false;
  await play.refresh();
  expect([play.get().ready, play.get().fault]).toEqual([true, null]);
  // The same answer to the press's first read, or to the lock's own. Nothing is signed, and the next press locks.
  for (const honest of [0, 1]) {
    [bad, good] = [true, honest];
    expect(code(await play.get().press("lock", 1))).toBe("failed");
    expect([play.get().busy, chain.sent]).toEqual([null, []]);
    if (honest) expect(play.get().done).toBe(NOT_THE_PLAN);
    bad = false;
    await play.refresh();
  }
  expect(code(await play.get().press("lock", 1))).toBe("ok");
  expect(chain.held()).toBe(235n * XLM);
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
  // A trip whose carrier said nothing holds nobody back. Its proof is never the next step again.
  const unsaid = { unsaid: new Set([1]) };
  expect(at(delivered, START + 31, unsaid)).toEqual({ press: "pickup", position: 2, seat: 6 });
  expect(at(delivered, START + 330, unsaid)).toEqual({ press: "refund", position: 1, seat: 1 });
  // A proof that another browser has to file holds nobody back here either. The box is at the stop, and leaves with
  // the next carrier. When nothing else is left, that proof is what everybody waits for.
  const stop = trips[1]?.giver?.address as string;
  const [carrier, taker] = trips.map((t) => t.carrier) as [Company, Company];
  const only = (...seats: [n: number, address: string | undefined][]) => ({
    seats: seats.map(([n, address]) => ({ n, address })),
  });
  expect(at(delivered, START + 31, only([6, stop]))).toEqual({
    press: "pickup",
    position: 2,
    seat: 6,
    away: [taker],
  });
  expect(at(delivered, START + 31, only([2, carrier.address], [6, stop]))).toEqual({
    press: "prove",
    position: 1,
    seat: 2,
  });
  const rest = trips.map((t, n) => ({
    ...t,
    ...(n ? { status: "cold" as const, pickedAt: START, deliveredAt: START + 20 } : delivered),
  }));
  expect(
    nextPress({ ...SHIPMENT, trips: rest }, [], START + 31, only([6, stop]) as never),
  ).toMatchObject({ press: "prove", position: 1, away: [carrier] });
  const ended = { status: "cold" as const, pickedAt: START, deliveredAt: START + 20 };
  const alone = { ...SHIPMENT, trips: trips.map((t, n) => ({ ...t, ...(n ? ended : delivered) })) };
  expect(nextPress(alone, [], START + 31, unsaid)).toBeNull();
  expect(nextPress(alone, [], START + 330, unsaid)).toEqual({ press: "refund", position: 1, seat: 1 });
  // Trip 2 went back before it arrived, and trip 3 cannot start.
  const stuck = trips.map((t, n) => ({
    ...t,
    ...[delivered, { ...moving, status: "refunded" as const }, {}][n],
  }));
  expect(nextPress({ ...SHIPMENT, trips: stuck }, [], START + 31, unsaid)).toBeNull();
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
  // Money on a later trip whose deadline has passed can still go back, and it comes before anything else.
  expect(at({ ...moving, status: "refunded" }, START + 1500)).toEqual({
    press: "refund",
    position: 2,
    seat: 1,
  });
  const planned = { status: "planned" as const, waybillId: null };
  expect(at(planned, START + 599)).toEqual({ press: "lock", position: 1, seat: 1 });
  expect(at(planned, START + 1500)).toEqual({ press: "refund", position: 2, seat: 1 });
  // A later trip that is planned again does not hold up the box before it, where nobody can lock it now: in another
  // company's browser, and in the shipper's own while the new carrier has not accepted.
  const replan = (first: Partial<Trip>, second: Partial<Trip>, own = {}, now = START + 31) =>
    nextPress(
      { ...SHIPMENT, trips: [{ ...trips[0]!, ...first }, { ...trips[1]!, ...second }, trips[2]!] },
      [],
      now,
      own,
    );
  const shipper = SHIPMENT.shipper as Company;
  const waits = { press: "lock", position: 2, away: [shipper] };
  expect(replan(moving, planned, only([6, stop]))).toEqual({ press: "deliver", position: 1, seat: 6 });
  expect(replan(delivered, planned, only([2, carrier.address]))).toEqual({
    press: "prove",
    position: 1,
    seat: 2,
  });
  const nobody = { ...planned, carrier: null };
  const giver = trips[0]?.giver?.address;
  expect(replan({}, nobody, only([1, shipper.address], [5, giver]))).toMatchObject({
    press: "pickup",
    position: 1,
    away: [carrier],
  });
  expect(replan({}, planned, only([1, shipper.address], [5, giver]))).toMatchObject({ press: "lock" });
  // The box goes no further than the money does: trip 3 is locked, and it still waits for trip 2.
  expect(replan(delivered, planned, only([6, stop]))).toMatchObject(waits);
  expect(replan({ status: "cold" }, planned, only([6, stop]))).toMatchObject(waits);
  expect(replan({ status: "cold" }, nobody, only([1, shipper.address]))).toMatchObject({
    press: "lock",
    position: 2,
  });
  // A plan whose pickup time has passed is not offered for a lock.
  const unlocked = trips.map((trip) => ({ ...trip, status: "planned" as const, waybillId: null }));
  expect(nextPress({ ...SHIPMENT, trips: unlocked }, [], START + 599)).toEqual({
    press: "lock",
    position: 1,
    seat: 1,
  });
  expect(nextPress({ ...SHIPMENT, trips: unlocked }, [], START + 600)).toBeNull();

  // Only a company this browser holds is offered a press. The others are named as away, and no seat stands in.
  const seats = [{ n: 2 as const, address: trips[0]!.carrier!.address }];
  expect(at({}, START, { seats })).toEqual({
    press: "pickup",
    position: 1,
    seat: 2,
    away: [trips[0]!.giver!],
  });
  expect(at(moving, START + 25, { seats })).toEqual({
    press: "deliver",
    position: 1,
    seat: 2,
    away: [trips[0]!.receiver!],
  });
  expect(at(moving, START + 12, { seats })).toEqual({ press: "openBox", position: 1, seat: 2 });
  // One company of the waybill is enough for a refund, so nobody is waited for.
  expect(at({}, START + 600, { seats })).toEqual({ press: "refund", position: 1, seat: 2 });
  expect(at({ ...delivered, status: "warm" }, START + 40)).toEqual({
    press: "pickup",
    position: 2,
    seat: 6,
  });
});

test("a late refund does not stand in the way of a pickup or a delivery that this browser can make", () => {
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
  const [one, two] = trips as [Trip, Trip, Trip];
  /** Trip 1 was delivered, and its proof never came. Trip 2 is next, at the stop where trip 1 ended. */
  const first: Trip = { ...one, status: "delivered", pickedAt: START, deliveredAt: START + 30 };
  const now = START + 400;
  const next = (second: Partial<Trip>, ...companies: (Company | null)[]) =>
    nextPress(
      { ...SHIPMENT, trips: [first, { ...two, ...second }, trips[2]!] },
      [],
      now,
      companies.length
        ? { seats: companies.map((c, n) => ({ n: (n + 1) as 1, address: c?.address as string })) }
        : {},
    );
  const refund = (seat: Seat["n"]) => ({ press: "refund", position: 1, seat }) as const;
  const moving = { status: "moving" as const, pickedAt: now - 60 };
  // The stop holds the next box over, and the carrier takes it, before anybody thinks of the money.
  expect(next({}, two.giver, two.carrier)).toEqual({ press: "pickup", position: 2, seat: 1 });
  expect(next(moving, one.carrier, two.receiver)).toEqual({ press: "deliver", position: 2, seat: 2 });
  // Each of the two alone can sign its half and send it to the other.
  expect(next({}, two.giver)).toEqual({ press: "pickup", position: 2, seat: 1, away: [two.carrier!] });
  expect(next({}, one.giver, two.carrier)).toMatchObject({ press: "pickup", position: 2, seat: 2 });
  // The shipper's own browser returns its money first, whatever else it holds. So does the sample without seats.
  expect(next({}, SHIPMENT.shipper, two.giver, two.carrier)).toEqual(refund(1));
  expect(next({})).toEqual(refund(1));
  // Where the rest waits for a company somewhere else, the refund is what can be done here.
  expect(next(moving, one.receiver)).toEqual(refund(1));
  expect(next({ ...moving, status: "refunded" }, one.receiver)).toEqual(refund(1));
  // The carrier of both trips can do nothing more for the second one until its stop signs.
  expect(next(moving, one.carrier)).toEqual(refund(1));
  // A step whose own time has passed is no step any more: nobody is asked for a pickup that the contract refuses.
  expect(next({}, two.giver, two.carrier)?.press).toBe("pickup");
  const gone = { terms: { ...two.terms, pickupBy: now - 1 } };
  expect(next(gone, one.receiver, two.carrier)).toEqual(refund(1));
  expect(next(gone, two.carrier)).toEqual({ press: "refund", position: 2, seat: 1 });
  const unsigned = { ...moving, terms: { ...two.terms, deliverBy: now - 1 } };
  expect(next(unsigned, two.receiver)).toEqual({ press: "refund", position: 2, seat: 1 });
  // A proof that is still in time is worth the carrier's bonus, so it comes before somebody else's money too.
  const proof = { status: "delivered" as const, pickedAt: now - 60, deliveredAt: now - 30 };
  expect(next(proof, one.carrier, two.carrier)).toMatchObject({ press: "prove", position: 2 });
});

test("a stop signs for its box while the money of an earlier trip waits to go back", async () => {
  const { world, chain, tab, pass } = await browser();
  const whole = tab();
  await whole.ready;
  await whole.get().press("lock", 1);
  await whole.get().press("pickup", 1);
  pass(15);
  await whole.get().press("deliver", 1);
  await whole.get().press("pickup", 2);
  // Trip 1's carrier never files its proof, and the time for it ends while trip 2 is on its way.
  pass(400);
  // The hub (6) handed over at the end of trip 1, and here it holds the depot's (7) key too.
  const seats = world.seats.filter((seat) => [6, 7].includes(seat.n));
  const stop = tab({ seats });
  await stop.ready;
  expect(states(stop.get()).slice(0, 2)).toEqual(["delivered", "moving"]);
  expect(stop.get().next).toEqual({ press: "deliver", position: 2, seat: 7 });
  // The refund can still be pressed, from its own trip's screen.
  expect(code(await stop.get().press("refund", 1))).toBe("ok");
  expect(stop.get().next).toEqual({ press: "deliver", position: 2, seat: 7 });
  expect(code(await stop.get().press("deliver", 2))).toBe("ok");
  expect(count(chain, "deliver")).toBe(2);
});

test("coming_back_late_after_one_lock_returns_the_money_first", async () => {
  const { chain, tab, pass } = await browser();
  // Stellar goes quiet after the first of the three locks, and the tab is closed.
  let sends = 0;
  const quiet: Chain["send"] = async (act, by) =>
    act.kind === "open" && ++sends > 1 ? { kind: "silent", why: "down" } : chain.send(act, by);
  const first = tab({ chain: { ...chain, send: quiet } });
  await first.ready;
  expect(code(await first.get().press("lock", 1))).toBe("silent");
  expect(chain.held()).toBe(80n * XLM);

  // More than an hour later every time of the plan has passed.
  pass(4000);
  const late = tab();
  await late.ready;
  expect(late.get().next).toEqual({ press: "refund", position: 1, seat: 1 });
  // A lock pressed all the same sends nothing: the contract would only answer Terms.
  expect(code(await late.get().press("lock", 2))).toBe("failed");
  expect([late.get().done, count(chain, "open"), chain.held()]).toEqual([LATE_PLAN, 1, 80n * XLM]);
  expect(code(await late.get().press("refund", 1))).toBe("ok");
  expect(late.get().done).toBe("Done as Alder Vale Medical: 80 XLM went back to the shipper.");
  expect([chain.held(), late.get().next, line(late.get())]).toEqual([0n, null, ["155", "0", "0", "80"]]);
});

test("every expired trip can be returned from this screen", async () => {
  const { chain, tab, pass } = await browser();
  const play = tab();
  await play.ready;
  await play.get().press("lock", 1);
  pass(4000);
  await play.refresh();
  const returned: number[] = [];
  for (let n = 0; n < 3; n++) {
    const next = play.get().next;
    expect(next?.press).toBe("refund");
    returned.push(next?.position ?? 0);
    expect(code(await play.get().press("refund", next?.position ?? 0))).toBe("ok");
  }
  expect([returned, chain.held(), play.get().next]).toEqual([[1, 2, 3], 0n, null]);
  expect(line(play.get())).toEqual(["0", "0", "0", "235"]);
});

for (const [name, second, why] of [
  [
    "gets no answer",
    { kind: "silent", why: "down" },
    "Stellar did not answer. That is not a refusal. Trips 2 and 3 were not locked. Send it again.",
  ],
  [
    "finds too little in the account",
    { kind: "failed", why: "funds" },
    "This account does not hold enough XLM. Trips 2 and 3 were not locked.",
  ],
  [
    "meets a closed wallet",
    { kind: "failed", why: "wallet" },
    "The signing prompt was closed. Trips 2 and 3 were not locked.",
  ],
] as const)
  test(`a first lock that landed is on the slip when the second ${name}`, async () => {
    const { chain, tab } = await browser();
    let opens = 0;
    const send: Chain["send"] = async (act, by) =>
      act.kind === "open" && ++opens > 1 ? second : chain.send(act, by);
    const play = tab({ chain: { ...chain, send } });
    await play.ready;
    expect(code(await play.get().press("lock", 1))).toBe(second.kind);
    expect(chain.held()).toBe(80n * XLM);
    expect([play.get().done, play.get().wrong]).toEqual([`80 XLM is locked in 1 waybill. ${why}`, true]);
    // Nothing lands in the next press, and then its slip may say so.
    await play.get().press("lock", 2);
    expect([play.get().done, chain.held()]).toEqual([answerWords(second), 80n * XLM]);
  });

test("a lock that landed is named whole when the ledger is quiet right after it", async () => {
  const { chain, tab } = await browser();
  // Every read of the ledger's time after the third lock gets no answer.
  const time: Chain["time"] = async () =>
    count(chain, "open") === 3 ? { kind: "silent", why: "down" } : chain.time();
  const play = tab({ chain: { ...chain, time } });
  await play.ready;
  expect(code(await play.get().press("lock", 1))).toBe("ok");
  expect([play.get().quiet, play.get().done]).toEqual([
    true,
    "Done as Alder Vale Medical: 235 XLM locked in 3 waybills. The result could not be read again, so this page may still show the trips from before.",
  ]);
});

test("a late refund is paid for by a company of its waybill, and by no other company of this browser", async () => {
  // Trip 1 goes from the factory (5) to the hub (6) with the first carrier (2). Trip 2 has the second carrier (3).
  // later: a company that was made in this browser afterwards, first in its list and on another trip.
  for (const [held, pays, later] of [
    [[1, 6], 1],
    [[2, 6], 2],
    [[5, 6], 5],
    [[6], 6],
    [[6], 6, 3],
    [[5], 5, 4],
  ] as const) {
    const { world, chain, tab, pass } = await browser();
    const whole = tab();
    await whole.ready;
    expect(code(await whole.get().press("lock", 1))).toBe("ok");
    pass(600);
    const payers: string[] = [];
    const send: Chain["send"] = (act, by) => {
      payers.push(by.payer.address);
      return chain.send(act, by);
    };
    const seats = world.seats.filter((seat) => (held as readonly number[]).includes(seat.n));
    const play = tab({ seats, chain: { ...chain, send } });
    await play.ready;
    if (later) seats.unshift({ ...(world.seats[later - 1] as Seat), n: later });
    await play.refresh();
    expect(play.get().next).toEqual({ press: "refund", position: 1, seat: pays });
    expect(code(await play.get().press("refund", 1))).toBe("ok");
    expect(payers).toEqual([world.seats[pays - 1]?.signer.address as string]);
    expect(play.get().done).toBe(
      `Done as ${world.seats[pays - 1]?.name}: 80 XLM went back to the shipper.`,
    );
  }
});

test("a company that is not on a trip is never asked to send its money back, not even with the shipper's seat number", async () => {
  const { world, chain, tab, pass } = await browser();
  const whole = tab();
  await whole.ready;
  await whole.get().press("lock", 1);
  pass(600);
  const [stranger, second] = [world.seats[8], world.seats[2]] as [Seat, Seat];
  const seats: Seat[] = [{ ...stranger, n: 1 }, second];
  const before = chain.sent.length;
  const play = tab({ seats });
  await play.ready;
  // The second carrier sees its own trip only. Trip 1 is not its business.
  expect(play.get().shipment.trips.map((t) => t.position)).toEqual([2]);
  expect(code(await play.get().press("refund", 1))).toBe("failed");
  expect(chain.sent).toHaveLength(before);
  pass(4000);
  await play.refresh();
  expect(play.get().next).toEqual({ press: "refund", position: 2, seat: 3 });
  expect(code(await play.get().press("refund", 2))).toBe("ok");
});

test("a refund that somebody else sent is not this press's, and names no amount", async () => {
  const { chain, tab, pass } = await browser();
  const [here, there] = [tab(), tab()];
  await Promise.all([here.ready, there.ready]);
  expect(code(await here.get().press("lock", 1))).toBe("ok");
  pass(3600);
  await Promise.all([here.refresh(), there.refresh()]);
  expect([here.get().next, there.get().next]).toMatchObject([
    { press: "refund", position: 1 },
    { press: "refund", position: 1 },
  ]);
  expect(code(await here.get().press("refund", 1))).toBe("ok");
  expect(here.get().done).toBe("Done as Alder Vale Medical: 80 XLM went back to the shipper.");
  expect(chain.held()).toBe(155n * XLM);
  // The other tab has not read since. Its slip still offers the same refund.
  expect(code(await there.get().press("refund", 1))).toBe("ok");
  expect([there.get().done, there.get().wrong]).toEqual(["Somebody already returned it.", false]);
  expect([count(chain, "refund"), chain.held()]).toEqual([1, 155n * XLM]);

  // Somebody else's refund lands between this press's read and its own call. The contract answers State.
  const race: Chain["send"] = async (act, by) => {
    if (act.kind === "refund") await chain.send(act, by);
    return chain.send(act, by);
  };
  const third = tab({ chain: { ...chain, send: race } });
  await third.ready;
  expect(third.get().next).toMatchObject({ press: "refund", position: 2 });
  expect(code(await third.get().press("refund", 2))).toBe("ok");
  expect(third.get().done).toBe("Somebody already returned it.");
  expect(chain.held()).toBe(40n * XLM);
});

test("a refund whose answer was lost and that landed later is already back at the next press", async () => {
  const { chain, tab, pass } = await browser();
  // The network takes the refund and says nothing. The ledger shows it only a little later.
  let late: (() => Promise<unknown>) | null = null;
  const send: Chain["send"] = async (act, by) => {
    if (act.kind !== "refund" || late) return chain.send(act, by);
    late = () => chain.send(act, by);
    return { kind: "silent", why: "timeout", hash: "ab".repeat(32) };
  };
  const play = tab({ chain: { ...chain, send } });
  await play.ready;
  expect(code(await play.get().press("lock", 1))).toBe("ok");
  pass(3600);
  await play.refresh();
  expect(code(await play.get().press("refund", 1))).toBe("silent");
  expect(play.get().done).toContain("It was sent and may have landed.");
  await late!();
  expect(chain.held()).toBe(155n * XLM);
  expect(code(await play.get().press("refund", 1))).toBe("ok");
  expect(play.get().done).toBe("Somebody already returned it.");
  expect([count(chain, "refund"), chain.held()]).toEqual([1, 155n * XLM]);
});

for (const [why, words] of [
  ["wallet", "The signing prompt was closed. Nothing was signed."],
  ["funds", "This account does not hold enough XLM. Nothing moved."],
] as const)
  for (const kind of ["pickup", "deliver", "prove", "refund"] as const)
    test(`a ${kind} that failed for ${why} is never called done`, async () => {
      const { chain, tab, pass } = await browser();
      const send: Chain["send"] = async (act, by) =>
        act.kind === kind ? { kind: "failed", why } : chain.send(act, by);
      const play = tab({ chain: { ...chain, send } });
      await play.ready;
      await play.get().press("lock", 1);
      if (kind === "refund") pass(3600);
      else
        for (const step of ["pickup", "deliver"] as const) {
          if (step === kind) break;
          expect(code(await play.get().press(step, 1))).toBe("ok");
          pass(20);
        }
      await play.refresh();
      const held = chain.held();
      expect(code(await play.get().press(kind, 1))).toBe("failed");
      expect([play.get().done, play.get().wrong, chain.held()]).toEqual([words, true, held]);
    });

test("a refund found on the ledger after a lost answer is this press's only if this press sent one", async () => {
  for (const [lost, words] of [
    [
      { kind: "silent", why: "timeout", hash: "ab".repeat(32) },
      "Done as Alder Vale Medical: 80 XLM went back to the shipper.",
    ],
    [{ kind: "silent", why: "down" }, "Somebody already returned it."],
  ] as const) {
    const { chain, tab, pass } = await browser();
    // A refund lands, and this press hears only what the network says about its own.
    const send: Chain["send"] = async (act, by) => {
      if (act.kind !== "refund") return chain.send(act, by);
      await chain.send(act, by);
      return lost;
    };
    const play = tab({ chain: { ...chain, send } });
    await play.ready;
    expect(code(await play.get().press("lock", 1))).toBe("ok");
    pass(3600);
    await play.refresh();
    expect(code(await play.get().press("refund", 1))).toBe("ok");
    expect([play.get().done, chain.held()]).toEqual([words, 155n * XLM]);
  }
});

test("a trip that somebody else locked first is named before the lock that got no answer", async () => {
  const { chain, tab } = await browser();
  // Trip 1 is on the ledger when this press's own lock arrives, and nothing answers after that.
  let opens = 0;
  const send: Chain["send"] = async (act, by) => {
    if (act.kind !== "open") return chain.send(act, by);
    if (++opens > 1) return { kind: "silent", why: "down" };
    await chain.send(act, by);
    return chain.send(act, by);
  };
  const play = tab({ chain: { ...chain, send } });
  await play.ready;
  expect(code(await play.get().press("lock", 1))).toBe("silent");
  expect([play.get().done, chain.held()]).toEqual([
    "Trip 1 was already locked. Stellar did not answer. That is not a refusal. Trips 2 and 3 were not locked. Send it again.",
    80n * XLM,
  ]);
});

test("a lock stops at an answer that this page cannot read, wherever the bad amount sits", async () => {
  const { world, chain, tab } = await browser();
  // After the press's own read, every answer carries a dead row with an amount that is no whole number.
  let on = false;
  let gets = 0;
  const api: PlayWorld["api"] = (seat) => {
    const real = world.api.as(seat.signer.address);
    return new Proxy(real, {
      get: (from, name) => {
        const ask = Reflect.get(from, name);
        if (!["get", "seal", "link", "saveTrip"].includes(String(name))) return ask;
        return async (...given: unknown[]) => {
          const answer = await (ask as (...all: unknown[]) => Promise<Shipment>).apply(from, given);
          const [one] = answer.trips;
          if (!on || !one || (name === "get" && gets++ === 0)) return answer;
          const dead = { ...one, live: false, terms: { ...one.terms, bonus: "30.5" } };
          return { ...answer, trips: [...answer.trips, dead] };
        };
      },
    });
  };
  const play = tab({ api });
  await play.ready;
  on = true;
  expect(code(await play.get().press("lock", 1))).toBe("failed");
  expect([play.get().done, chain.sent, chain.held()]).toEqual([NOT_THE_PLAN, [], 0n]);
});

test("a server that calls every trip open does not make the slip say that they were locked", async () => {
  const { world, chain, tab } = await browser();
  let lie = false;
  const api: PlayWorld["api"] = (seat) => {
    const real = world.api.as(seat.signer.address);
    return new Proxy(real, {
      get: (from, name) =>
        name !== "get"
          ? Reflect.get(from, name)
          : async (id: string) => {
              const answer = await from.get(id);
              const open = (t: Trip): Trip => ({
                ...t,
                status: "open",
                waybillId: String(t.position).repeat(64),
              });
              return lie ? { ...answer, trips: answer.trips.map(open) } : answer;
            },
    });
  };
  const play = tab({ api });
  await play.ready;
  lie = true;
  expect(code(await play.get().press("lock", 1))).toBe("ok");
  expect([play.get().done, chain.sent, chain.held()]).toEqual([null, [], 0n]);
});

for (const [what, held, setUp] of [
  ["waybills of another shipment", 9n, "others"],
  ["one waybill of another shipment for all three", 3n, "other"],
  ["waybills with each trip's companies and money under another nonce", 235n, "twins"],
  ["trip 1's own waybill for trips 2 and 3", 80n, "first"],
  ["waybills that the ledger does not hold for trips 2 and 3", 80n, "none"],
] as const)
  test(`a server that names ${what} does not make the slip say that the trips were locked`, async () => {
    const { world, chain, tab } = await browser();
    const [shipper, second, , , carrier, , stop] = world.seats;
    if (!shipper) throw Error("no shipper");
    const plan = (await world.api.as(shipper.signer.address).get(world.id)).trips;
    // A real waybill of the same shipper that is no trip of this shipment. twin: with that trip's companies and money.
    const other = async (n: number, twin?: Trip) => {
      const terms = {
        nonce: String(n).repeat(64),
        sponsor: shipper.signer.address,
        carrier: twin?.carrier?.address ?? carrier?.signer.address ?? "",
        giver: twin?.giver?.address ?? stop?.signer.address ?? "",
        receiver: twin?.receiver?.address ?? second?.signer.address ?? "",
        logger: "ab".repeat(32),
        pickup_fee: twin ? BigInt(twin.terms.pickupFee) : XLM,
        delivery_fee: twin ? BigInt(twin.terms.deliveryFee) : XLM,
        bonus: twin ? BigInt(twin.terms.bonus) : XLM,
        pickup_by: BigInt(START + 5000),
        deliver_by: BigInt(START + 9000),
        prove_secs: 300,
      };
      expect(
        code(await chain.send({ kind: "open", terms }, { payer: shipper.signer, signers: [] })),
      ).toBe("ok");
      return chain.waybillId(terms);
    };
    const ids =
      setUp === "others"
        ? [await other(1), await other(2), await other(3)]
        : setUp === "other"
          ? [await other(4)]
          : setUp === "twins"
            ? [await other(5, plan[0]), await other(6, plan[1]), await other(7, plan[2])]
            : [];
    let opens = 0;
    const send: Chain["send"] = async (act, by) =>
      ids.length === 0 && act.kind === "open" && ++opens > 1
        ? { kind: "silent", why: "down" }
        : chain.send(act, by);
    let lie = false;
    const api: PlayWorld["api"] = (seat) => {
      const real = world.api.as(seat.signer.address);
      return new Proxy(real, {
        get: (from, name) =>
          name !== "get"
            ? Reflect.get(from, name)
            : async (id: string) => {
                const answer = await from.get(id);
                const first = answer.trips.find((t) => t.live && t.position === 1)?.waybillId ?? null;
                const named = (t: Trip): Trip =>
                  ids.length
                    ? { ...t, status: "open", waybillId: ids[t.position - 1] ?? ids[0] ?? null }
                    : t.position === 1
                      ? t
                      : {
                          ...t,
                          status: "open",
                          waybillId: setUp === "first" ? first : String(t.position).repeat(64),
                        };
                return lie ? { ...answer, trips: answer.trips.map(named) } : answer;
              },
      });
    };
    const play = tab({ api, chain: { ...chain, send } });
    await play.ready;
    // Without foreign waybills, trip 1 is locked for real first and the two others get no answer.
    if (!ids.length) expect(code(await play.get().press("lock", 1))).toBe("silent");
    const [before, sent] = [play.get().done, chain.sent.length];
    lie = true;
    expect(code(await play.get().press("lock", 1))).toBe("ok");
    expect([play.get().done, chain.sent.length - sent, chain.held()]).toEqual([before, 0, held * XLM]);
  });

test("a single trip that the contract holds by the time of the send is told as already locked", async () => {
  const { chain, tab } = await browser();
  // The same lock lands from elsewhere between this press's read of the ledger and its own send.
  const send: Chain["send"] = async (act, by) => {
    if (act.kind === "open") await chain.send(act, by);
    return chain.send(act, by);
  };
  const play = tab({ chain: { ...chain, send } }, true);
  await play.ready;
  expect(code(await play.get().press("lock", 1))).toBe("ok");
  expect([play.get().done, chain.held()]).toEqual(["Trip 1 was already locked.", 80n * XLM]);
});

/**
 * A shipment with its first locks on the ledger, and a server that then calls every trip open and names the waybills it
 * likes. press: a page that was read while the server was honest presses Lock.
 */
async function misnamed(locks: number) {
  const { world, chain, tab } = await browser();
  let opens = 0;
  const send: Chain["send"] = async (act, by) =>
    act.kind === "open" && ++opens > locks ? { kind: "silent", why: "down" } : chain.send(act, by);
  const first = tab({ chain: { ...chain, send } });
  await first.ready;
  await first.get().press("lock", 1);
  expect(count(chain, "open")).toBe(locks);
  let named: string[] | null = null;
  const api: PlayWorld["api"] = (seat) => {
    const real = world.api.as(seat.signer.address);
    return new Proxy(real, {
      get: (from, name) =>
        name !== "get"
          ? Reflect.get(from, name)
          : async (id: string) => {
              const answer = await from.get(id);
              const open = (t: Trip, n: number): Trip => ({
                ...t,
                status: "open",
                waybillId: named?.[n] ?? t.waybillId,
              });
              return named ? { ...answer, trips: answer.trips.map(open) } : answer;
            },
    });
  };
  const play = tab({ api });
  await play.ready;
  return {
    world,
    chain,
    trips: play.get().shipment.trips,
    async press(ids: string[]) {
      named = ids;
      const sent = chain.sent.length;
      const answer = await play.get().press("lock", 1);
      expect(chain.sent.length).toBe(sent);
      return [code(answer), play.get().done];
    },
  };
}
const ids = (trips: Trip[]) => trips.map((t) => t.waybillId as string);

test("a real waybill of another shipment does not make a trip already locked", async () => {
  const { world, chain, trips, press } = await misnamed(1);
  // The same companies, money and times, under another shipment's nonces.
  const strays: string[] = [];
  for (const [n, t] of trips.slice(1).entries()) {
    const terms: WaybillTerms = {
      nonce: `${n + 1}`.repeat(64),
      sponsor: world.seats[0]!.signer.address,
      carrier: t.carrier!.address,
      giver: t.giver!.address,
      receiver: t.receiver!.address,
      logger: t.logger ?? "ab".repeat(32),
      pickup_fee: BigInt(t.terms.pickupFee),
      delivery_fee: BigInt(t.terms.deliveryFee),
      bonus: BigInt(t.terms.bonus),
      pickup_by: BigInt(t.terms.pickupBy),
      deliver_by: BigInt(t.terms.deliverBy),
      prove_secs: t.terms.proveSecs,
    };
    const by = { payer: world.seats[0]!.signer, signers: [] };
    expect(code(await chain.send({ kind: "open", terms }, by))).toBe("ok");
    strays.push(chain.waybillId(terms));
  }
  expect((await press([ids(trips)[0]!, ...strays]))[1] ?? "").not.toMatch(/locked/);
});

test("a waybill of another trip of this shipment does not make a trip already locked", async () => {
  const { trips, press } = await misnamed(3);
  const [one, two, three] = ids(trips) as [string, string, string];
  expect((await press([one, three, two]))[1] ?? "").not.toMatch(/locked/);
});

test("one waybill named for every trip does not make them already locked", async () => {
  const { trips, press } = await misnamed(1);
  const [one] = ids(trips) as [string];
  expect((await press([one, one, one]))[1] ?? "").not.toMatch(/locked/);
});

test("trips whose own waybills are on the ledger are still already locked", async () => {
  const { trips, press } = await misnamed(3);
  expect(await press(ids(trips))).toEqual(["ok", "Trips 1, 2 and 3 were already locked."]);
});

test("two_single_trips_opened_before_the_lock_lock_once", async () => {
  const { world, chain, tab, pass } = await browser();
  const hidden = { kept: { ...world.kept, runs: () => ({}) } };
  // Set-up made the single trip's key and logger before any tab opened.
  world.kept.saveShipment(SOLO, { key: "5a".repeat(32), box: "5b".repeat(32), order: "" });
  // Three tabs of the single trip, all open before anything is locked. The third kept no note of any lock.
  const [one, two, three] = [tab({}, true), tab({}, true), tab(hidden, true)];
  await Promise.all([one.ready, two.ready, three.ready]);
  expect(two.get().next).toEqual({ press: "lock", position: 1, seat: 1 });
  expect(code(await one.get().press("lock", 1))).toBe("ok");
  pass(7);
  // The second tab reads this browser's note and the ledger before it signs, and finds the trip locked.
  expect(code(await two.get().press("lock", 1))).toBe("ok");
  expect([count(chain, "open"), chain.held(), states(two.get())]).toEqual([1, 80n * XLM, ["open"]]);
  expect(two.get().done).toBe("Trip 1 was already locked.");
  pass(7);
  expect(code(await three.get().press("lock", 1))).toBe("ok");
  expect([count(chain, "open"), chain.held(), states(three.get())]).toEqual([1, 80n * XLM, ["open"]]);
  expect(three.get().done).toBe("Trip 1 was already locked.");
  // A tab that has read the lock says the same, and names no money as locked by this press.
  expect(code(await one.get().press("lock", 1))).toBe("ok");
  expect(one.get().done).toBe("Trip 1 was already locked.");
  // With no press at all, the next read shows it.
  const four = tab({}, true);
  await four.ready;
  expect(four.get().next).toEqual({ press: "pickup", position: 1, seat: 5 });
});

test("a_single_trip_is_not_locked_again_on_a_half_read_ledger", async () => {
  const { world, chain, tab, pass } = await browser();
  const hidden = { kept: { ...world.kept, runs: () => ({}) } };
  const half: Chain["opened"] = async () => ({ kind: "ok", value: { ids: [], complete: false } });
  world.kept.saveShipment(SOLO, { key: "5a".repeat(32), box: "5b".repeat(32), order: "" });
  // A tab that read the whole ledger before the lock, and kept no note of any lock.
  let halves = false;
  const opened: Chain["opened"] = (sponsor) => (halves ? half(sponsor) : chain.opened(sponsor));
  const early = tab({ ...hidden, chain: { ...chain, opened } }, true);
  await early.ready;
  const play = tab({}, true);
  await play.ready;
  expect(code(await play.get().press("lock", 1))).toBe("ok");
  pass(30);

  // A reload into a ledger that lists only a part of the shipper's waybills. Nothing says the trip is not locked.
  const again = tab({ ...hidden, chain: { ...chain, opened: half } }, true);
  await again.ready;
  expect([again.get().ready, again.get().quiet, again.get().next]).toEqual([false, true, null]);
  expect(code(await again.get().press("lock", 1))).toBe("failed");
  expect([again.get().done, count(chain, "open"), chain.held()]).toEqual([NOT_ALL_READ, 1, 80n * XLM]);
  expect(again.get().done).not.toMatch(/refused/i);
  // The early tab still offers the lock. Its press searches again first, and half an answer signs nothing.
  halves = true;
  expect(early.get().next).toEqual({ press: "lock", position: 1, seat: 1 });
  expect(code(await early.get().press("lock", 1))).toBe("failed");
  expect([early.get().done, count(chain, "open"), chain.held()]).toEqual([NOT_ALL_READ, 1, 80n * XLM]);
  // A whole answer shows the lock, and nothing is sent.
  halves = false;
  expect(code(await early.get().press("lock", 1))).toBe("ok");
  expect([count(chain, "open"), chain.held(), states(early.get())]).toEqual([1, 80n * XLM, ["open"]]);
  // With this browser's own note the trip is on screen as locked, whatever the search says.
  const noted = tab({ chain: { ...chain, opened: half } }, true);
  await noted.ready;
  expect([states(noted.get()), noted.get().next]).toEqual([
    ["open"],
    { press: "pickup", position: 1, seat: 5 },
  ]);
});

test("a_silent_single_lock_is_sent_again_with_the_same_terms", async () => {
  const landed = await browser();
  // The lock lands, and neither its answer nor the look-up after it comes back.
  let blind = false;
  const lost: Chain["send"] = async (act, by) => {
    const sent = await landed.chain.send(act, by);
    blind = true;
    return sent.kind === "ok" ? { kind: "silent", why: "timeout", hash: sent.value.hash } : sent;
  };
  const read: Chain["read"] = async (ids) =>
    blind ? { kind: "silent", why: "down" } : landed.chain.read(ids);
  const first = landed.tab({ chain: { ...landed.chain, send: lost, read } }, true);
  await first.ready;
  expect(code(await first.get().press("lock", 1))).toBe("silent");
  landed.pass(30);
  const again = landed.tab({}, true);
  await again.ready;
  expect(states(again.get())).toEqual(["open"]);
  expect(code(await again.get().press("lock", 1))).toBe("ok");
  expect([count(landed.chain, "open"), landed.chain.held()]).toEqual([1, 80n * XLM]);

  // This one did not land. After the reload the very same terms go out, so the two can never both lock.
  const { chain, tab, pass } = await browser();
  const tried: Act[] = [];
  const quiet: Chain["send"] = async (act) => {
    tried.push(act);
    return { kind: "silent", why: "down" };
  };
  const one = tab({ chain: { ...chain, send: quiet } }, true);
  await one.ready;
  expect(code(await one.get().press("lock", 1))).toBe("silent");
  pass(30);
  const two = tab({}, true);
  await two.ready;
  expect(two.get().next).toEqual({ press: "lock", position: 1, seat: 1 });
  expect(code(await two.get().press("lock", 1))).toBe("ok");
  expect(chain.sent).toEqual(tried);
  expect(chain.held()).toBe(80n * XLM);
  // Once its pickup time has passed, a lock that never landed never can. Only then are new terms signed.
  const other = await browser();
  const three = other.tab({ chain: { ...other.chain, send: quiet } }, true);
  await three.ready;
  expect(code(await three.get().press("lock", 1))).toBe("silent");
  other.pass(700);
  const four = other.tab({}, true);
  await four.ready;
  expect(code(await four.get().press("lock", 1))).toBe("ok");
  expect([count(other.chain, "open"), other.chain.held()]).toEqual([1, 80n * XLM]);
});

test("a_yes_to_a_lie_stops_the_play_and_sends_nothing", async () => {
  const { chain, tab, pass } = await browser();
  // The first question is the honest one, for its limits. The second is the lie, and this contract says yes.
  let asks = 0;
  const ask: Chain["ask"] = async (act) =>
    ++asks === 2 ? { kind: "ok", value: { limits: "any" } } : chain.ask(act);
  const play = tab({ chain: { ...chain, ask } });
  await play.ready;
  await play.get().press("lock", 1);
  pass(5);
  await play.get().press("pickup", 1);
  pass(20);
  await play.get().press("deliver", 1);
  const sent = chain.sent.length;
  expect(code(await play.get().press("changeAnswer", 1))).toBe("failed");
  expect([play.get().stopped, play.get().next, play.get().lies[1]]).toEqual([true, null, undefined]);
  expect(play.get().done).toStartWith("The contract said yes to a lie. We only asked. Nothing was sent");
  // Nor is a choice taken on a contract that is not to be trusted.
  play.get().sayNothing(1);
  expect(play.get().unsaid).toEqual([]);
  // Nothing more goes out, not the lie and not the true proof.
  expect(code(await play.get().press("swapReadings", 1))).toBe("failed");
  expect(code(await play.get().press("prove", 1))).toBe("failed");
  expect([chain.sent.length, chain.held()]).toEqual([sent, 175n * XLM]);
});

test("a_company_of_ours_that_is_not_the_waybills_signs_nothing", async () => {
  const { world, chain, tab, pass } = await browser();
  const signed: string[] = [];
  const seats = world.seats.map((seat) => ({
    ...seat,
    signer: {
      ...seat.signer,
      authorize(given: string) {
        signed.push(seat.name);
        return seat.signer.authorize(given);
      },
      transaction(given: string) {
        signed.push(seat.name);
        return seat.signer.transaction(given);
      },
    },
  }));
  // The server names this browser's own hub as the giver of trip 1. The waybill on the ledger names the factory.
  const hub = { address: world.seats[5]!.signer.address, name: world.seats[5]!.name };
  const api: PlayWorld["api"] = (seat) =>
    new Proxy(world.api.as(seat.signer.address), {
      get: (real, name) =>
        name === "get"
          ? async (id: string) => {
              const answer = await real.get(id);
              return answer.trips[0]?.status === "open"
                ? {
                    ...answer,
                    trips: answer.trips.map((t) => (t.position === 1 ? { ...t, giver: hub } : t)),
                  }
                : answer;
            }
          : (real as unknown as Record<PropertyKey, unknown>)[name],
    });
  const play = tab({ seats, api });
  await play.ready;
  expect(code(await play.get().press("lock", 1))).toBe("ok");
  pass(5);
  await play.refresh();
  expect(play.get().next).toEqual({ press: "pickup", position: 1, seat: 6 });
  const before = [signed.length, chain.sent.length];
  expect(code(await play.get().press("pickup", 1))).toBe("failed");
  expect([[signed.length, chain.sent.length], play.get().done]).toEqual([
    before,
    "Steed's answer does not match the ledger. Nothing was signed and nothing was sent.",
  ]);
});

test("two_presses_send_once_in_a_browser_without_locks", async () => {
  const { chain, world, tab, pass } = await browser();
  const play = tab({ alone: (_, work) => work() });
  await play.ready;
  const locks = await Promise.all([play.get().press("lock", 1), play.get().press("lock", 1)]);
  expect(locks.map(code)).toEqual(["ok", "failed"]);
  expect([count(chain, "open"), chain.held()]).toEqual([3, 235n * XLM]);
  pass(5);
  const pickups = await Promise.all([play.get().press("pickup", 1), play.get().press("pickup", 1)]);
  expect(pickups.map(code)).toEqual(["ok", "failed"]);
  expect([count(chain, "pickup"), chain.balance(world.seats[1]!.signer.address)]).toEqual([
    1,
    10n * XLM,
  ]);
});

test("a_lie_whose_recording_gets_no_answer_does_not_stay_sending", async () => {
  const { chain, tab, pass } = await browser();
  let land = () => {};
  const held = new Promise<void>((done) => {
    land = done;
  });
  const hash = "ab".repeat(32);
  let found = false;
  let records = 0;
  const play = tab({
    chain: {
      ...chain,
      // The first recording gets no answer at all. The second was sent, and its answer is lost.
      recordRefusal: async () => {
        await held;
        return ++records === 1
          ? { kind: "silent", why: "down" }
          : { kind: "silent", why: "timeout", hash };
      },
    },
    failedThere: async (_id, sent) => (found && sent === hash ? true : null),
  });
  await play.ready;
  await play.get().press("lock", 1);
  pass(5);
  await play.get().press("pickup", 1);
  pass(20);
  await play.get().press("deliver", 1);
  const lie = play.get().press("changeAnswer", 1);
  for (let n = 0; n < 50 && !play.get().lies[1]; n++) await tick();
  // While this page is sending, it says so, and only then.
  expect([play.get().lies[1], play.get().recording[1]]).toEqual([
    [{ press: "changeAnswer", hash: "" }],
    ["changeAnswer"],
  ]);
  // A reload in the middle is another page. It is not sending anything.
  const again = tab();
  await again.ready;
  expect([again.get().lies[1], again.get().recording[1]]).toEqual([
    [{ press: "changeAnswer", hash: "" }],
    undefined,
  ]);
  land();
  expect(code(await lie)).toBe(307);
  // The recording ended without an answer, and the note says so. The page that was reloaded reads the same note.
  expect([play.get().lies[1], play.get().recording[1]]).toEqual([
    [{ press: "changeAnswer", hash: "", ended: "silent" }],
    undefined,
  ]);
  await again.refresh();
  expect(again.get().lies[1]).toEqual([{ press: "changeAnswer", hash: "", ended: "silent" }]);
  // The second lie's recording was sent, and its answer was lost. Its transaction is looked up until it is found.
  expect(code(await play.get().press("swapReadings", 1))).toBe(307);
  expect(play.get().lies[1]?.[1]).toEqual({ press: "swapReadings", hash: "", ended: "silent" });
  found = true;
  await play.refresh();
  expect(play.get().lies[1]?.[1]).toEqual({ press: "swapReadings", hash });
  expect(chain.held()).toBe(175n * XLM);
});

test("a_lie_whose_recording_failed_for_sure_is_not_called_unanswered", async () => {
  // Three ways a recording ends with an answer and without the lie on the ledger as a refused proof.
  const ends: Answer<never>[] = [
    { kind: "failed", why: "funds" },
    { kind: "failed", why: "other" },
    { kind: "refused", code: 305 },
  ];
  for (const end of ends) {
    const { chain, tab, pass } = await browser();
    const play = tab({ chain: { ...chain, recordRefusal: async () => end } });
    await play.ready;
    await play.get().press("lock", 1);
    pass(5);
    await play.get().press("pickup", 1);
    pass(20);
    await play.get().press("deliver", 1);
    expect(code(await play.get().press("changeAnswer", 1))).toBe(307);
    expect([play.get().lies[1], play.get().recording[1]]).toEqual([
      [{ press: "changeAnswer", hash: "", ended: "no" }],
      undefined,
    ]);
    // After a reload the page still knows how it ended.
    const again = tab();
    await again.ready;
    expect(again.get().lies[1]).toEqual([{ press: "changeAnswer", hash: "", ended: "no" }]);
    expect(chain.held()).toBe(175n * XLM);
  }
});

test("the_press_after_a_refused_lie_does_not_wait_for_the_ledger", async () => {
  const { world, chain, tab, pass } = await browser();
  const slow: (() => void)[] = [];
  const order: string[] = [];
  const play = tab({
    chain: {
      ...chain,
      async recordRefusal(act, by) {
        await new Promise<void>((done) => slow.push(done));
        order.push("lie");
        return chain.recordRefusal(act, by);
      },
      async send(act, by) {
        if (act.kind === "prove") order.push("proof");
        return chain.send(act, by);
      },
    },
  });
  await play.ready;
  await play.get().press("lock", 1);
  await play.get().press("pickup", 1);
  pass(20);
  await play.refresh();
  await play.get().press("deliver", 1);

  const first = play.get().press("changeAnswer", 1);
  for (let n = 0; n < 200 && !play.get().lies[1]; n++) await tick();
  expect(play.get().busy).toBeNull();
  const second = play.get().press("swapReadings", 1);
  for (let n = 0; n < 200 && play.get().lies[1]?.length !== 2; n++) await tick();
  // The second lie is asked and stamped although the first is still on its way to the ledger.
  expect(play.get().lies[1]?.map((lie) => lie.press)).toEqual(["changeAnswer", "swapReadings"]);
  expect(play.get().recording[1]).toEqual(["changeAnswer", "swapReadings"]);
  const proof = play.get().press("prove", 1);
  for (let n = 0; n < 50; n++) await tick();
  // The proof waits in its place, behind both lies, so neither lands on a closed trip.
  expect([order, world.chain.held()]).toEqual([[], 175n * XLM]);
  for (let n = 0; n < 200 && order.length < 3; n++) {
    slow.shift()?.();
    await tick();
  }
  expect([await first, await second, await proof].map(code)).toEqual([307, 307, "ok"]);
  expect(order).toEqual(["lie", "lie", "proof"]);
  expect(play.get().lies[1]?.every((lie) => lie.hash)).toBe(true);
  expect(states(play.get())[0]).toBe("cold");
});

test("a_reload_while_the_page_plays_a_trip_goes_on_playing_it", async () => {
  const { tab } = await browser();
  // The first tab goes away while the box is on its way: it never comes back from its wait.
  const gone = tab({ wait: () => new Promise(() => {}) });
  await gone.ready;
  await gone.get().press("lock", 1);
  void gone.get().playItself(1);
  for (let n = 0; n < 200 && states(gone.get())[0] !== "moving"; n++) await tick();
  expect(states(gone.get())[0]).toBe("moving");

  const again = tab();
  await again.ready;
  expect(again.get().pagePlays).toBe(1);
  for (let n = 0; n < 2000 && again.get().pagePlays; n++) await tick();
  expect(states(again.get())).toEqual(["cold", "open", "open"]);
  expect([again.get().pagePlayed, again.get().cheat]).toEqual([[1], 2]);
  // A trip that has ended is not played again.
  const later = tab();
  await later.ready;
  expect(later.get().pagePlays).toBeNull();
});

test("a_reload_goes_on_playing_the_trip_when_steed_misses_the_first_read", async () => {
  const { world, tab } = await browser();
  const gone = tab({ wait: () => new Promise(() => {}) });
  await gone.ready;
  await gone.get().press("lock", 1);
  void gone.get().playItself(1);
  for (let n = 0; n < 200 && states(gone.get())[0] !== "moving"; n++) await tick();
  expect(states(gone.get())[0]).toBe("moving");

  let gets = 0;
  const base = playWorld(world);
  const again = tab({
    api: (seat) => {
      const real = base.api(seat);
      return {
        ...real,
        async get(id) {
          if (++gets === 1) throw new ShipFault(503, "UNAVAILABLE", "down", true);
          return real.get(id);
        },
      };
    },
  });
  await again.ready;
  expect(again.get().pagePlays).toBeNull();
  await again.get().refresh();
  expect(again.get().pagePlays).toBe(1);
  for (let n = 0; n < 2000 && again.get().pagePlays; n++) await tick();
  expect([states(again.get())[0], again.get().pagePlayed]).toEqual(["cold", [1]]);
});

test("what_another_screen_did_is_on_the_slip_with_its_check_mark", async () => {
  const { chain, tab } = await browser();
  const silent: Chain["send"] = async () => ({ kind: "silent", why: "down" });
  const play = tab({ chain: { ...chain, send: silent } });
  await play.ready;
  await play.get().press("lock", 1);
  expect(play.get().wrong).toBe(true);
  const words = "Done as Pier 9 Cold Store: box signed for. Brine Line has 60.";
  play.get().told(words);
  expect([play.get().done, play.get().wrong]).toEqual([words, false]);
});

test("a_second_tab_that_steps_aside_leaves_the_trip_the_pages", async () => {
  const { chain, tab, pass } = await browser();
  const wait = async (ms: number) => {
    for (let n = 0; n < 3; n++) await tick();
    pass(Math.ceil(ms / 1000));
  };
  // Every send takes a while, so the second tab finds the first one at the same step.
  const send: Chain["send"] = async (act, by) => {
    for (let n = 0; n < 20; n++) await tick();
    return chain.send(act, by);
  };
  const slow = { wait, chain: { ...chain, send } };
  const one = tab(slow);
  await one.ready;
  await one.get().press("lock", 1);
  const playing = one.get().playItself(1);
  for (let n = 0; n < 5; n++) await tick();
  const two = tab(slow);
  await two.ready;
  await playing;
  for (let n = 0; n < 4000 && (one.get().pagePlays || two.get().pagePlays); n++) await tick();
  const later = tab();
  await later.ready;
  expect([states(later.get())[0], later.get().pagePlayed]).toEqual(["cold", [1]]);
  for (const kind of ["pickup", "deliver", "prove"] as const) expect(count(chain, kind)).toBe(1);
});

test("a_trip_the_page_gave_up_is_the_visitors_also_after_a_reload", async () => {
  const { chain, tab } = await browser();
  const play = tab({
    chain: {
      ...chain,
      send: async (act, by) =>
        act.kind === "deliver" ? { kind: "silent", why: "down" } : chain.send(act, by),
    },
  });
  await play.ready;
  await play.get().press("lock", 1);
  await play.get().playItself(1);
  expect(states(play.get())[0]).toBe("moving");
  expect([play.get().pagePlays, play.get().pagePlayed]).toEqual([null, []]);

  // The page signs nothing more by itself, and never says that it played the trip.
  const again = tab();
  await again.ready;
  expect([again.get().pagePlays, again.get().pagePlayed]).toEqual([null, []]);
});

test("a_reload_keeps_the_cheat_open_on_the_trip_that_was_chosen", async () => {
  const { tab, pass } = await browser();
  const play = tab();
  await play.ready;
  await play.get().press("lock", 1);
  await play.get().playItself(1);
  await play.get().press("pickup", 2);
  pass(20);
  await play.refresh();
  await play.get().press("deliver", 2);
  await play.get().press("prove", 2);
  await play.get().press("pickup", 3);
  pass(20);
  await play.refresh();
  await play.get().press("deliver", 3);
  // Only the visitor puts trip 3's cheat on the slip.
  expect([play.get().cheat, play.get().next?.press]).toEqual([2, "prove"]);
  play.get().cheatOn(3);
  expect(play.get().next?.press).toBe("changeAnswer");
  const again = tab();
  await again.ready;
  expect([again.get().cheat, again.get().next?.press]).toEqual([3, "changeAnswer"]);
  expect(again.get().pagePlayed).toEqual([1]);
});

/** Two browsers on one ledger, each with its own store: the shipper, who signs for the box too, and trip 1's carrier. */
async function apart() {
  const { world, chain, tab, pass } = await browser();
  // Only the shipper's store has the shipment's keys. The carrier's has the logger's seed from its logger link.
  const store = (shipment: Kept["shipment"]): Kept => {
    const [runs, box] = [{} as Record<string, Run>, world.kept.shipment(world.id)?.box as string];
    return {
      ...world.kept,
      shipment,
      run: (id) => runs[id],
      runs: () => runs,
      saveRun(id, run) {
        runs[id] = run;
      },
      seed: (_, { position, attempt, carrier }) => carrierSeed(box, position, attempt, carrier),
    };
  };
  const seats = world.seats.map((s) =>
    s.n === 2 ? { ...s, name: "Slow Fingers" } : { ...s, name: "Quick Hands" },
  );
  const whole = tab({ kept: store(world.kept.shipment) });
  await whole.ready;
  await whole.get().press("lock", 1);
  pass(5);
  expect(code(await whole.get().press("pickup", 1))).toBe("ok");
  const [kept, own] = [store(world.kept.shipment), store(() => undefined)];
  const shipper = tab({ kept, seats: seats.filter((s) => s.n !== 2) });
  const carrier = tab({ kept: own, seats: seats.filter((s) => s.n === 2) });
  await Promise.all([shipper.ready, carrier.ready]);
  const both = async (seconds: number) => {
    pass(seconds);
    await Promise.all([shipper.refresh(), carrier.refresh()]);
  };
  return { world, chain, shipper, carrier, kept, both };
}

test("only the carrier's browser reads the box and files its proof", async () => {
  const { world, chain, shipper, carrier, kept, both } = await apart();
  await both(4);
  // The shipper's browser holds the logger's key, and still it cannot open, read or close a box it does not carry.
  expect([shipper.get().boxes, kept.runs()]).toEqual([{}, {}]);
  expect(code(await shipper.get().press("openBox", 1))).toBe("failed");
  shipper.get().closeBox(1);
  expect(code(await carrier.get().press("openBox", 1))).toBe("ok");
  await both(16);
  expect(code(await shipper.get().press("deliver", 1))).toBe("ok");
  await both(1);

  // The proof is not this browser's to file, so it goes on with the next pickup.
  expect([shipper.get().boxes, shipper.get().next]).toMatchObject([
    {},
    { press: "pickup", position: 2 },
  ]);
  const [sent, id] = [chain.sent.length, shipper.get().shipment.trips[0]?.waybillId as string];
  const refused = async () => {
    for (const press of ["prove", "changeAnswer", "swapReadings"] as const)
      expect([press, code(await shipper.get().press(press, 1))]).toEqual([press, "failed"]);
    expect(shipper.get().done).toBe(
      "Only the carrier's browser holds this trip's readings. Nothing was sent.",
    );
    expect([chain.sent.length, shipper.get().shipment.trips[0]?.status]).toEqual([sent, "delivered"]);
  };
  await refused();
  // Readings that an older version of this page made up are neither shown nor filed.
  const from = shipper.get().shipment.trips[0]?.pickedAt as number;
  const readings = Array.from({ length: 30 }, (_, n) => ({
    at: (from + n) * 1000,
    centi: 460,
    opened: false,
  }));
  kept.saveRun(id, { readings, salt: "5a".repeat(32), refusals: [] });
  await shipper.refresh();
  expect([shipper.get().boxes, kept.run(id)?.readings.length]).toEqual([{}, 30]);
  await refused();

  // The carrier's own record says what happened, and its proof is the one that lands.
  expect(carrier.get().boxes[1]).toMatchObject({ signed: true, opened: true });
  expect(carrier.get().next).toMatchObject({ press: "prove", position: 1, seat: 2 });
  expect(code(await carrier.get().press("prove", 1))).toBe("ok");
  await both(5);
  expect(shipper.get().shipment.trips[0]?.status).toBe("warm");
});
