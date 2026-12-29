import { expect, test } from "bun:test";
import type { Act, Answer, Chain } from "@steed/sdk/waybill-types";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { fakeWorld, playWorld, silence } from "../../lib/ship/fake";
import { type LivePlay, makePlay, type PlayWorld } from "../../lib/ship/play";
import { START } from "../../lib/ship/sample";
import { spoken } from "./desk";
import { TripView, tripWords } from "./trip";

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
  return { world, chain: world.chain, play, pass, carrier: world.seats[1]!.signer.address };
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
    hot: true,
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
    hot: false,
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
    hot: false,
  });
  expect(late.cheat).toBeNull();
  expect(page(play.get())).toContain("Return the 20 XLM");
  // A proof that comes now is refused as late, and nothing moves.
  expect(code(await play.get().press("prove", 1))).not.toBe("ok");
  expect(chain.balance(carrier)).toBe(60n * XLM);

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
  expect(stop.box).toMatchObject({ opened: false, reads: "4.6 °C" });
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
    hot: true,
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
  expect(open.box).toMatchObject({ opened: true, reads: "7.4 °C", word: "Inside the limit" });
  expect(open.slip).toMatchObject({
    action: "Close the box",
    small: "The seal stays broken in the record, even if you close the box now.",
    hot: false,
  });
  expect(markup(play.get())).toMatch(/data-seal="opened"[^>]*>(<[^>]+>)*<\/svg>Seal opened/);
  expect(page(play.get())).toContain("Seal opened, from reading 5. Simulated seal and logger.");
  expect(page(play.get())).not.toContain("Seal closed");
  await pass(2);
  expect(tripWords(play.get(), 1).box).toMatchObject({ reads: "8.3 °C", word: "Too warm", bad: true });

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
