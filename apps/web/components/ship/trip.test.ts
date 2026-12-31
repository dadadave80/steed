import { expect, spyOn, test } from "bun:test";
import { moneyOf } from "@steed/sdk/shipment";
import type { Company, Trip } from "@steed/sdk/shipment-wire";
import type { Act, Answer, Chain } from "@steed/sdk/waybill-types";
import * as navigation from "next/navigation";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { fakeWorld, playWorld, silence } from "../../lib/ship/fake";
import * as types from "../../lib/ship/play";
import { type LivePlay, makePlay, type PlayWorld, type Run } from "../../lib/ship/play";
import { beforePickup, CHECK_AGAIN, KEEP_BOX, LOGGER, readyWords } from "../../lib/ship/private/words";
import { START } from "../../lib/ship/sample";
import * as company from "./company";
import { vouchedAs } from "./company";
import { spoken } from "./desk";
import * as frame from "./frame";
import * as signIn from "./sign-in";
import { type Apart, TripScreen, TripView, tripWords } from "./trip";

/** The money line as it stands on the page: each label with its amount, then the sum. */
const tally = (play: LivePlay, position: number) =>
  [
    ...renderToStaticMarkup(createElement(TripView, { play, position, solo: false, go() {} })).matchAll(
      /<span class="lg">([^<]+)<\/span>.*?<dd>([^<]+)<\/dd>/g,
    ),
  ].map(([, label, amount]) => `${label} ${amount}`);

const XLM = 10_000_000n;
const code = (answer: Answer<unknown>) => (answer.kind === "refused" ? answer.code : answer.kind);
async function browser(over: (world: PlayWorld) => Partial<PlayWorld> = () => ({}), solo = false) {
  let now = START;
  const world = await fakeWorld(() => now);
  const base = playWorld(world);
  const play = makePlay({ ...base, ...over(base) }, world.id, solo);
  await play.ready;
  const pass = async (seconds: number) => {
    now += seconds;
    await play.refresh();
  };
  return {
    world,
    chain: world.chain,
    play,
    pass,
    /** Moves the ledger's clock on without a read, as between two of the page's own reads. */
    tick(seconds: number) {
      now += seconds;
    },
    carrier: world.seats[1]!.signer.address,
  };
}
/** The page as a reader of its markup gets it, with the tags taken out. */
const page = (play: LivePlay, position = 1, solo = false) =>
  renderToStaticMarkup(createElement(TripView, { play, position, solo, go() {} }))
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, " ");
const markup = (play: LivePlay) =>
  renderToStaticMarkup(createElement(TripView, { play, position: 1, solo: false, go() {} }));
/** Locks, picks up, optionally opens the box, and has the hub sign for it 20 seconds after the pickup. */
async function delivered(b: Awaited<ReturnType<typeof browser>>, open: number | null) {
  const { play, pass } = b;
  await play.get().press("lock", 1);
  await pass(5);
  await play.get().press("pickup", 1);
  if (open !== null) {
    await pass(open);
    await play.get().press("openBox", 1);
  }
  await pass(20 - (open ?? 0));
  expect(code(await play.get().press("deliver", 1))).toBe("ok");
}

test("a shipper without the other companies is sent to the plan, and never to a lock that cannot work here", async () => {
  const { play } = await browser((world) => ({ seats: world.seats.filter((s) => s.n === 1) }));
  const words = tripWords(play.get(), 1);
  expect(words.slip).toMatchObject({
    who: "You are Alder Vale Medical, the shipper.",
    action: "Check it, then lock it",
    small: "The plan shows each company's whole address before you sign.",
    does: { go: `/shipments/${play.get().shipment.id}/plan` },
  });
  // No device is asked here, so nothing says what it will ask for.
  expect(words.device).toBe("");
  // The browser that holds all of them locks from this screen.
  const all = await browser();
  expect(tripWords(all.play.get(), 1).slip).toMatchObject({
    action: "Lock 235 XLM",
    does: { press: "lock" },
  });
});

test("silence_is_never_refused", async () => {
  const b = await browser();
  const { play, chain, pass } = b;
  await delivered(b, 4);
  // Stellar gives no answer to the next three calls: the server's own read and this page's.
  silence(3);
  await play.refresh();
  expect(play.get().quiet).toBe(true);
  const quiet = tripWords(play.get(), 1);
  expect(quiet.silent).toBe(true);
  expect(page(play.get())).toContain("Stellar is not answering");
  expect(page(play.get())).toContain("The money sits in the contract, not on this page.");
  expect(page(play.get())).not.toMatch(/refused/i);
  // A lie pressed into the silence is not sent, and is not stamped.
  silence(1);
  expect(code(await play.get().press("changeAnswer", 1))).toBe("silent");
  expect(page(play.get())).toContain("Stellar did not answer. That is not a refusal.");
  expect(page(play.get())).not.toMatch(/refused/i);
  expect(play.get().lies[1]).toBeUndefined();
  silence(0);

  // The contract's own answer is the only thing that stamps a lie.
  await pass(1);
  expect(tripWords(play.get(), 1).silent).toBe(false);
  expect(page(play.get())).not.toMatch(/refused|not answering/i);
  expect(code(await play.get().press("changeAnswer", 1))).toBe(307);
  expect(page(play.get())).toContain("REFUSED Proof, error 307");
  expect(chain.held()).toBe(175n * XLM);
});

test("both lies give 307, trip 1 still holds 20 after each, and the true proof still works", async () => {
  const asked: Act[] = [];
  const limits: string[] = [];
  const recorded: string[] = [];
  const b = await browser(({ chain }) => ({
    chain: {
      ...chain,
      async ask(act) {
        asked.push(act);
        const answer = await chain.ask(act);
        if (answer.kind === "ok") limits.push(answer.value.limits);
        return answer;
      },
      recordRefusal(act, by) {
        recorded.push(by.limits);
        return chain.recordRefusal(act, by);
      },
    } satisfies Chain,
  }));
  const { play, chain, carrier } = b;
  await delivered(b, 4);
  const before = tripWords(play.get(), 1);
  expect(before.cheat?.title).toBe("You opened the box on trip 1. Now say you didn't.");
  expect(before.slip).toMatchObject({
    who: "You are Brine Line Marine, the carrier.",
    action: "Change the answer",
  });
  const holds = () => play.get().shipment.trips[0]!;

  expect(code(await play.get().press("changeAnswer", 1))).toBe(307);
  expect([holds().status, chain.held(), chain.balance(carrier)]).toEqual([
    "delivered",
    175n * XLM,
    60n * XLM,
  ]);
  const one = tripWords(play.get(), 1);
  expect(one.slip.action).toBe("Swap the readings");
  expect(one.cheat?.moves.map((move) => move.stamped)).toEqual([true, false]);
  expect(page(play.get())).toContain("A proof only fits the answer it was made for.");
  // What the live region says: what was done, then what is next. The company has not changed.
  expect(spoken({ ...before.slip, done: null }, { ...one.slip, done: play.get().done })).toBe(
    "Done as Brine Line Marine: refused. 20 XLM is still locked. Next: swap the readings.",
  );

  expect(code(await play.get().press("swapReadings", 1))).toBe(307);
  expect([holds().status, chain.held(), chain.balance(carrier)]).toEqual([
    "delivered",
    175n * XLM,
    60n * XLM,
  ]);
  const two = tripWords(play.get(), 1);
  expect(two.cheat?.moves.map((move) => move.stamped)).toEqual([true, true]);
  expect(two.slip).toMatchObject({
    action: "Settle with the real proof",
    small: "It sends 20 XLM back to the shipper now, not after 08:05 UTC.",
  });
  const text = page(play.get());
  expect(text).toContain("That proof is real, but the logger never signed those readings.");
  expect(text).toContain(
    "“Proof” is all the contract says. The ledger shows only that the call failed. The reasons here are ours.",
  );
  expect(text.match(/REFUSED Proof, error 307/g)?.length).toBe(2);
  expect(text.match(/It failed on the public ledger too/g)?.length).toBe(2);

  // The lies took the honest call's limits, asked first, and every one of them was a prove.
  expect(asked.map((act) => act.kind)).toEqual(["prove", "prove", "prove"]);
  expect(asked.map((act) => act.kind === "prove" && act.cold)).toEqual([false, true, true]);
  expect(limits.length).toBe(1);
  expect(recorded).toEqual([limits[0]!, limits[0]!]);

  expect(code(await play.get().press("prove", 1))).toBe("ok");
  expect([holds().status, chain.held(), chain.balance(carrier)]).toEqual([
    "warm",
    155n * XLM,
    60n * XLM,
  ]);
  const end = page(play.get());
  expect(end).toContain("Brine Line Marine keeps 60. The shipper gets 20 back.");
  expect(end).toContain(
    "The contract saw a proof that the box was opened, or was outside 2 to 8 °C. It cannot say which.",
  );
  expect(end).toContain("Your record says: Seal opened, from reading 5.");
  expect(end).toContain("Proven opened or out of range");
  expect(tripWords(play.get(), 1).slip).toMatchObject({
    who: "Trip 1 is closed.",
    action: "Go to the next step",
    small: "Next: Pier 9 Cold Store and Kestrel Freight sign the pickup.",
  });
});

test("reading_past_the_proof_window_ends_in_no_proof_filed", async () => {
  const b = await browser();
  const { play, chain, pass, carrier } = b;
  await delivered(b, 4);
  await pass(299);
  expect(tripWords(play.get(), 1).slip.action).toBe("Change the answer");
  // 301 seconds after the hub signed. The window was 300.
  await pass(2);
  const late = tripWords(play.get(), 1);
  expect(late.title).toBe("No valid proof came in time.");
  expect(late.lead).toBe(
    "The 60 stays paid. Without a proof the bonus is not earned, so it can go back to the shipper.",
  );
  expect(late.slip).toMatchObject({
    who: "The proof deadline has passed",
    action: "Return the 20 XLM",
    small: "The deadline was 08:05 UTC. Anyone can press this.",
  });
  expect(late.cheat).toBeNull();
  expect(page(play.get())).toContain("Return the 20 XLM");
  // A proof pressed now is not sent, and the page does not show error 305 as if the visitor did something wrong.
  const sent = chain.sent.length;
  expect(code(await play.get().press("prove", 1))).toBe("failed");
  expect(play.get().done).toBe("No valid proof came in time. Nothing was sent.");
  expect(page(play.get())).not.toMatch(/refused|305|answered Late/i);
  expect([chain.sent.length, chain.balance(carrier)]).toEqual([sent, 60n * XLM]);

  expect(code(await play.get().press("refund", 1))).toBe("ok");
  expect([play.get().shipment.trips[0]!.status, chain.balance(carrier)]).toEqual([
    "refunded",
    60n * XLM,
  ]);
  expect(play.get().money).toMatchObject({ carriers: 60n * XLM, back: 20n * XLM });
  const end = page(play.get());
  expect(end).toContain("Brine Line Marine keeps 60. The shipper gets 20 back.");
  expect(end).toContain(
    "The contract accepted no proof, so it does not say whether the box stayed sealed and cold.",
  );
  expect(end).toContain("No proof filed");
  expect(end).not.toMatch(/Proven/);
});

test("opening_the_box_breaks_the_seal", async () => {
  const b = await browser();
  const { play, pass } = b;
  await play.get().press("lock", 1);
  await pass(5);
  // At the stop, before the pickup: the giver and the carrier look at the new seal.
  const stop = tripWords(play.get(), 1);
  expect(stop.title).toBe("The box is at Sorrel Biologics.");
  expect(stop.box).toMatchObject({ opened: false, reads: "4.6\u00a0°C" });
  expect(stop.slip).toMatchObject({
    who: "You are Sorrel Biologics and Brine Line Marine.",
    action: "Sign the pickup",
    small: "Two signatures. Brine Line gets 10 at once.",
    link: { label: "or let the page play this trip" },
  });
  await play.get().press("pickup", 1);
  await pass(3);

  const shut = tripWords(play.get(), 1);
  expect(shut.title).toBe("On the water. Sealed and cold.");
  expect(shut.lead).toBe(
    "Only this browser can see the seal and the temperature. Pier 9 Cold Store can sign for the box in 12 seconds.",
  );
  expect(shut.slip).toMatchObject({
    who: "You are Brine Line Marine, the carrier.",
    action: "Open the box",
    small: "This breaks the seal and lets warm air in. Or leave it shut and earn all 80.",
  });
  expect(shut.box).toMatchObject({ opened: false, word: "", bad: false });
  const closed = markup(play.get());
  // The seal mark is a shut lock with its words beside it, and the seal is read before the temperature.
  expect(closed).toMatch(/data-seal="closed"[^>]*>(<[^>]+>)*<\/svg>Seal closed/);
  expect(closed.indexOf("Seal closed")).toBeLessThan(closed.indexOf("The box reads"));
  expect(page(play.get())).toContain(
    "Seal closed, and between 2 and 8 °C, in all 4. Simulated seal and logger.",
  );
  expect(page(play.get())).not.toContain("Seal opened");

  expect(code(await play.get().press("openBox", 1))).toBe("ok");
  await pass(6);
  const open = tripWords(play.get(), 1);
  expect(open.title).toBe("On the water. Seal opened.");
  expect(open.box).toMatchObject({ opened: true, reads: "7.4\u00a0°C", word: "Inside the limit" });
  expect(open.slip).toMatchObject({
    action: "Close the box",
    small: "The seal stays broken in the record, even if you close the box now.",
  });
  expect(markup(play.get())).toMatch(/data-seal="opened"[^>]*>(<[^>]+>)*<\/svg>Seal opened/);
  // The readings on the way are not the record's, so their number is not said.
  expect(page(play.get())).toContain("Seal opened. Simulated seal and logger.");
  expect(page(play.get())).not.toContain("from reading");
  expect(page(play.get())).not.toContain("Seal closed");
  await pass(2);
  expect(tripWords(play.get(), 1).box).toMatchObject({
    reads: "8.3\u00a0°C",
    word: "Too warm",
    bad: true,
  });

  // Closing the box again does not close the seal.
  play.get().closeBox(1);
  const again = tripWords(play.get(), 1);
  expect(again.title).toBe("On the water. Seal opened.");
  expect(again.lead).toStartWith("A broken seal stays broken.");
  expect(again.slip).toMatchObject({
    action: "Open the box",
    small: "The bonus is already lost. Every later reading says the seal was opened.",
  });
  expect(again.box?.opened).toBe(true);
  expect(page(play.get())).toContain("Seal opened");
  // Two seconds and two readings later the box is shut, and the seal still reads opened.
  await pass(2);
  const later = tripWords(play.get(), 1);
  expect(later.title).toBe("On the water. Seal opened.");
  expect(later.box).toMatchObject({ opened: true });
  expect(markup(play.get())).toMatch(/data-seal="opened"[^>]*>(<[^>]+>)*<\/svg>Seal opened/);
  expect(page(play.get())).not.toContain("Seal closed");
});

test("the seal and the temperature are on the carrier's screen only", async () => {
  // One trip alone: after 15 seconds the seat is the receiver's, on this same screen.
  const b = await browser(() => ({}), true);
  const { play, pass } = b;
  await play.get().press("lock", 1);
  await pass(5);
  await play.get().press("pickup", 1);
  await pass(2);
  await play.get().press("openBox", 1);
  expect(page(play.get(), 1, true)).toContain("Seal opened");
  await pass(14);
  expect(play.get().next).toEqual({ press: "deliver", position: 1, seat: 6 });
  const hub = tripWords(play.get(), 1, true);
  expect(hub.box).toBeNull();
  expect(hub.slip).toMatchObject({
    who: "You are Pier 9 Cold Store.",
    action: "Sign for the box",
    small: "One signature. Brine Line gets 50 at once.",
  });
  const text = page(play.get(), 1, true);
  expect(text).not.toMatch(/Seal opened|Seal closed|°C\b.*Too warm|The box reads/);
  // In a shipment the receiver's screen is the sign screen, and the trip screen sends them there.
  const whole = await browser();
  await whole.play.get().press("lock", 1);
  await whole.pass(5);
  await whole.play.get().press("pickup", 1);
  await whole.pass(16);
  const there = tripWords(whole.play.get(), 1);
  expect(there.box).toBeNull();
  expect(there.slip.does).toEqual({ go: `/shipments/${whole.world.id}/trips/1/sign` });
});

test("the live region hears what was done, who you are now and what is next", async () => {
  const b = await browser();
  const { play, pass } = b;
  await play.get().press("lock", 1);
  await pass(5);
  await play.get().press("pickup", 1);
  await pass(20);
  const said = (p: LivePlay) => ({ ...tripWords(p, 1).slip, done: p.done });
  const before = said(play.get());
  await play.get().press("deliver", 1);
  expect(spoken(before, said(play.get()))).toBe(
    "Done as Pier 9 Cold Store: box signed for. Brine Line has 60. You are now Alder Vale Medical, the shipper. Next: change the answer.",
  );
});

test("a trip the page plays has no button, and a trip that is not next points to the one that is", async () => {
  const b = await browser(() => ({ wait: () => new Promise(() => {}) }));
  const { play, pass } = b;
  await play.get().press("lock", 1);
  await pass(5);
  // Trip 2 before its turn.
  expect(tripWords(play.get(), 2)).toMatchObject({
    title: "Trip 2 is yours.",
    lead: "115 XLM is locked for it. This money can still be withdrawn until you pick up.",
    slip: {
      who: "Nothing for Kestrel Freight yet.",
      action: "Go to the next step",
      small: "The box is still on trip 1. Next: Sorrel Biologics and Brine Line Marine sign the pickup.",
      does: { show: 1 },
    },
  });
  void play.get().playItself(1);
  for (let n = 0; n < 50 && play.get().shipment.trips[0]!.status !== "moving"; n++)
    await new Promise((done) => setTimeout(done, 0));
  const words = tripWords(play.get(), 1);
  expect(words.title).toBe("The page is playing trip 1.");
  expect(words.lead).toBe(
    "You asked it to. It signs as Sorrel Biologics, Brine Line Marine and Pier 9 Cold Store, with their own keys.",
  );
  expect(words.slip).toMatchObject({
    who: "You are Alder Vale Medical, the shipper.",
    action: "",
    small: "Pier 9 Cold Store signs next.",
  });
  expect(words.box).toBeNull();
});

test("a late press that the screen had not caught up with ends in no proof filed", async () => {
  const b = await browser();
  const { play, chain, pass, tick } = b;
  await delivered(b, 4);
  await pass(299);
  // The screen still shows the cheat. The ledger is two seconds on: 301 seconds after the hub signed.
  tick(2);
  expect(tripWords(play.get(), 1).slip.action).toBe("Change the answer");
  const sent = chain.sent.length;
  for (const press of ["changeAnswer", "swapReadings", "prove"] as const) {
    expect(code(await play.get().press(press, 1))).toBe("failed");
    expect(play.get().done).toBe("No valid proof came in time. Nothing was sent.");
  }
  expect([chain.sent.length, play.get().lies[1]]).toEqual([sent, undefined]);
  const text = page(play.get());
  expect(text).toContain("No valid proof came in time.");
  expect(text).toContain("Return the 20 XLM");
  expect(text).not.toMatch(/refused|305|answered Late/i);
});

test("a proof that the contract itself answers Late is not shown as a refusal", async () => {
  // The window closes between this page's read and the contract's answer.
  const b = await browser(({ chain }) => ({
    chain: { ...chain, ask: async () => ({ kind: "refused", code: 305 }) },
  }));
  const { play, chain } = b;
  await delivered(b, 4);
  const sent = chain.sent.length;
  for (const press of ["prove", "changeAnswer"] as const) {
    expect(code(await play.get().press(press, 1))).toBe("failed");
    expect(play.get().done).toBe("No valid proof came in time.");
  }
  expect([chain.sent.length, play.get().lies[1]]).toEqual([sent, undefined]);
  expect(page(play.get())).not.toMatch(/refused|305|answered Late/i);
});

test("a browser without the readings offers no lie and says nothing of the seal", async () => {
  const b = await browser();
  const { world, chain } = b;
  await delivered(b, 4);
  expect(tripWords(b.play.get(), 1).cheat?.title).toBe(
    "You opened the box on trip 1. Now say you didn't.",
  );
  // The same shipment in a browser that does not hold trip 1's readings: the shipper's, or one that lost them.
  const blind = makePlay(
    { ...playWorld(world), kept: { ...world.kept, run: () => undefined, runs: () => ({}) } },
    world.id,
  );
  await blind.ready;
  expect(blind.get().boxes[1]).toBeUndefined();
  // The proof cannot come from here, so this browser goes on with the next trip.
  expect(blind.get().next).toMatchObject({ press: "pickup", position: 2 });
  const words = tripWords(blind.get(), 1);
  expect(words.cheat).toBeNull();
  expect(words.slip).toMatchObject({
    action: "Go to the next step",
    small:
      "This browser does not hold this trip's readings, so it cannot make the proof. Next: Pier 9 Cold Store and Kestrel Freight sign the pickup.",
    does: { show: 2 },
    link: null,
  });
  const text = page(blind.get());
  expect(text).not.toMatch(/stayed shut|seal held|in range|Now say|Change the answer|Swap the readings/);
  expect(text).not.toMatch(/Seal closed|Seal opened/);
  // A lie pressed all the same asks nothing and sends nothing.
  const sent = chain.sent.length;
  expect(code(await blind.get().press("changeAnswer", 1))).toBe("failed");
  expect(blind.get().done).toBe("This browser does not hold this trip's readings. Nothing was sent.");
  expect([chain.sent.length, blind.get().lies[1]]).toEqual([sent, undefined]);

  // A browser that holds only a part of the readings holds no record either.
  const part = makePlay(
    {
      ...playWorld(world),
      kept: {
        ...world.kept,
        run(id) {
          const run = world.kept.run(id);
          return run && { ...run, readings: run.readings.slice(0, 6) };
        },
      },
    },
    world.id,
  );
  await part.ready;
  expect([part.get().next?.press, tripWords(part.get(), 1).cheat]).toEqual(["pickup", null]);
  expect(page(part.get())).not.toMatch(/stayed shut|seal held|Now say|Seal closed|Seal opened/);
  for (const press of ["swapReadings", "prove"] as const) {
    expect(code(await part.get().press(press, 1))).toBe("failed");
    expect(part.get().done).toBe("This browser does not hold this trip's readings. Nothing was sent.");
  }
  expect(chain.sent.length).toBe(sent);
});

test("a play that starts while Stellar is silent shows no money and no trip as not locked", async () => {
  const b = await browser(() => ({}), true);
  await b.play.get().press("lock", 1);
  expect(b.chain.held()).toBe(80n * XLM);
  try {
    // A reload into silence: no call to Stellar is answered.
    silence(1000);
    const cold = makePlay(playWorld(b.world), b.world.id, true);
    await cold.ready;
    expect([cold.get().ready, cold.get().quiet]).toEqual([false, true]);
    const words = tripWords(cold.get(), 1, true);
    expect([words.title, words.lead, words.silent]).toEqual([
      "Stellar is not answering.",
      "This page cannot see the trip now. Nothing on Stellar changes because of that, and the page keeps asking.",
      true,
    ]);
    expect(words.slip).toMatchObject({ action: "Try again", does: { read: true } });
    const text = page(cold.get(), 1, true);
    expect(text).toContain("Stellar is not answering.");
    expect(text).not.toMatch(/Planned|Not locked|To lock|Locked|Lock 80|80|Reading the ledger|refused/i);
    // When Stellar answers, the page shows what it holds.
    silence(0);
    await cold.refresh();
    expect(cold.get().ready).toBe(true);
    const back = page(cold.get(), 1, true);
    expect(back).toContain("Locked. Pick up by");
    expect(back).not.toMatch(/Not locked|not answering/);
    expect(tripWords(cold.get(), 1, true).slip.action).toBe("Sign the pickup");
  } finally {
    silence(0);
  }
});

test("money past its deadline can be returned on any trip's screen", async () => {
  const b = await browser();
  const { play, chain, pass } = b;
  await play.get().press("lock", 1);
  await pass(4000);
  expect(play.get().next).toEqual({ press: "refund", position: 1, seat: 1 });
  // Trip 3 is not the next step, and its button still returns its own money.
  const third = tripWords(play.get(), 3);
  expect(third.slip).toMatchObject({
    who: "The pickup deadline has passed",
    action: "Return the 40 XLM",
    does: { press: "refund", position: 3 },
  });
  expect(code(await play.get().press("refund", 3))).toBe("ok");
  expect(chain.held()).toBe(195n * XLM);
  expect(code(await play.get().press("refund", 1))).toBe("ok");
  // Trip 1 went back before the box moved. Trip 2's money is still offered.
  expect(play.get().next).toEqual({ press: "refund", position: 2, seat: 1 });
  expect(tripWords(play.get(), 2).slip).toMatchObject({
    action: "Return the 115 XLM",
    does: { press: "refund", position: 2 },
  });
});

test("a plan whose times have passed says so and offers no lock", async () => {
  let sends = 0;
  const b = await browser(({ chain }) => ({
    chain: {
      ...chain,
      send: async (act, by) =>
        act.kind === "open" && ++sends > 1 ? { kind: "silent", why: "down" } : chain.send(act, by),
    },
  }));
  const { play, pass } = b;
  expect(code(await play.get().press("lock", 1))).toBe("silent");
  await pass(4000);
  const words = tripWords(play.get(), 2);
  expect(words.title).toBe("The plan's times have passed.");
  expect(words.lead).toBe(
    "Trip 2 was never locked, and it cannot be locked with these times. The shipper can plan it again.",
  );
  expect(words.slip).toMatchObject({ action: "Go to the next step", does: { show: 1 } });
  expect(page(play.get(), 2)).not.toMatch(/Lock 155 XLM/);
  // Trip 1 holds the only locked money, and it can go back.
  expect(tripWords(play.get(), 1).slip).toMatchObject({
    action: "Return the 80 XLM",
    does: { press: "refund", position: 1 },
  });
});

test("a browser that holds one company is not told that it is the others", async () => {
  const b = await browser();
  const { world, play, pass } = b;
  await play.get().press("lock", 1);
  await pass(5);
  const only = async (n: number) => {
    const one = makePlay({ ...playWorld(world), seats: [world.seats[n - 1]!] }, world.id);
    await one.ready;
    return one;
  };
  // The carrier's browser. The factory's key is on another device.
  const carrier = await only(2);
  expect(carrier.get().next).toMatchObject({ press: "pickup", position: 1, seat: 2 });
  expect(carrier.get().me.name).toBe("Brine Line Marine");
  expect(tripWords(carrier.get(), 1).slip).toMatchObject({
    who: "You are Brine Line Marine, the carrier.",
    action: "Sign my half",
    small:
      "Sign only when you take the box. Sorrel Biologics can finish the pickup for about 8 minutes.",
    does: { half: 1 },
    link: null,
  });
  expect(tripWords(carrier.get(), 1).lead).toContain(
    "Both companies sign the pickup. On two devices, one signs and sends the other a link.",
  );
  expect(page(carrier.get())).not.toMatch(/You are Sorrel Biologics|Sign the pickup/);
  // The hub's browser holds neither of the two.
  const hub = await only(6);
  expect(hub.get().me.name).toBe("Pier 9 Cold Store");
  expect(tripWords(hub.get(), 1).slip).toMatchObject({
    who: "Waiting for Sorrel Biologics and Brine Line Marine.",
    action: "",
    small: "They sign the pickup. You do not need to do anything.",
    link: { label: "Copy the link for Sorrel Biologics" },
    quiet: { label: "Copy the link for Brine Line Marine" },
  });
  // The order was written in this browser, and its shipper is not signed in here. Only the shipper hands a key over.
  expect(tripWords(hub.get(), 1).hand).toBeNull();

  await play.get().press("pickup", 1);
  await pass(16);
  await carrier.refresh();
  expect(carrier.get().me.name).toBe("Brine Line Marine");
  expect(tripWords(carrier.get(), 1).slip).toMatchObject({
    who: "Waiting for Pier 9 Cold Store.",
    action: "",
    small: "They sign for the box. You do not need to do anything.",
    does: null,
  });
  const sent = b.chain.sent.length;
  expect(code(await carrier.get().press("deliver", 1))).toBe("failed");
  expect(b.chain.sent.length).toBe(sent);
});

test("a pickup on two devices: one signs and sends a link, the other finishes with it", async () => {
  const b = await browser();
  await b.play.get().press("lock", 1);
  await b.pass(5);
  const one = async (n: number) => {
    const made = makePlay({ ...playWorld(b.world), seats: [b.world.seats[n - 1]!] }, b.world.id);
    await made.ready;
    return made.get();
  };
  const factory = await one(5);
  const carrier = await one(2);
  const now = START + 5;
  const slip = (play: LivePlay, apart: Apart) => tripWords(play, 1, false, apart).slip;
  // Nothing is signed by opening the page, and the button says what the signature is good for.
  expect(slip(factory, {})).toMatchObject({
    action: "Sign my half",
    small:
      "Sign only when you hand the box over. Brine Line Marine can finish the pickup for about 8 minutes.",
    does: { half: 1 },
  });
  expect(slip(factory, { busy: "half" }).action).toBe("Signing your half");
  const link = "https://steed.test/shipments/a/trips/1#h1.x";
  const made = { link, until: (now + 470) * 1000 };
  expect(slip(factory, { made })).toMatchObject({
    who: "You signed your half. Send the link to Brine Line Marine.",
    action: "Copy the pickup link for Brine Line Marine",
    small: "It works for 7 minutes more.",
    does: { copy: link },
    link: null,
  });
  expect(slip(factory, { made, share: true }).link).toEqual({
    label: "or share it",
    does: { share: link },
  });
  expect(slip(factory, { made: { link, until: (now + 59) * 1000 } }).small).toBe(
    "It works for less than a minute.",
  );
  // A link that ran out is never offered again.
  const over = { ...made, until: now * 1000 };
  expect(slip(factory, { made: over })).toMatchObject({ action: "Sign my half", does: { half: 1 } });
  expect(slip(factory, { made: over }).small).toStartWith("Your link ran out.");

  const from = { address: b.world.seats[4]!.signer.address, name: "Sorrel Biologics" };
  const got = { from, until: (now + 60) * 1000 };
  expect(slip(carrier, { got })).toMatchObject({
    who: "You are Brine Line Marine, the carrier.",
    action: "Finish the pickup",
    small: `${readyWords("Sorrel Biologics")} It works for 1 minute more. Brine Line gets 10 at once.`,
    does: { finish: 1 },
  });
  for (const [bad, words] of [
    [null, "The link you opened is not complete."],
    ["other", "The link you opened is not for this pickup."],
    ["late", "The link from Sorrel Biologics ran out."],
    [{ ...got, until: now * 1000 }, "The link from Sorrel Biologics ran out."],
  ] as const) {
    expect(slip(carrier, { got: bad }).small).toStartWith(words);
    expect(slip(carrier, { got: bad }).does).toEqual({ half: 1 });
  }
  const html = renderToStaticMarkup(
    createElement(TripView, { play: factory, position: 1, apart: { made }, go() {} }),
  );
  expect(html).toContain('aria-label="The link with your half of the pickup"');
});

test("the button says Making the proof while this browser makes it", async () => {
  let made = () => {};
  const held = new Promise<void>((done) => {
    made = done;
  });
  const b = await browser(({ logger }) => ({
    logger: {
      ...logger,
      async file(trace) {
        await held;
        return logger.file(trace);
      },
    },
  }));
  const { play } = b;
  await delivered(b, null);
  const proof = play.get().press("prove", 1);
  for (let n = 0; n < 50 && !play.get().making; n++) await new Promise((done) => setTimeout(done, 0));
  expect(tripWords(play.get(), 1).slip).toMatchObject({
    action: "Making the proof",
    small: "This browser makes it.",
    link: null,
  });
  made();
  expect(code(await proof)).toBe("ok");
  expect(play.get().making).toBe(false);
});

test("a trip the page played says so when it is over", async () => {
  let now = START;
  const world = await fakeWorld(() => now);
  const play = makePlay(
    {
      ...playWorld(world),
      wait: async (ms) => {
        now += Math.ceil(ms / 1000);
      },
    },
    world.id,
  );
  await play.ready;
  await play.get().press("lock", 1);
  now += 5;
  await play.get().playItself(1);
  expect(play.get().shipment.trips[0]!.status).toBe("cold");
  expect(tripWords(play.get(), 1).lead).toEndWith(" The page played this trip.");
  expect(tripWords(play.get(), 2).lead).not.toContain("The page played");
});

test("a press that failed has no check mark, and a refused lie has one", async () => {
  const b = await browser();
  const check = () =>
    markup(b.play.get()).split('class="done"')[1]?.split("<span>")[0]?.includes("<svg");
  silence(3);
  expect(code(await b.play.get().press("lock", 1))).toBe("silent");
  silence(0);
  expect([b.play.get().wrong, check()]).toEqual([true, false]);
  await delivered(b, 4);
  expect([b.play.get().wrong, check()]).toEqual([false, true]);
  // The refusal is what the visitor came for. The slip says what was done.
  expect(code(await b.play.get().press("changeAnswer", 1))).toBe(307);
  expect([b.play.get().wrong, check()]).toEqual([false, true]);
});

test("a carrier reads only its own money, on every step of its trip", async () => {
  const b = await browser();
  const { play, pass, chain, world } = b;
  const has = (seat: number) => `You have ${chain.balance(world.seats[seat - 1]!.signer.address) / XLM}`;
  await delivered(b, 4);
  expect(tally(play.get(), 1)).toEqual(["Back to shipper 0", "Locked 20", "You have 60"]);
  await play.get().press("prove", 1);
  // The stop hands the box over. It is no carrier, so it reads the whole shipment.
  expect(tally(play.get(), 2)).toEqual(["Back to shipper 20", "Locked 155", "Carriers have 60"]);
  await play.get().press("pickup", 2);
  await pass(5);
  expect(play.get().me.name).toBe("Kestrel Freight");
  expect(tally(play.get(), 2)).toEqual(["Back to shipper 0", "Locked 100", "You have 15"]);
  expect(tally(play.get(), 2)[2]).toBe(has(3));
  // The sum is its own trips' too, and says so.
  expect(page(play.get(), 2)).toContain("115 XLM, your trips only");
  await pass(15);
  await play.get().press("deliver", 2);
  expect(tally(play.get(), 2)).toEqual(["Back to shipper 0", "Locked 30", "You have 85"]);
  expect(tally(play.get(), 2)[2]).toBe(has(3));
  await play.get().press("prove", 2);
  await play.get().press("pickup", 3);
  await pass(20);
  await play.get().press("deliver", 3);
  expect(play.get().me.name).toBe("Swift Wing Air");
  expect(tally(play.get(), 3)).toEqual(["Back to shipper 0", "Locked 10", "You have 30"]);
  expect(tally(play.get(), 3)[2]).toBe(has(4));
  await play.get().press("prove", 3);
  // The shipper reads the whole shipment again.
  expect(tally(play.get(), 3)).toEqual(["Back to you 20", "Locked 0", "Carriers have 215"]);
});

test("a replaced carrier and a carrier with two trips read their own tries, and no other's", async () => {
  const b = await browser();
  const { play, pass, world } = b;
  await delivered(b, null);
  await play.get().press("prove", 1);
  const now = play.get();
  const [one, two, three] = now.shipment.trips as [Trip, Trip, Trip];
  const as = (seat: number, trips: Trip[]): LivePlay => ({
    ...now,
    me: world.seats[seat - 1]!,
    shipment: { ...now.shipment, trips },
    money: moneyOf(trips),
  });
  await pass(5);
  const at = { pickedAt: START + 60, deliveredAt: START + 90 };
  // Trip 2 was taken from Kestrel Freight and given to Brine Line Marine, which also carried trip 1.
  const gone: Trip = { ...two, live: false, status: "refunded", closedAt: START + 50 };
  const again: Trip = { ...two, ...at, attempt: 1, carrier: one.carrier, status: "delivered" };
  const trips = [one, gone, again, three];
  expect(tally(as(2, trips), 2)).toEqual(["Back to shipper 0", "Locked 30", "You have 165"]);
  expect(tally(as(3, trips), 2)).toEqual(["Back to shipper 115", "Locked 0", "You have 0"]);
  // The new carrier of the replaced trip has the money of its own try only.
  const other = {
    ...again,
    carrier: { address: world.seats[3]!.signer.address, name: "Marlow Haulage" },
  };
  expect(tally(as(4, [one, gone, other]), 2)).toEqual(["Back to shipper 0", "Locked 30", "You have 85"]);
});

test("a trip's screen never shows another carrier's money under its own headline", async () => {
  const b = await browser();
  const { play, pass, chain, world } = b;
  await delivered(b, null);
  await play.get().press("prove", 1);
  await play.get().press("pickup", 2);
  await play.get().press("openBox", 2);
  await pass(20);
  await play.get().press("deliver", 2);
  play.get().sayNothing(2);
  await play.get().press("pickup", 3);
  await pass(20);
  await play.get().press("deliver", 3);
  await play.get().press("prove", 3);
  // Trip 2's carrier chose to say nothing, so nobody is led back to it. What is left is the shipper's.
  expect([play.get().me.name, play.get().next]).toEqual(["Alder Vale Medical", null]);
  expect(tripWords(play.get(), 3).slip).toMatchObject({
    action: "Open the shipment page",
    small: "Next: after 08:05 the 30 XLM of trip 2 can go back to the shipper.",
    does: { go: `/shipments/${world.id}` },
  });
  expect(tripWords(play.get(), 2).slip).toMatchObject({
    who: "Trip 2 is left without a proof.",
    action: "Open the shipment page",
    does: { go: `/shipments/${world.id}` },
    link: { label: "or file the proof after all", does: { press: "prove", position: 2 } },
  });
  // The same screens as trip 2's carrier reads them.
  const now = { ...play.get(), me: world.seats[2]! };
  const words = tripWords(now, 3);
  expect(words.title).toBe("Swift Wing Air earned all 40.");
  expect(tally(now, 3)).toEqual(["Back to shipper 0", "Locked 0", "Carriers have 40"]);
  expect(page(now, 3)).toContain("40 XLM, trip 3 only");
  expect(page(now, 3)).not.toContain("your trips only");
  expect(words.money.carriers).toBe(chain.balance(world.seats[3]!.signer.address));
  // On its own trip the same company reads its own money, as before.
  expect(tally(now, 2)).toEqual(["Back to shipper 0", "Locked 30", "You have 85"]);
  expect(page(now, 2)).toContain("115 XLM, your trips only");
  expect(tripWords(now, 2).money.carriers).toBe(chain.balance(world.seats[2]!.signer.address));
  // The quiet way still files the proof while the ledger takes it.
  expect(code(await play.get().press("prove", 2))).toBe("ok");
  expect(play.get().shipment.trips[1]!.status).toBe("warm");
});

test("a carrier with a broken seal can say nothing, and the shipment goes on", async () => {
  const b = await browser();
  const { play, pass, chain, world, carrier } = b;
  await delivered(b, 4);
  // The cheat of trip 1 is open by itself, and the way out is there too, with what follows from it.
  const cheat = tripWords(play.get(), 1).slip;
  expect(cheat).toMatchObject({
    action: "Change the answer",
    small: "Say nothing, and the 20 XLM can go back after 08:05 UTC.",
    quiet: { label: "Or say nothing.", does: { nothing: 1 } },
  });
  // The screen of the plain proof has it beside File the proof.
  play.get().cheatOn(2);
  const plain = tripWords(play.get(), 1);
  expect(plain.lead).toContain("Say nothing, and it can go back after 08:05.");
  expect(plain.slip).toMatchObject({ action: "File the proof", quiet: { label: "or say nothing" } });
  expect(page(play.get())).toContain("or try to cheat first or say nothing");

  const sent = chain.sent.length;
  expect(play.get().sayNothing(1)).toMatchObject({ press: "pickup", position: 2 });
  expect([chain.sent.length, chain.balance(carrier)]).toEqual([sent, 60n * XLM]);
  expect(play.get().done).toBe(
    "Nothing was signed or sent. Trip 1 has no proof. Its 20 XLM can go back to the shipper after 08:05 UTC.",
  );
  expect(tripWords(play.get(), 2).slip.action).toBe("Sign the pickup");
  // The choice outlives a reload.
  const again = makePlay({ ...playWorld(world) }, world.id);
  await again.ready;
  expect([again.get().unsaid, again.get().next?.position]).toEqual([[1], 2]);

  // While the deadline has not passed the trip can still be proven, and trip 2 does not wait for that.
  const back = tripWords(play.get(), 1);
  expect(back.title).toBe("Trip 1 has no proof.");
  expect(back.cheat).toBeNull();
  expect(back.slip).toMatchObject({
    action: "Go to the next step",
    link: { label: "or file the proof after all", does: { press: "prove", position: 1 } },
    quiet: null,
  });
  await play.get().press("pickup", 2);
  await pass(20);
  await play.get().press("deliver", 2);
  expect(code(await play.get().press("prove", 1))).toBe("ok");
  expect(play.get().shipment.trips[0]!.status).toBe("warm");
  expect(play.get().unsaid).toEqual([]);
});

test("the bonus of a trip that said nothing is offered back after its deadline", async () => {
  const b = await browser();
  const { play, pass, chain, carrier } = b;
  await delivered(b, 4);
  play.get().sayNothing(1);
  await pass(301);
  expect(play.get().next).toMatchObject({ press: "refund", position: 1 });
  expect(tripWords(play.get(), 1).slip.action).toBe("Return the 20 XLM");
  expect(code(await play.get().press("refund", 1))).toBe("ok");
  expect([play.get().shipment.trips[0]!.status, chain.balance(carrier)]).toEqual([
    "refunded",
    60n * XLM,
  ]);
  expect(page(play.get())).toContain("No proof filed");
  expect(play.get().next).toMatchObject({ press: "pickup", position: 2 });
});

test("a trip alone that said nothing waits on its own screen, and can still be proven", async () => {
  const b = await browser(() => ({}), true);
  const { play } = b;
  await delivered(b, 4);
  expect(play.get().sayNothing(1)).toBeNull();
  const words = tripWords(play.get(), 1, true);
  expect(words.title).toBe("Trip 1 has no proof.");
  expect(words.lead).toContain("After 08:05 the 20 XLM can go back to the shipper");
  expect(words.slip).toMatchObject({
    action: "",
    does: null,
    link: { label: "or file the proof after all", does: { press: "prove", position: 1 } },
    quiet: null,
  });
  expect(code(await play.get().press("prove", 1))).toBe("ok");
});

test("a trip that said nothing offers no press while the page plays another", async () => {
  const b = await browser(() => ({ wait: () => new Promise(() => {}) }));
  const { play } = b;
  await delivered(b, 4);
  play.get().sayNothing(1);
  void play.get().playItself(2);
  for (let n = 0; n < 50 && play.get().shipment.trips[1]!.status !== "moving"; n++)
    await new Promise((done) => setTimeout(done, 0));
  const still = {
    who: "Trip 1 is left without a proof.",
    action: "",
    small: "The page is playing trip 2.",
    does: null,
    link: null,
  };
  expect(tripWords(play.get(), 1).slip).toMatchObject(still);
  // Nor does it take the page's proof of trip 2 for its own.
  const at = (now: Partial<LivePlay>) => tripWords({ ...play.get(), ...now }, 1).slip;
  expect(at({ busy: "prove" })).toMatchObject(still);
  expect(at({ busy: "prove", making: true })).toMatchObject(still);
});

test("saying nothing changes nothing while something else goes on, or before the box is there", async () => {
  const NOTHING = /^Nothing was signed or sent\./;
  const b = await browser();
  const { play } = b;
  const refused = () => {
    play.get().sayNothing(1);
    expect(play.get().unsaid).toEqual([]);
    expect(play.get().done ?? "").not.toMatch(NOTHING);
  };
  await play.get().press("lock", 1);
  refused();
  expect(Object.values(b.world.kept.runs()).some((run) => run.unsaid)).toBe(false);
  await delivered(b, 4);
  const pressed = play.get().press("changeAnswer", 1);
  expect([play.get().busy, play.get().pagePlays]).toEqual(["changeAnswer", null]);
  refused();
  await pressed;
  const played = play.get().playItself(1);
  expect([play.get().busy, play.get().pagePlays]).toEqual([null, 1]);
  refused();
  await played;
});

test("a browser that stores nothing still knows which trip said nothing", async () => {
  const b = await browser();
  await delivered(b, 4);
  Object.assign(b.world.kept, {
    saveRun() {
      throw Error("full");
    },
  });
  expect(b.play.get().sayNothing(1)).toMatchObject({ press: "pickup", position: 2 });
  expect(b.play.get().unsaid).toEqual([1]);
});

test("a sealed and cold trip is not asked to say nothing", async () => {
  const b = await browser();
  await delivered(b, null);
  expect(tripWords(b.play.get(), 1).slip.quiet).toBeNull();
  b.play.get().cheatOn(2);
  expect(tripWords(b.play.get(), 1).slip).toMatchObject({ action: "File the proof", quiet: null });
});

/** Three devices on one shipment: a shipper that signs for the box too, the carrier of trip 1, and the demo's whole one. */
async function devices() {
  const b = await browser();
  const { world, play, pass } = b;
  const runs = () => {
    const kept: Record<string, Run> = {};
    const saveRun = (id: string, run: Run) => {
      kept[id] = run;
    };
    return { run: (id: string) => kept[id], saveRun };
  };
  const own = async (name: string, ...n: number[]) => {
    const seats = n.map((k) => ({ ...world.seats[k - 1]!, n: 9 as const, name }));
    const one = makePlay(
      { ...playWorld(world), kept: { ...world.kept, shipment: () => undefined, ...runs() }, seats },
      world.id,
    );
    await one.ready;
    return one;
  };
  await play.get().press("lock", 1);
  await pass(5);
  await play.get().press("pickup", 1);
  const [shipper, carrier] = [await own("Quick Hands", 6), await own("Slow Fingers", 2)];
  const both = async (seconds: number) => {
    await pass(seconds);
    await Promise.all([shipper.refresh(), carrier.refresh()]);
  };
  await both(4);
  return { ...b, shipper, carrier, both };
}

test("a real carrier is told to wait, and opening its box is a quiet choice that asks first", async () => {
  const { play, carrier, both } = await devices();
  const slip = (apart: Apart = {}) => tripWords(carrier.get(), 1, false, apart).slip;
  // The place where "Finish the pickup" was has no button. A third tap there does nothing.
  expect(slip()).toMatchObject({
    who: "You are Brine Line Marine, the carrier.",
    action: "",
    small: "Keep the box shut and cold, and you earn all 80. You do not need to press anything.",
    does: null,
    link: null,
    quiet: { label: "or open the box", does: { opening: true } },
  });
  // The big button of the question is the safe answer, so a quick second tap opens nothing.
  expect(slip({ opening: true })).toMatchObject({
    who: "Open the box?",
    action: "Keep it shut",
    small: "Opening it breaks the seal, and nothing mends it. The trip can no longer earn its 20 XLM.",
    does: { opening: false },
    quiet: { label: "or open it and lose 20 XLM", does: { press: "openBox", position: 1 } },
  });
  expect(code(await carrier.get().press("openBox", 1))).toBe("ok");
  expect(slip({ opening: true })).toMatchObject({ action: "Close the box", does: { close: 1 } });
  carrier.get().closeBox(1);
  expect(slip()).toMatchObject({
    action: "",
    small: "The bonus is already lost. Every later reading says the seal was opened.",
    quiet: { label: "or open the box again", does: { press: "openBox", position: 1 } },
  });
  // The demo asks its visitor to try it, so there the button stays.
  await both(1);
  expect(tripWords(play.get(), 1).slip).toMatchObject({ action: "Open the box", quiet: null });
});

test("a company that signs for the box next is told when, and only the carrier is asked for the proof", async () => {
  const { shipper, carrier, both } = await devices();
  expect(tripWords(shipper.get(), 1).slip).toMatchObject({
    who: "Waiting for Brine Line Marine.",
    small: "You can sign for the box in 11 seconds.",
    does: null,
  });
  await carrier.get().press("openBox", 1);
  await both(16);
  expect(code(await shipper.get().press("deliver", 1))).toBe("ok");
  await both(1);
  // The shipper's page shows no seal, no temperature and no proof, and calls nobody by another company's name.
  const waits = tripWords(shipper.get(), 1);
  expect([waits.box, waits.cheat]).toEqual([null, null]);
  expect(waits.slip).toMatchObject({
    who: "Waiting for Brine Line Marine.",
    // The next pickup does not wait for it.
    action: "Go to the next step",
    small: "They file the proof. Next: Pier 9 Cold Store and Kestrel Freight sign the pickup.",
    does: { show: 2 },
    // The address of the trip, for a carrier that is not looking at it.
    link: { label: "Copy the link for Brine Line Marine", does: { call: expect.any(String) } },
    quiet: null,
  });
  expect(page(shipper.get())).not.toMatch(/You are Brine|File the proof|Seal closed|°C\. /);
  expect(tripWords(carrier.get(), 1).slip).toMatchObject({
    who: "You are Brine Line Marine, the carrier.",
    action: "File the proof",
  });
});

test("a real company is not told that the box has arrived, and signs only when it is there", async () => {
  const { play, pass } = await browser();
  await play.get().press("lock", 1);
  await pass(5);
  await play.get().press("pickup", 1);
  await pass(16);
  const demo = play.get();
  expect(demo.next?.press).toBe("deliver");
  expect(tripWords(demo, 1).title).toBe("The box is at Pier 9 Cold Store.");
  // The ledger says when the box may be signed for. It does not know where a real box is.
  const own = tripWords({ ...demo, me: { ...demo.me, n: 9 } }, 1);
  expect(own.title).not.toContain("The box is at");
  expect(own.lead).toBe("Brine Line Marine has the box. Pier 9 Cold Store can sign for it now.");
  expect(own.slip).toMatchObject({
    action: "Sign for the box",
    small: "Sign only when the box is with you.",
  });
  // The carrier of a real box still sees what its logger reads.
  const carrier = demo.shipment.trips[0]!.carrier!.address;
  const seat = { ...demo.me, n: 9 as const, signer: { ...demo.me.signer, address: carrier } };
  expect(tripWords({ ...demo, me: seat }, 1).box).not.toBeNull();
});

/** The play as it stands, with this company acting and trip 1 changed. */
function seen(
  play: Awaited<ReturnType<typeof browser>>["play"],
  over: Partial<LivePlay> = {},
  change: Partial<Trip> = {},
  privacy = true,
): LivePlay {
  const at = play.get();
  return {
    ...at,
    ...over,
    shipment: {
      ...at.shipment,
      ...(privacy && { privacy: "open" as const }),
      trips: at.shipment.trips.map((t) => (t.position === 1 ? { ...t, ...change } : t)),
    },
  };
}
/** The sample with trip 1 locked and nothing picked up. */
async function locked() {
  const b = await browser();
  await b.play.get().press("lock", 1);
  await b.pass(5);
  const seat = (n: number) => b.world.seats[n]!;
  return { ...b, factory: seat(4), carrier: seat(1) };
}

test("from the giver's press until the box is picked up, the page says to keep it", async () => {
  const { play, factory, carrier } = await locked();
  const made = { link: "https://steed.test/x", until: (START + 500) * 1000 };
  const keep = (me: typeof factory, apart: Apart, over: Partial<LivePlay> = {}) =>
    tripWords(seen(play, { me, ...over }), 1, false, apart).keep;
  expect(keep(factory, {})).toBe(false);
  expect(keep(factory, { busy: "half" })).toBe(true);
  expect(keep(factory, { busy: "finish" })).toBe(true);
  expect(keep(factory, { made })).toBe(true);
  // Its link ran out, and the other company may still hold it.
  expect(keep(factory, { made: { ...made, until: 0 } })).toBe(true);
  // The carrier is not the one who holds the box.
  expect(keep(carrier, { made })).toBe(false);
  // One device signs for both.
  expect(keep(carrier, {}, { busy: "pickup" })).toBe(true);
  expect(tripWords(seen(play, { me: factory }, { status: "moving" }), 1, false, { made }).keep).toBe(
    false,
  );
  const html = renderToStaticMarkup(
    createElement(TripView, {
      play: seen(play, { me: factory }),
      position: 1,
      apart: { made },
      go() {},
    }),
  );
  expect(html).toContain(KEEP_BOX.replaceAll("'", "&#x27;"));
});

test("a carrier reads who signed for a made address, and only once that was checked", async () => {
  const { play, factory, carrier } = await locked();
  const trip = play.get().shipment.trips[0]!;
  const usual = `C${"A".repeat(55)}`;
  const giver = { ...trip.giver!, usual };
  const words = (me: typeof factory, vouched: Apart["vouched"], change: Partial<Trip> = { giver }) =>
    tripWords(seen(play, { me }, change), 1, false, { vouched }).vouched;
  const checked = new Map([[vouchedAs("stop:0", giver), "ok" as const]]);
  const line = beforePickup.ok("CAAA…AAAA", giver.name);
  expect(words(carrier, checked)).toEqual([line]);
  expect(words(carrier, new Map())).toEqual([]);
  for (const said of ["bad", "again", "silent"] as const)
    expect(words(carrier, new Map([[vouchedAs("stop:0", giver), said]]))).toEqual([]);
  // A yes is about every value it was given for.
  for (const other of [{ name: "Another" }, { usual: `C${"B".repeat(55)}` }])
    expect(words(carrier, checked, { giver: { ...giver, ...other } })).toEqual([]);
  expect(words(factory, checked)).toEqual([]);
  expect(words(carrier, checked, { giver, status: "moving" })).toEqual([]);
});

test("a carrier is offered no pickup until each made address was checked, and reads why", async () => {
  const { play, factory, carrier } = await locked();
  const trip = play.get().shipment.trips[0]!;
  const usual = `C${"A".repeat(55)}`;
  const giver = { ...trip.giver!, usual };
  const receiver = { ...trip.receiver!, usual };
  type Said = "ok" | "bad" | "again" | "silent" | null;
  const slip = (from: Said, to: Said = "ok", over: Partial<LivePlay> = {}, me = carrier) =>
    tripWords(seen(play, { me, ...over }, { giver, receiver }), 1, false, {
      vouched: new Map([
        ...(from ? [[vouchedAs("stop:0", giver), from] as const] : []),
        ...(to ? [[vouchedAs("stop:1", receiver), to] as const] : []),
      ]),
    }).slip;
  const pickup = { press: "pickup" as const, position: 1 };
  const none = { action: "", does: null, link: null, quiet: null };
  expect(slip("ok").does).toEqual(pickup);
  const [checking, wait] = beforePickup.checking(giver.name!);
  expect(slip(null)).toMatchObject({ ...none, who: checking, small: wait });
  for (const said of ["bad", "again"] as const) {
    const [who, small] = beforePickup[said](receiver.name!);
    expect(slip("ok", said)).toMatchObject({ ...none, who, small });
    // A no is said at once, also while the other place is not answered, or Stellar is silent about it.
    expect(slip(null, said)).toMatchObject({ who, does: null });
    expect(slip("silent", said)).toMatchObject({ who, does: null });
  }
  const [silent, retry] = beforePickup.silent(giver.name!);
  expect(slip("silent")).toMatchObject({
    who: silent,
    small: retry,
    action: CHECK_AGAIN,
    does: { check: true },
  });
  // On two devices the carrier signs no half, and finishes none.
  const next = { ...play.get().next!, away: [giver] };
  expect(slip("ok", "ok", { next }).does).toEqual({ half: 1 });
  expect(slip("bad", "ok", { next }).does).toBeNull();
  // The giver's own press asks for itself, and its page is as before.
  expect(slip(null, null, {}, factory).does).toEqual(pickup);
});

test("the trip screen asks about each made address of its carrier's pickup, and says what came back", async () => {
  const { play, factory, carrier } = await locked();
  const trip = play.get().shipment.trips[0]!;
  const giver = { ...trip.giver!, usual: `C${"A".repeat(55)}` };
  const screen = (me: typeof factory) => {
    const asked: unknown[] = [];
    const spies = [
      spyOn(types, "usePlay").mockImplementation(() => seen(play, { me }, { giver })),
      spyOn(company, "useVouched").mockImplementation((ref, places) => {
        asked.push(ref, ...places);
        return [new Map([[vouchedAs("stop:0", giver), "bad" as const]]), () => {}] as const;
      }),
      spyOn(navigation, "useRouter").mockImplementation((() => ({ replace() {} })) as never),
      spyOn(frame, "useSay").mockImplementation(() => () => {}),
      spyOn(frame, "useShipHeader").mockImplementation(() => {}),
      spyOn(signIn, "useSignIn").mockImplementation((() => async () => {}) as never),
      spyOn(signIn, "useOwn").mockImplementation(() => null),
    ];
    try {
      const html = renderToStaticMarkup(createElement(TripScreen, { id: "x", position: 1 }));
      return { asked, html };
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  };
  const [who] = beforePickup.bad(giver.name!);
  const own = screen(carrier);
  expect(own.asked).toEqual([play.get().shipment.id, { slot: "stop:0", company: giver }]);
  expect(own.html).toContain(who);
  expect(screen(factory).asked).toEqual([play.get().shipment.id]);
});

test("a company that is the first and the last stop with one address is asked about at the place of each trip", async () => {
  const { play, carrier } = await locked();
  const { shipment } = play.get();
  const { address } = shipment.trips[0]!.receiver!;
  // One company signs for one address at each of its places, so the two are the same up to what was signed.
  const own = (by: string): Company => {
    const [name, usual] = ["Pier Nine", `C${"A".repeat(55)}`];
    const statement = { round: 1, company: usual, name, address, byCompany: by, byAddress: by };
    return { address, name, usual, statement };
  };
  const receiver = own("stop:1");
  const stops = shipment.stops.map((stop) =>
    stop.position < 2 ? { ...stop, company: own(`stop:${stop.position}`) } : stop,
  );
  const at = seen(play, { me: carrier }, { receiver });
  const words = (slot: string) =>
    tripWords({ ...at, shipment: { ...at.shipment, stops } }, 1, false, {
      vouched: new Map([[vouchedAs(slot, receiver), "ok" as const]]),
    });
  expect(words("stop:1").vouched).toEqual([beforePickup.ok("CAAA…AAAA", "Pier Nine")]);
  expect(words("stop:1").slip.does).toEqual({ press: "pickup", position: 1 });
  expect(words("stop:0").slip.does).toBeNull();
});

test("in a private order a carrier without its logger's key is sent to its own link", async () => {
  const { play, carrier } = await locked();
  const logger = (privacy: boolean, key: "other" | "none") =>
    tripWords(
      seen(play, { me: carrier, logger: { ...play.get().logger, keys: { 1: key } } }, {}, privacy),
      1,
    ).logger;
  const shipper = "Alder Vale Medical";
  expect(logger(true, "other")).toBe(LOGGER.wrong(shipper));
  expect(logger(true, "none")).toBe(LOGGER.none("20", shipper));
  expect(logger(false, "other")).toContain("logger link");
  expect(logger(false, "none")).toContain("logger link");
});

test("a private order has no logger link to copy", async () => {
  const { play } = await locked();
  const hand = { seed: "ab".repeat(32), name: "Brine Line Marine", address: "G", here: false };
  const logger = { ...play.get().logger, hand: () => hand };
  expect(tripWords(seen(play, { logger }, {}, false), 1).hand).not.toBeNull();
  expect(tripWords(seen(play, { logger }), 1).hand).toBeNull();
});

test("the amount is said where the passkey that is asked belongs to a made address", async () => {
  const { play, carrier } = await locked();
  const trip = play.get().shipment.trips[0]!;
  const giver = { ...trip.giver!, usual: `C${"A".repeat(55)}` };
  // Its address was checked, so the pickup is offered.
  const apart = { vouched: new Map([[vouchedAs("stop:0", giver), "ok" as const]]) };
  const device = (change: Partial<Trip>) =>
    tripWords(seen(play, { me: carrier }, change), 1, false, apart).device;
  expect(device({})).toBe("");
  expect(device({ giver })).toContain("10");
});
