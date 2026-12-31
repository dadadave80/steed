// What a company in an order, or a reader of its shared link, can do to the others with requests that no page sends.
// The first review of private orders did each of these to the real server.
import { expect, test } from "bun:test";
import { readPart, tokenOf } from "@steed/sdk/private";
import type { WaybillTerms } from "@steed/sdk/waybill-types";
import { Keypair } from "@stellar/stellar-sdk";
import { lock } from "../../../apps/web/lib/ship/lock.ts";
import { memoryShelf, type ShelfState } from "../../../apps/web/lib/ship/private/fake-wire.ts";
import {
  between,
  browserOf,
  deskChain,
  deskOf,
  filled,
  nameOf,
  press,
  written,
} from "./private-desk.ts";
import {
  accept,
  EVERYBODY,
  facts,
  fault,
  heldBy,
  invite,
  keptKey,
  REFUSED,
  served,
  started,
  termsFor,
  waybillOf,
  whole,
} from "./private-world.ts";
import { address, pair, sql, world } from "./world.ts";

/** The server as a release opens it. */
const asReleased = () => world();

for (const madeAddresses of [undefined, false])
  test(`a stop cannot name an address that is not its own, so it learns nothing and keeps nobody out (made addresses ${madeAddresses === false ? "off" : "on"})`, async () => {
    await using w = await world({ madeAddresses });
    const side = served(w);
    const { shipper, id } = await written(side);
    const links = await shipper.api.invite(id, [
      { slot: "stop:2", label: "depot" },
      { slot: "stop:0", label: "factory" },
      { slot: "carrier:3", label: "carrier 3" },
    ]);
    const link = (slot: string) => links.find((l) => l.slot === slot)?.token as string;
    const depot = browserOf(side, "depot");
    await depot.api.nameCompany(nameOf("depot"));
    await depot.api.accept(link("stop:2"), "usual");
    const factory = browserOf(side, "factory");
    await factory.api.nameCompany(nameOf("factory"));
    await factory.api.accept(link("stop:0"), "usual");
    // By hand, with the depot's own link: its answer again, and somebody else's address beside it.
    const mine = (await side.wire("depot").get(id)).mine[0];
    const at = { ref: id, slot: "stop:2", round: 1, company: address("depot") };
    const claim = async (signs: string, held?: string) =>
      fault(
        side.wire("depot").accept({
          token: tokenOf(readPart("i2", link("stop:2")) as string),
          reply: mine?.reply as string,
          signs,
          kept: await keptKey({ ref: id } as Parameters<typeof keptKey>[0]),
          held,
        }),
      );
    // One that is in the order, one that is invited and one that has nothing to do with it: the same answer for all.
    for (const who of ["factory", "carrier3", "carrier2b"] as const) {
      const theirs = pair(who);
      for (const held of [
        undefined,
        // Signed by the depot itself, and by a key that it made.
        heldBy(pair("depot"), at, address(who)),
        heldBy(Keypair.random(), at, address(who)),
        // The address did say whose it is: another company's, or this one's at another place, invitation and order.
        heldBy(theirs, { ...at, company: address("hub") }),
        heldBy(theirs, { ...at, slot: "stop:1" }),
        heldBy(theirs, { ...at, round: 2 }),
        heldBy(theirs, { ...at, ref: `p${"0".repeat(32)}` }),
        // What its owner signed for something else.
        Buffer.from(theirs.signMessage(`Steed ${id}`)).toString("base64"),
      ])
        expect([who, held, await claim(address(who), held)]).toEqual([who, held, REFUSED.bad]);
    }
    expect(await claim(Keypair.random().publicKey())).toBe(REFUSED.bad);
    const third = browserOf(side, "carrier3");
    await third.api.nameCompany(nameOf("carrier3"));
    await third.api.accept(link("carrier:3"), "usual");
    expect((await side.wire("carrier3").get(id)).mine).toMatchObject([{ slot: "carrier:3" }]);
    // An address whose key the depot has is taken where made addresses are on, and nowhere else.
    const made = Keypair.random();
    expect(await claim(made.publicKey(), heldBy(made, at))).toBe(
      madeAddresses === false ? REFUSED.bad : "done",
    );
  });

test("a stop that was taken off keeps no company out with the address it had named", async () => {
  await using w = await asReleased();
  const side = served(w);
  const o = await started(side);
  await invite(
    side,
    o,
    EVERYBODY.map(([slot]) => slot),
  );
  // It needs that company's own key for this, and still keeps nobody out.
  await accept(side, o, "stop:2", "depot", { signs: pair("carrier3") });
  await side.wire("shipper").uninvite(o.ref, "stop:2", 1);
  await accept(side, o, "carrier:3", "carrier3");
  // Nobody else can name it for a place of theirs: it may stand on a waybill that the removed stop signed.
  const second = Keypair.random();
  await invite(side, o, ["stop:2"], 2);
  await accept(side, o, "stop:2", "depot", { round: 2, signs: second });
  await side.wire("shipper").uninvite(o.ref, "stop:2", 2);
  expect(await fault(accept(side, o, "stop:1", "hub", { signs: second }))).toBe(REFUSED.bad);
});

test("a reader of a trip's page cannot take its waybill's id away from the shipper", async () => {
  await using w = await asReleased();
  const honest = served(w);
  // An order of the attacker's own, with one company in every place.
  const own = await whole(honest);
  const taken: string[] = [];
  const side = between(honest, "shipper", (wire) => ({
    // The page is out, and the registration is still on its way. The reader is faster.
    async waybill(ref, trip) {
      const { position, attempt, waybillId } = trip;
      const parties = {
        carrier: address("carrier1"),
        giver: address("factory"),
        receiver: address("hub"),
      };
      await wire.waybill(own.ref, { position, attempt, waybillId, ...parties });
      taken.push(waybillId);
      return wire.waybill(ref, trip);
    },
  }));
  const { shipper, id } = await filled(side);
  const ledger = deskChain(side);
  const done = await press(deskOf(shipper, ledger), await shipper.api.get(id));
  expect(new Set(taken).size).toBe(3);
  expect(done).toMatchObject({ answer: { kind: "ok" }, locked: [1, 2, 3] });
  await side.wait(3);
  expect((await shipper.api.get(id)).trips.map((t) => t.status)).toEqual(["open", "open", "open"]);
});

/** One press of another browser. It shares nothing with this page's own presses. */
const yes = async () => true;
/** The same order in two browsers: the second one has a copy of everything that the first one kept. */
async function twice(w: Awaited<ReturnType<typeof world>>) {
  const side = served(w);
  const [state, book] = [
    { shipments: {} } as ShelfState,
    { names: {}, written: {}, taken: {}, named: [] },
  ];
  const one = await filled(side, {
    shipper: browserOf(side, "shipper", { shelf: memoryShelf({}, { state, book }) }),
  });
  const copy = memoryShelf({}, { state: structuredClone(state), book: structuredClone(book) });
  return { side, id: one.id, first: one.shipper, second: browserOf(side, "shipper", { shelf: copy }) };
}
test("two browsers with a copy of one order lock a trip once, however their requests cross", async () => {
  await using w = await asReleased();
  const { side, id, first, second } = await twice(w);
  const ledger = deskChain(side);
  const [a, b] = [deskOf(first, ledger), deskOf(second, ledger)];
  const { send } = ledger.chain;
  let other: Promise<unknown> | undefined;
  const slow = {
    ...a,
    chain: {
      ...ledger.chain,
      // The first browser has registered its waybill, and its transaction is on its way when the second one presses.
      send: async (...given: Parameters<typeof send>) => {
        if (!other) {
          await side.wait(6);
          other = lock(b, id, await second.api.get(id), yes).then(
            (done) => done.answer,
            (error) => error,
          );
          await other;
        }
        return send(...given);
      },
    },
  };
  const done = await press(slow, await first.api.get(id), 1);
  expect(done.locked).toEqual([1]);
  expect(await other).toMatchObject({ code: "OPERATION_PENDING" });
  expect(ledger.sent).toHaveLength(1);
  await side.wait(3);
  const states = async (browser: typeof first) => (await browser.api.get(id)).trips.map((t) => t.status);
  expect(await states(first)).toEqual(["open", "planned", "planned"]);
  // The next press of the second browser finds that lock, takes it over and goes on with the trip after it.
  const next = await lock(b, id, await second.api.get(id), yes);
  expect(next).toMatchObject({ answer: { kind: "ok" }, locked: [2], already: [1] });
  await side.wait(3);
  expect(await states(second)).toEqual(["open", "open", "planned"]);
  expect(ledger.sent).toHaveLength(2);
});
test("a lock looks at the ledger once more before it signs, also when the server lets both browsers through", async () => {
  await using w = await asReleased();
  const { side, id, first, second } = await twice(w);
  const ledger = deskChain(side);
  // The server forgot the first browser's registration, or its ten minutes are over.
  let late: WaybillTerms | undefined;
  const lost = {
    ...deskOf(second, ledger),
    api: {
      ...second.api,
      async link(...given: Parameters<typeof second.api.link>) {
        const answer = await second.api.link(...given);
        if (!late) {
          await w.query(sql`DELETE FROM steed_private_trip WHERE scope = ${w.scope}`);
          await side.wait(6);
          await lock(deskOf(first, ledger), id, await first.api.get(id), yes);
          late = ledger.sent[0];
        }
        return answer;
      },
    },
  };
  const done = await press(lost, await second.api.get(id), 1);
  expect(late).toBeDefined();
  expect(done).toMatchObject({ answer: { kind: "unmatched", with: "ledger" }, locked: [] });
  expect(ledger.sent).toEqual([late as WaybillTerms]);
});

test("every question to Stellar itself is counted, also when the request changes nothing", async () => {
  await using w = await asReleased();
  const side = served(w);
  const o = await whole(side);
  const s = side.wire("shipper");
  const at = { position: 1, attempt: 0 };
  await s.waybill(o.ref, waybillOf(side, at, termsFor(side, o, at)));
  let asked = 0;
  const { source } = w.chain;
  const ask = source.getLedgerEntries;
  source.getLedgerEntries = (...keys) => {
    asked++;
    return ask(...keys);
  };
  const spent = async () => {
    const [row] = await w.query<{ spent: number }>(sql`SELECT spent FROM steed_ship_limit
      WHERE scope = ${w.scope} AND bucket = ${`look|${address("shipper")}`}`);
    return Number(row?.spent ?? 0);
  };
  // There is no such invitation, so there is nothing to ask about.
  for (let n = 0; n < 30; n++) await s.uninvite(o.ref, "carrier:1", 9);
  expect([asked, await spent()]).toEqual([0, 0]);
  // A place that a waybill names stays. Each of these asks, and each one counts.
  for (let n = 0; n < 5; n++) expect(await fault(s.uninvite(o.ref, "stop:1", 1))).toBe(REFUSED.already);
  expect([asked, await spent()]).toEqual([5, 5]);
  await w.query(sql`UPDATE steed_ship_limit SET spent = 400
    WHERE scope = ${w.scope} AND bucket = ${`look|${address("shipper")}`}`);
  expect(await fault(s.uninvite(o.ref, "stop:1", 1))).toBe(REFUSED.full);
  expect(asked).toBe(5);
  // Reading goes on. It shares its answers for three seconds, so it needs no counter.
  expect((await facts(side, o)).trips).toHaveLength(1);
});
