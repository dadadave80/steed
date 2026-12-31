import { expect, test } from "bun:test";
import type { Answer } from "@steed/sdk/waybill-types";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { fakeWorld, playWorld } from "../../lib/ship/fake";
import { makePlay, type PlayWorld } from "../../lib/ship/play";
import { START } from "../../lib/ship/sample";
import { Cheat, type CheatWords, cheatWords } from "./cheat";
import { TripView, tripWords } from "./trip";

const XLM = 10_000_000n;
const code = (answer: Answer<unknown>) => (answer.kind === "refused" ? answer.code : answer.kind);
/** Trip 1, signed for 20 seconds after its pickup. open: the second the carrier opens the box at, or null. */
async function signedFor(
  open: number | null,
  over: (world: PlayWorld) => Partial<PlayWorld> = () => ({}),
) {
  let now = START;
  const world = await fakeWorld(() => now);
  const base = playWorld(world);
  const play = makePlay({ ...base, ...over(base) }, world.id);
  await play.ready;
  const pass = async (seconds: number) => {
    now += seconds;
    await play.refresh();
  };
  await play.get().press("lock", 1);
  await pass(5);
  await play.get().press("pickup", 1);
  if (open !== null) {
    await pass(open);
    await play.get().press("openBox", 1);
  }
  await pass(20 - (open ?? 0));
  await play.get().press("deliver", 1);
  return { world, chain: world.chain, play, carrier: world.seats[1]!.signer.address };
}
const lamps = (failing: number) => Array.from({ length: 16 }, (_, n) => n >= 16 - failing);
const words = (failing: number, opened = true) =>
  cheatWords({
    position: 1,
    opened,
    lamps: lamps(failing),
    bonus: 20n * XLM,
    lies: [],
    busy: null,
    sending: [],
  });
const text = (markup: string) =>
  markup
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/\s+/g, " ");

test("the_cheat_line_counts_every_failed_reading", async () => {
  expect(words(13).lede).toBe(
    "The seal broke, and 13 of the 16 readings fail the check. The contract does not know that yet. You want the last 20 XLM anyway.",
  );
  expect(words(1).lede).toBe(
    "The seal broke, and 1 of the 16 readings fails the check. The contract does not know that yet. You want the last 20 XLM anyway.",
  );
  expect(words(16).lede).toStartWith("The seal broke, and 16 of the 16 readings fail the check.");

  // A box opened for the last seconds only: no reading leaves 2 to 8 °C, and every reading after it still fails.
  const { play } = await signedFor(18);
  const box = play.get().boxes[1]!;
  expect(box.slots.every((slot) => slot.centi >= 200 && slot.centi <= 800)).toBe(true);
  expect([box.opened, box.failing, box.openedFrom]).toEqual([true, 2, 15]);
  const cheat = tripWords(play.get(), 1).cheat;
  expect(cheat?.lede).toBe(
    "The seal broke, and 2 of the 16 readings fail the check. The contract does not know that yet. You want the last 20 XLM anyway.",
  );
  // A lamp is orange for every reading that fails, and for no other.
  expect(cheat?.lamps).toEqual(lamps(2));
  const markup = renderToStaticMarkup(
    createElement(TripView, { play: play.get(), position: 1, go() {} }),
  );
  expect(markup.match(/data-bad="true"/g)?.length).toBe(2);
  expect(text(markup)).toContain("The 16 signed readings. Seal opened.");
});

test("the button, both headlines and both lies use the seal's words", () => {
  const opened = words(13);
  expect(opened.title).toBe("You opened the box on trip 1. Now say you didn't.");
  expect(opened.moves.map((move) => [move.name, move.how])).toEqual([
    [
      "Change the answer",
      "Take the real proof, cross out “opened or out of range” and write “sealed and cold”.",
    ],
    [
      "Swap the readings",
      "Invent 16 cold readings with the seal closed, and make a real proof of those.",
    ],
  ]);
  const shut = words(0, false);
  expect(shut.title).toBe("The box stayed shut on trip 1. Now say it didn't.");
  expect(shut.lede).toBe(
    "The seal held, and all 16 readings are in range. The contract does not know that yet. You want your last 20 XLM back.",
  );
  expect(shut.moves.map((move) => move.how)).toEqual([
    "Take the real proof, cross out “sealed and cold” and write “opened or out of range”.",
    "Invent 16 readings with the seal opened, and make a real proof of those.",
  ]);
  expect(shut.lamps.some(Boolean)).toBe(false);
  // Before any answer there is no stamp and no reason.
  const page = text(renderToStaticMarkup(createElement(Cheat, { words: opened })));
  expect(page).not.toMatch(/refused|error 307|is all the contract says/i);
  expect(page).toContain("sealed and cold");
});

test("a lie that is asked, refused and recorded says each of those and no more", () => {
  const at = (
    lies: { press: "changeAnswer" | "swapReadings"; hash: string; ended?: "silent" | "no" }[],
    busy = null as null | "swapReadings",
    sending: ("changeAnswer" | "swapReadings")[] = [],
  ) => cheatWords({ position: 2, opened: true, lamps: lamps(3), bonus: 30n * XLM, lies, busy, sending });
  expect(at([]).title).toBe("You opened the box on trip 2. Now say you didn't.");
  expect(at([]).lede).toEndWith("You want the last 30 XLM anyway.");
  // Only a page that is sending says so. After a reload in the middle it says what it does not know.
  const unknown = at([{ press: "changeAnswer", hash: "" }]).moves[0]!.ledger;
  expect(unknown).toBe("This page does not know if it is on the public ledger.");
  // "No answer" is said only when Stellar gave none.
  expect(at([{ press: "changeAnswer", hash: "", ended: "silent" }]).moves[0]!.ledger).toBe(
    "Stellar gave no answer about the public ledger.",
  );
  // A recording that failed for sure, or that the contract answered with another error, is not on the ledger.
  const not = at([{ press: "changeAnswer", hash: "", ended: "no" }]).moves[0]!.ledger;
  expect(not).toBe("This lie was not recorded on the public ledger.");
  for (const line of [unknown, not]) expect(line).not.toMatch(/no answer|refused/i);
  const sending = at([{ press: "changeAnswer", hash: "" }], null, ["changeAnswer"]).moves[0]!;
  expect([sending.stamped, sending.sent, sending.why, sending.ledger]).toEqual([
    true,
    "You sent the real record, the real proof and a changed answer.",
    "A proof only fits the answer it was made for.",
    "Sending the same lie to the public ledger.",
  ]);
  const both = at([
    { press: "changeAnswer", hash: "ab".repeat(32) },
    { press: "swapReadings", hash: "cd".repeat(32) },
  ]);
  expect(both.moves[1]).toMatchObject({
    stamped: true,
    sent: "You sent the real record with a proof of 16 invented readings.",
    why: "That proof is real, but the logger never signed those readings.",
    ledger: "It failed on the public ledger too, in transaction cdcdcdcd.",
  });
  // Each lie that failed there has its own way to it. A lie that is not there has none.
  const links = (words: CheatWords) =>
    renderToStaticMarkup(createElement(Cheat, { words })).match(/tx\/[0-9a-f]{64}/g);
  expect(links(both)).toEqual([`tx/${"ab".repeat(32)}`, `tx/${"cd".repeat(32)}`]);
  expect(links(at([{ press: "changeAnswer", hash: "" }]))).toBeNull();
  expect(both.note).toBe(
    "“Proof” is all the contract says. The ledger shows only that the call failed. The reasons here are ours.",
  );
  expect(at([]).note).toBeNull();
  expect(at([], "swapReadings").moves.map((move) => move.asking)).toEqual([false, true]);
});

test("swap the readings invents 16 cold readings with the seal closed, and the contract refuses the proof", async () => {
  const forged: boolean[] = [];
  const { play, chain } = await signedFor(4, ({ logger }) => ({
    logger: {
      ...logger,
      forge(trace, cold) {
        forged.push(cold);
        return logger.forge(trace, cold);
      },
    },
  }));
  expect(code(await play.get().press("swapReadings", 1))).toBe(307);
  // The opened box's liar asks for a proof that says sealed and cold.
  expect(forged).toEqual([true]);
  const sent = chain.sent.at(-1);
  expect(sent?.kind === "prove" && sent.cold).toBe(true);
  expect(play.get().shipment.trips[0]!.status).toBe("delivered");
  expect(chain.held()).toBe(175n * XLM);
});

test("a_real_carrier_is_asked_for_its_proof_and_never_for_a_lie", async () => {
  // The same trip, by companies that are not the demo's.
  const real = (world: PlayWorld) => ({
    seats: world.seats.map((seat) => ({ ...seat, name: `${seat.name} Ltd` })),
  });
  for (const open of [null, 5]) {
    const { play, chain, carrier } = await signedFor(open, real);
    const now = tripWords(play.get(), 1);
    expect(now.cheat).toBeNull();
    expect(now.slip).toMatchObject({
      who: "You are Brine Line Marine, the carrier.",
      action: "File the proof",
      does: { press: "prove", position: 1 },
      link: null,
      quiet: open === null ? null : { label: "or say nothing" },
    });
    expect(play.get().next).toEqual({ press: "prove", position: 1, seat: 2 });
    // Not even a note of the demo's puts the lie on the slip.
    play.get().cheatOn(1);
    expect(play.get().next?.press).toBe("prove");
    expect(code(await play.get().press("prove", 1))).toBe("ok");
    expect(chain.balance(carrier)).toBe((open === null ? 80n : 60n) * XLM);
  }
});

test("a box left shut earns all 80, and the shipper's two lies are refused first", async () => {
  const { play, chain, carrier } = await signedFor(null);
  const start = tripWords(play.get(), 1);
  expect(start.cheat?.title).toBe("The box stayed shut on trip 1. Now say it didn't.");
  expect(start.slip.who).toBe("You are Alder Vale Medical, the shipper.");
  expect(start.cheat?.lamps.some(Boolean)).toBe(false);
  expect(code(await play.get().press("changeAnswer", 1))).toBe(307);
  expect(code(await play.get().press("swapReadings", 1))).toBe(307);
  expect(chain.balance(carrier)).toBe(60n * XLM);
  expect(tripWords(play.get(), 1).slip).toMatchObject({
    action: "Settle with the real proof",
    small: "It pays 20 XLM to the carrier.",
  });
  expect(code(await play.get().press("prove", 1))).toBe("ok");
  expect([play.get().shipment.trips[0]!.status, chain.balance(carrier)]).toEqual(["cold", 80n * XLM]);
  const end = tripWords(play.get(), 1);
  expect(end.title).toBe("Brine Line Marine earned all 80.");
  expect(end.lead).toBe(
    "The contract never saw the seal or a temperature. It saw a proof that all 16 readings had the seal closed and were inside 2 to 8\u00a0°C.",
  );
  const markup = renderToStaticMarkup(
    createElement(TripView, { play: play.get(), position: 1, go() {} }),
  );
  expect(text(markup)).toContain("Proven sealed and cold");
});
