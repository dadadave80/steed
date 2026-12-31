// What the server promises about private orders, as cases that ask through the browser's own interface. A stand-in for
// the server has to pass every one of them with the same answers and the same faults.
import { expect } from "bun:test";
import { seatSecret, tokenDigest, tokenOf } from "@steed/sdk/private";
import type { OrderFacts } from "@steed/sdk/private-wire";
import { Keypair } from "@stellar/stellar-sdk";
import {
  accept,
  DAY,
  EVERYBODY,
  facts,
  fault,
  invitation,
  invite,
  keptKey,
  lock,
  locked,
  newOrder,
  type Order,
  REFUSED,
  random,
  report,
  type Side,
  started,
  taking,
  termsFor,
  waybillOf,
  whole,
} from "./private-world.ts";
import { address, pair } from "./world.ts";

const seatIn = (f: OrderFacts, slot: string, round = 1) =>
  f.seats?.find((s) => s.slot === slot && s.round === round);
const tryIn = (f: OrderFacts, position: number, attempt = 0) =>
  f.trips.find((t) => t.position === position && t.attempt === attempt);
/** What a change must leave alone, however often it is refused. */
const still = (f: OrderFacts): OrderFacts => ({
  ...f,
  ledger: { ledger: null, at: null, stale: false, reason: null },
});
const link = (o: Order, slot: string, round = 1) => tokenOf(seatSecret(o.root, slot, round));

export const cases: [string, (side: Side) => Promise<void>][] = [
  [
    "an order is made once, belongs to its shipper and keeps the key it was made with",
    async (side) => {
      const o = newOrder();
      const order = { ref: o.ref, read: tokenDigest(o.key) };
      const first = await side.wire("shipper").create(order);
      expect(first).toEqual({
        me: address("shipper"),
        ref: o.ref,
        role: "shipper",
        shipper: address("shipper"),
        revision: 0,
        trips: [],
        ledger: { ledger: null, at: null, stale: false, reason: null },
        createdAt: side.now(),
        updatedAt: side.now(),
        expiresAt: side.now() + 7 * DAY,
        mine: [],
        reports: [],
        seats: [],
        fullRevision: 0,
      });
      expect(await side.wire("shipper").create(order)).toEqual(first);
      expect(await fault(side.wire("shipper").create({ ...order, read: random() }))).toBe(REFUSED.other);
      expect(await fault(side.wire("hub").create(order))).toBe(REFUSED.none);
      expect(await fault(side.wire("hub").create({ ...order, read: random() }))).toBe(REFUSED.none);
      // The key of one order never opens two.
      const twin = newOrder();
      expect(await fault(side.wire("shipper").create({ ref: twin.ref, read: order.read }))).toBe(
        REFUSED.none,
      );
      expect(await fault(facts(side, twin))).toBe(REFUSED.none);
    },
  ],
  [
    "an invitation shows its page to whoever has the link, and only until it is accepted or late",
    async (side) => {
      const o = await started(side);
      const sent = await invitation(o, "stop:1");
      expect(await side.wire("shipper").invite(o.ref, [sent])).toEqual([
        { slot: "stop:1", expiresAt: side.now() + 72 * 3600 },
      ]);
      expect(await side.reader.invite(link(o, "stop:1"))).toEqual({
        accepted: false,
        ref: o.ref,
        slot: "stop:1",
        round: 1,
        shipper: address("shipper"),
        box: sent.box,
        expiresAt: side.now() + 72 * 3600,
      });
      expect(await fault(side.reader.invite(link(o, "stop:2")))).toBe(REFUSED.none);
      expect(await fault(side.reader.invite("none"))).toBe(REFUSED.none);
      // It opens nothing for a signed-in company until that company accepts.
      expect(await fault(side.wire("hub").open(link(o, "stop:1")))).toBe(REFUSED.none);
      await accept(side, o, "stop:1", "hub");
      expect(await side.reader.invite(link(o, "stop:1"))).toEqual({ accepted: true });
      expect(await fault(accept(side, o, "stop:1", "depot"))).toBe(REFUSED.none);
    },
  ],
  [
    "an invitation runs out after 72 hours, to the second",
    async (side) => {
      const o = await started(side);
      await invite(side, o, ["stop:0", "stop:1"]);
      await side.wait(72 * 3600 - 1);
      await accept(side, o, "stop:0", "factory");
      await side.wait(1);
      expect(await fault(side.reader.invite(link(o, "stop:1")))).toBe(REFUSED.late);
      expect(await fault(accept(side, o, "stop:1", "hub"))).toBe(REFUSED.late);
      expect(seatIn(await facts(side, o), "stop:1")?.company).toBeNull();
      // Whoever accepted in time may answer anew, and its link goes on opening its place.
      await accept(side, o, "stop:0", "factory");
      expect((await side.wire("factory").open(link(o, "stop:0"))).ref).toBe(o.ref);
      expect(await side.reader.invite(link(o, "stop:0"))).toEqual({ accepted: true });
    },
  ],
  [
    "a place takes a new invitation only while nobody holds it, and the older link stops working",
    async (side) => {
      const o = await started(side);
      const first = await invitation(o, "stop:1");
      const { expiresAt } = (await side.wire("shipper").invite(o.ref, [first]))[0] ?? {};
      await side.wait(60);
      const before = still(await facts(side, o));
      // The same invitation again is a repeated request. It does not begin its three days anew.
      expect(await side.wire("shipper").invite(o.ref, [first])).toEqual([
        { slot: "stop:1", expiresAt: expiresAt ?? 0 },
      ]);
      expect(still(await facts(side, o))).toEqual(before);
      // The same round with another link, and one round back.
      const other = { ...first, digest: random() };
      expect(await fault(side.wire("shipper").invite(o.ref, [other]))).toBe(REFUSED.bad);
      await invite(side, o, ["stop:1"], 3);
      expect(await fault(invite(side, o, ["stop:1"], 2))).toBe(REFUSED.bad);
      expect(await fault(side.reader.invite(link(o, "stop:1")))).toBe(REFUSED.none);
      expect(await fault(accept(side, o, "stop:1", "hub"))).toBe(REFUSED.none);
      await accept(side, o, "stop:1", "hub", { round: 3 });
      expect(await fault(invite(side, o, ["stop:1"], 4))).toBe(REFUSED.already);
      const seats = (await facts(side, o)).seats?.map((s) => [s.round, s.company, s.removedAt !== null]);
      expect(seats).toEqual([
        [1, null, true],
        [3, address("hub"), false],
      ]);
      // One link opens one place, in this order and in any other.
      const again = { ...(await invitation(o, "stop:2")), digest: first.digest };
      expect(await fault(side.wire("shipper").invite(o.ref, [again]))).toBe(REFUSED.bad);
      const elsewhere = await started(side);
      expect(await fault(side.wire("shipper").invite(elsewhere.ref, [again]))).toBe(REFUSED.bad);
    },
  ],
  [
    "invitations are sent all or not at all",
    async (side) => {
      const o = await started(side);
      await invite(side, o, ["stop:1"]);
      await accept(side, o, "stop:1", "hub");
      const before = still(await facts(side, o));
      expect(
        await fault(
          side
            .wire("shipper")
            .invite(o.ref, [await invitation(o, "stop:0"), await invitation(o, "stop:1", 2)]),
        ),
      ).toBe(REFUSED.already);
      expect(still(await facts(side, o))).toEqual(before);
      const twice = [await invitation(o, "stop:0"), await invitation(o, "stop:0", 2)];
      expect(await fault(side.wire("shipper").invite(o.ref, twice))).toBe(REFUSED.bad);
      expect(await fault(side.wire("shipper").invite(o.ref, []))).toBe(REFUSED.bad);
    },
  ],
  [
    "the company that accepted gets its own place back, word for word, and a second answer replaces the first",
    async (side) => {
      const o = await started(side);
      const sent = await invitation(o, "stop:1");
      await side.wire("shipper").invite(o.ref, [sent]);
      const made = Keypair.random();
      const answer = await taking(o, "stop:1", { signs: made, by: address("hub") });
      const { seat } = await side.wire("hub").accept(answer);
      expect(seat).toEqual({
        slot: "stop:1",
        round: 1,
        signs: made.publicKey(),
        page: sent.box,
        pageRevision: 1,
        reply: answer.reply,
        kept: answer.kept ?? null,
        acceptedAt: side.now(),
      });
      // A repeated request changes nothing.
      const before = still(await facts(side, o));
      expect((await side.wire("hub").accept(answer)).seat).toEqual(seat);
      expect(still(await facts(side, o))).toEqual(before);
      // Signing for the address again. It is newer than every other answer, so the shipper's next question finds it.
      const reply = await locked(`reply|${o.ref}|stop:1|1`);
      const anew = (await side.wire("hub").accept({ ...answer, reply })).seat;
      expect(anew).toEqual({ ...seat, reply, acceptedAt: side.now() + 1 });
      const news = await side.wire("shipper").get(o.ref, anew.acceptedAt);
      expect(seatIn(news, "stop:1")?.reply).toBe(reply);
      // The address has said whose it is, so signing again needs no word of its key.
      const { held: _, ...later } = { ...answer, reply: await locked(`reply|${o.ref}|stop:1|1`) };
      expect((await side.wire("hub").accept(later)).seat).toMatchObject({ signs: made.publicKey() });
      const nothing = await side.wire("shipper").get(o.ref, anew.acceptedAt + 2);
      expect(seatIn(nothing, "stop:1")?.reply).toBeNull();
      expect(seatIn(nothing, "stop:1")?.signs).toBe(made.publicKey());
      // Back to the usual address, while no waybill names the other one.
      const usual = await side.wire("hub").accept({ token: answer.token, reply });
      expect([usual.seat.signs, usual.seat.kept]).toEqual([null, null]);
      expect((await side.wire("hub").open(answer.token)).seat).toEqual(usual.seat);
    },
  ],
  [
    "every answer to an invitation is newer than the one before it, also within one second",
    async (side) => {
      const o = await whole(side);
      const at = (await facts(side, o)).seats?.map((s) => s.acceptedAt ?? 0) ?? [];
      expect(new Set(at).size).toBe(EVERYBODY.length);
      expect(Math.max(...at)).toBe(side.now() + EVERYBODY.length - 1);
    },
  ],
  [
    "one company keeps to one address and never carries, sends and receives the same trip",
    async (side) => {
      const o = await started(side);
      await invite(side, o, [
        ...["stop:0", "stop:1", "stop:2", "stop:3"],
        ...["carrier:1", "carrier:2", "carrier:3", "carrier:5"],
      ]);
      const [mine, twin] = [Keypair.random(), Keypair.random()];
      await accept(side, o, "stop:1", "hub", { signs: mine });
      const no = async (slot: string, who: "shipper" | "hub" | "depot" | "carrier1", signs?: Keypair) =>
        expect([slot, who, await fault(accept(side, o, slot, who, { signs }))]).toEqual([
          slot,
          who,
          REFUSED.bad,
        ]);
      // The same company at another stop: with the same made address only.
      await no("stop:2", "hub");
      await no("stop:2", "hub", twin);
      // Another company with that address, and a company's own address as a made one.
      await no("stop:2", "depot", mine);
      await no("stop:2", "depot", pair("depot"));
      await no("stop:2", "depot", pair("hub"));
      await no("stop:2", "depot", pair("shipper"));
      // The shipper always signs as itself, and so does a carrier.
      await no("stop:2", "shipper", twin);
      await no("carrier:1", "carrier1", twin);
      // Next to its own stop, and anywhere once it has a made address.
      await no("carrier:1", "hub");
      await no("carrier:2", "hub");
      await no("carrier:5", "hub");
      await no("carrier:1", "shipper");
      await accept(side, o, "stop:2", "hub", { signs: mine });
      await accept(side, o, "carrier:1", "carrier1");
      await no("stop:0", "carrier1");
      await no("stop:3", "carrier1", twin);
      // A shipper that is a stop, and a carrier at a stop far from its trip, use their usual address.
      await accept(side, o, "stop:0", "shipper");
      await accept(side, o, "stop:3", "carrier1");
      await no("carrier:3", "carrier1");
      const second = await started(side);
      await invite(side, second, ["stop:1", "carrier:1", "carrier:2", "carrier:3"]);
      await accept(side, second, "stop:1", "depot");
      for (const slot of ["carrier:1", "carrier:2"])
        expect([slot, await fault(accept(side, second, slot, "depot"))]).toEqual([slot, REFUSED.bad]);
      await accept(side, second, "carrier:3", "depot");
      // The other way round: a carrier at the stop where its trip starts, and at the one where it ends.
      const third = await started(side);
      await invite(side, third, ["carrier:2", "stop:1", "stop:2", "stop:3"]);
      await accept(side, third, "carrier:2", "depot");
      for (const slot of ["stop:1", "stop:2"])
        expect([slot, await fault(accept(side, third, slot, "depot"))]).toEqual([slot, REFUSED.bad]);
      await accept(side, third, "stop:3", "depot");
      // The answer a company gave first is no reason against its second one.
      await accept(side, o, "stop:3", "carrier1");
    },
  ],
  [
    "a made address and its locked key come together, and only in their exact shape",
    async (side) => {
      const o = await started(side);
      await invite(side, o, ["stop:1"]);
      const made = Keypair.random();
      const whole = await taking(o, "stop:1", { signs: made, by: address("hub") });
      const { signs, kept = "", held = "", ...plain } = whole;
      const change = (edit: object) => JSON.stringify({ ...JSON.parse(kept), ...edit });
      for (const wrong of [
        { ...plain, signs },
        { ...plain, kept },
        { ...plain, held },
        { ...plain, signs, held },
        { ...plain, kept, held },
        { ...plain, signs, kept },
        { ...whole, held: ` ${held}` },
        { ...whole, held: held.slice(0, -2) },
        { ...whole, signs: "CCHE6UQZ24HFSLAEAYQRMA443DEI3HPB6757HGCXQLD4T7CWFLKDAFGJ" },
        { ...whole, kept: "{" },
        { ...whole, kept: ` ${kept}` },
        { ...whole, kept: change({ extra: 1 }) },
        { ...whole, kept: change({ mark: "0011" }) },
        { ...whole, kept: change({ credentialId: "" }) },
        { ...whole, kept: change({ credentialId: "a".repeat(256) }) },
        { ...whole, kept: change({ box: await locked(`seat|${o.ref}|stop:1|1`, 2) }) },
      ])
        expect(await fault(side.wire("hub").accept(wrong))).toBe(REFUSED.bad);
      const named = change({ credentialId: "a".repeat(255) });
      expect((await side.wire("hub").accept({ ...whole, kept: named })).seat.kept).toBe(named);
    },
  ],
  [
    "a removed company reads nothing more, and its place can be given away",
    async (side) => {
      const o = await whole(side);
      const s = side.wire("shipper");
      await s.uninvite(o.ref, "carrier:2", 1);
      const gone = seatIn(await facts(side, o), "carrier:2");
      expect([gone?.company, gone?.removedAt]).toEqual([address("carrier2"), side.now()]);
      expect(await fault(facts(side, o, "carrier2"))).toBe(REFUSED.none);
      expect((await side.wire("carrier2").list()).orders).toEqual([]);
      const token = o.token("carrier:2");
      expect(await fault(side.wire("carrier2").open(token))).toBe(REFUSED.none);
      expect(await fault(accept(side, o, "carrier:2", "carrier2"))).toBe(REFUSED.none);
      expect(await fault(side.reader.invite(token))).toBe(REFUSED.none);
      // Again, and a place that never was.
      const before = still(await facts(side, o));
      await s.uninvite(o.ref, "carrier:2", 1);
      await s.uninvite(o.ref, "carrier:5", 1);
      expect(still(await facts(side, o))).toEqual(before);
      await invite(side, o, ["carrier:2"], 2);
      await accept(side, o, "carrier:2", "carrier2b", { round: 2 });
    },
  ],
  [
    "a place that a waybill names stays, and so do the first and the last stop",
    async (side) => {
      const o = await whole(side, ["stop:1"]);
      const s = side.wire("shipper");
      const id = await lock(side, o, { position: 2, attempt: 0 });
      await side.wait(3);
      const before = still(await facts(side, o));
      for (const slot of ["stop:0", "stop:1", "stop:2", "stop:3", "carrier:2"])
        expect([slot, await fault(s.uninvite(o.ref, slot, 1))]).toEqual([slot, REFUSED.already]);
      expect(still(await facts(side, o))).toEqual(before);
      side.chain.answer("down");
      expect(await fault(s.uninvite(o.ref, "carrier:1", 1))).toBe(REFUSED.silent);
      side.chain.answer("up");
      await s.uninvite(o.ref, "carrier:1", 1);
      // After a refund the trip lets go of its companies, but not of the two ends.
      side.chain.set(id, { state: "refunded", closed: side.now() });
      await s.uninvite(o.ref, "carrier:2", 1);
      await s.uninvite(o.ref, "stop:1", 1);
      for (const slot of ["stop:0", "stop:3"])
        expect(await fault(s.uninvite(o.ref, slot, 1))).toBe(REFUSED.already);
    },
  ],
  [
    "after a refund another carrier may come, and the old one goes on reading its own try alone",
    async (side) => {
      const o = await whole(side);
      const s = side.wire("shipper");
      const id = await lock(side, o, { position: 2, attempt: 0 });
      expect(await fault(invite(side, o, ["carrier:2"], 2))).toBe(REFUSED.already);
      // Nobody has read this order since the refund. The invitation looks for itself.
      side.chain.set(id, { state: "refunded", closed: side.now() });
      await side.wait(3);
      await invite(side, o, ["carrier:2"], 2);
      await accept(side, o, "carrier:2", "carrier2b", { round: 2 });
      await lock(side, o, { position: 2, attempt: 1 });
      const [past, now] = [await facts(side, o, "carrier2"), await facts(side, o, "carrier2b")];
      expect(past.trips.map((t) => [t.attempt, t.carrier])).toEqual([[0, address("carrier2")]]);
      expect(now.trips.map((t) => [t.attempt, t.carrier])).toEqual([[1, address("carrier2b")]]);
      expect(JSON.stringify(past)).not.toContain(address("carrier2b"));
      expect(JSON.stringify(now)).not.toContain(address("carrier2"));
      // The first one is on no try that counts, so it can go too. The second one is.
      expect(await fault(s.uninvite(o.ref, "carrier:2", 2))).toBe(REFUSED.already);
      await s.uninvite(o.ref, "carrier:2", 1);
      expect(await fault(facts(side, o, "carrier2"))).toBe(REFUSED.none);
    },
  ],
  [
    "pages only go forward, all or none, and a page for a place that is gone is passed over",
    async (side) => {
      const o = await started(side);
      const s = side.wire("shipper");
      await invite(side, o, ["stop:0", "stop:1"]);
      await accept(side, o, "stop:1", "hub");
      const page = async (slot: string, revision: number, round = 1) => ({
        slot,
        round,
        revision,
        box: await locked(`seat|${o.ref}|${slot}|${round}`, 2),
      });
      const full = { revision: 3, box: await locked(`full|${o.ref}`, 3) };
      const two = await page("stop:1", 3);
      expect(await fault(side.reader.full(tokenOf(o.key)))).toBe(REFUSED.none);
      await s.pages(o.ref, { full, seats: [two] });
      expect((await side.reader.full(tokenOf(o.key))).box).toBe(full.box);
      expect((await side.wire("hub").open(o.token("stop:1"))).seat).toMatchObject({
        page: two.box,
        pageRevision: 3,
      });
      const before = still(await facts(side, o));
      expect([before.fullRevision, seatIn(before, "stop:1")?.pageRevision]).toEqual([3, 3]);
      // The same again is a repeated request.
      await s.pages(o.ref, { full, seats: [two] });
      expect(still(await facts(side, o))).toEqual(before);
      // An older one, and another text under the same number. The page beside it is not written either.
      for (const stale of [
        { full: { ...full, revision: 2 }, seats: [await page("stop:0", 9)] },
        { full: { ...full, box: await locked(`full|${o.ref}`) }, seats: [await page("stop:0", 9)] },
        { seats: [await page("stop:0", 9), await page("stop:1", 3)] },
        { seats: [await page("stop:0", 9), await page("stop:1", 2)] },
      ])
        expect(await fault(s.pages(o.ref, stale))).toBe(REFUSED.stale);
      expect(still(await facts(side, o))).toEqual(before);
      await s.uninvite(o.ref, "stop:1", 1);
      await s.pages(o.ref, {
        seats: [await page("stop:1", 9), await page("stop:4", 9), await page("stop:0", 4)],
      });
      const after = await facts(side, o);
      expect(after.seats?.map((x) => [x.slot, x.pageRevision])).toEqual([
        ["stop:0", 4],
        ["stop:1", 3],
      ]);
      expect(await fault(s.pages(o.ref, {}))).toBe(REFUSED.bad);
      expect(await fault(s.pages(o.ref, { seats: [] }))).toBe(REFUSED.bad);
      expect(
        await fault(s.pages(o.ref, { seats: [await page("stop:0", 5), await page("stop:0", 6)] })),
      ).toBe(REFUSED.bad);
    },
  ],
  [
    "a waybill is registered once, and may be another one only while the ledger does not have the first",
    async (side) => {
      const o = await whole(side);
      const s = side.wire("shipper");
      const at = { position: 1, attempt: 0 };
      const terms = termsFor(side, o, at);
      const first = waybillOf(side, at, terms);
      const facts1 = await s.waybill(o.ref, first);
      expect(facts1.trips).toEqual([
        {
          ...first,
          registeredAt: side.now(),
          state: null,
          terms: null,
          logger: null,
          pickedAt: null,
          deliveredAt: null,
          closedAt: null,
          root: null,
          seenLedger: null,
          seenAt: null,
        },
      ]);
      expect(still(await s.waybill(o.ref, first))).toEqual(still(facts1));
      const second = waybillOf(side, at, { ...terms, bonus: "1" });
      side.chain.answer("down");
      // Without Stellar nobody can say whether the first one landed.
      expect(await fault(s.waybill(o.ref, second))).toBe(REFUSED.silent);
      expect(await fault(s.forgetWaybill(o.ref, at))).toBe(REFUSED.silent);
      side.chain.answer("up");
      const [mine, mine2] = [{ was: first.waybillId }, { was: second.waybillId }];
      expect(tryIn(await s.waybill(o.ref, { ...second, ...mine }), 1)?.waybillId).toBe(second.waybillId);
      expect((await s.forgetWaybill(o.ref, { ...at, ...mine2 })).trips).toEqual([]);
      expect((await s.forgetWaybill(o.ref, { ...at, ...mine2 })).trips).toEqual([]);
      await s.waybill(o.ref, first);
      side.chain.open(terms);
      // It landed, and no page has read it since.
      expect(await fault(s.waybill(o.ref, second))).toBe(REFUSED.already);
      expect(await fault(s.forgetWaybill(o.ref, at))).toBe(REFUSED.already);
      expect(tryIn(await facts(side, o), 1)).toMatchObject({
        waybillId: first.waybillId,
        state: "open",
      });
      expect(tryIn(await s.waybill(o.ref, first), 1)?.state).toBe("open");
    },
  ],
  [
    "a waybill that may still land gives way only to the browser that registered it, for ten minutes",
    async (side) => {
      const o = await whole(side);
      const s = side.wire("shipper");
      const at = { position: 1, attempt: 0 };
      const [one, two] = [{ bonus: "1" }, { bonus: "2" }].map((b) => termsFor(side, o, at, b));
      if (!one || !two) throw Error("Two waybills");
      const [first, second] = [waybillOf(side, at, one), waybillOf(side, at, two)];
      const other = { was: second.waybillId };
      await s.waybill(o.ref, first);
      // A browser with a copy of the order knows its own waybill, or none.
      for (const was of [{}, other]) {
        expect(await fault(s.waybill(o.ref, { ...second, ...was }))).toBe(REFUSED.going);
        expect(await fault(s.forgetWaybill(o.ref, { ...at, ...was }))).toBe(REFUSED.going);
      }
      expect(tryIn(await facts(side, o), 1)?.waybillId).toBe(first.waybillId);
      // The first browser is about to send it once more, so its time begins anew.
      await side.wait(500);
      await s.waybill(o.ref, first);
      await side.wait(599);
      expect(await fault(s.waybill(o.ref, second))).toBe(REFUSED.going);
      await side.wait(1);
      expect(tryIn(await s.waybill(o.ref, second), 1)?.waybillId).toBe(second.waybillId);
      // On the ledger it stays, whoever asks and whatever it names.
      side.chain.open(two);
      await side.wait(1_000);
      for (const was of [{}, other]) {
        expect(await fault(s.waybill(o.ref, { ...first, ...was }))).toBe(REFUSED.already);
        expect(await fault(s.forgetWaybill(o.ref, { ...at, ...was }))).toBe(REFUSED.already);
      }
    },
  ],
  [
    "a waybill names only companies of the order, and one waybill belongs to one try",
    async (side) => {
      const o = await whole(side, ["stop:1"]);
      const s = side.wire("shipper");
      const at = { position: 1, attempt: 0 };
      const terms = termsFor(side, o, at);
      expect(terms.receiver).toBe(o.at("stop:1"));
      for (const change of [
        { carrier: address("carrier2b") },
        { giver: address("carrier2b") },
        // The usual address of a company that made one for this order.
        { receiver: address("hub") },
      ])
        expect(await fault(s.waybill(o.ref, waybillOf(side, at, { ...terms, ...change })))).toBe(
          REFUSED.bad,
        );
      await s.uninvite(o.ref, "carrier:3", 1);
      const three = { position: 3, attempt: 0 };
      expect(await fault(s.waybill(o.ref, waybillOf(side, three, termsFor(side, o, three))))).toBe(
        REFUSED.bad,
      );
      await s.waybill(o.ref, waybillOf(side, at, terms));
      expect(await fault(s.waybill(o.ref, waybillOf(side, { position: 2, attempt: 0 }, terms)))).toBe(
        REFUSED.already,
      );
      const other = await whole(side);
      const theirs = {
        ...waybillOf(side, at, termsFor(side, other, at)),
        waybillId: side.chain.idOf(terms),
      };
      // Another order may name it as well: whoever reads a trip's page could otherwise take its id and stop the lock.
      await s.waybill(other.ref, theirs);
      expect((await facts(side, o)).trips).toMatchObject([{ waybillId: theirs.waybillId }]);
      // Once it is on the ledger it belongs to the order whose companies stand in it, and to no other.
      side.chain.open(terms);
      await side.wait(3);
      expect((await facts(side, other)).trips).toMatchObject(
        o.at("stop:1") === other.at("stop:1") ? [{ state: "open" }] : [],
      );
      expect((await facts(side, o)).trips).toMatchObject([{ state: "open" }]);
    },
  ],
  [
    "another try needs the one before it to be refunded on the ledger",
    async (side) => {
      const o = await whole(side);
      const s = side.wire("shipper");
      const next = { position: 1, attempt: 1 };
      const again = waybillOf(side, next, termsFor(side, o, next));
      expect(await fault(s.waybill(o.ref, again))).toBe(REFUSED.bad);
      const id = await lock(side, o, { position: 1, attempt: 0 });
      expect(await fault(s.waybill(o.ref, again))).toBe(REFUSED.bad);
      side.chain.set(id, { state: "refunded", closed: side.now() });
      side.chain.answer("busy");
      expect(await fault(s.waybill(o.ref, again))).toBe(REFUSED.silent);
      side.chain.answer("up");
      const after = await s.waybill(o.ref, again);
      expect(after.trips.map((t) => [t.attempt, t.state])).toEqual([
        [0, "refunded"],
        [1, null],
      ]);
      const far = { position: 1, attempt: 3 };
      expect(await fault(s.waybill(o.ref, waybillOf(side, far, termsFor(side, o, far))))).toBe(
        REFUSED.bad,
      );
    },
  ],
  [
    "a made address stays once a waybill names it",
    async (side) => {
      const o = await whole(side, ["stop:1"]);
      const hub = side.wire("hub");
      const signs = o.places.get("stop:1")?.signs ?? null;
      const taken = async (signs: Keypair | null) => taking(o, "stop:1", { signs, by: address("hub") });
      const answer = await taken(signs);
      await lock(side, o, { position: 1, attempt: 0 });
      expect(await fault(hub.accept(await taken(Keypair.random())))).toBe(REFUSED.already);
      expect(await fault(hub.accept({ token: answer.token, reply: answer.reply }))).toBe(
        REFUSED.already,
      );
      // Signing for the same address again is always allowed, and so is locking its key anew.
      const kept = await keptKey(o, "8899aabbccddeeff");
      expect((await hub.accept({ ...answer, kept })).seat).toMatchObject({ signs: answer.signs, kept });
      // A usual address is on the waybill just the same.
      const from = await taking(o, "stop:0", { signs: Keypair.random(), by: address("factory") });
      expect(await fault(side.wire("factory").accept(from))).toBe(REFUSED.already);
    },
  ],
  [
    "the first and the last stop keep their address from the first waybill on, also when no waybill names them",
    async (side) => {
      for (const [slot, who, far] of [
        ["stop:0", "factory", 3],
        ["stop:3", "clinic", 1],
      ] as const) {
        const o = await whole(side);
        const at = { position: far, attempt: 0 };
        const [one, two] = [Keypair.random(), Keypair.random()];
        const change = async (signs: Keypair | null) => fault(accept(side, o, slot, who, { signs }));
        // Before anything is registered: made, another made one, the usual one and back.
        for (const signs of [one, two, null, one])
          expect([slot, await change(signs)]).toEqual([slot, "done"]);
        const terms = termsFor(side, o, at);
        const waybill = waybillOf(side, at, terms);
        await side.wire("shipper").waybill(o.ref, waybill);
        expect([terms.carrier, terms.giver, terms.receiver]).not.toContain(o.at(slot));
        const before = still(await facts(side, o));
        const held = seatIn(await facts(side, o), slot);
        for (const signs of [two, null])
          expect([slot, await change(signs)]).toEqual([slot, REFUSED.already]);
        expect(still(await facts(side, o))).toEqual(before);
        // The same address again: signed for anew, and with its key locked anew.
        const answer = {
          ...(await taking(o, slot, { signs: one, by: address(who) })),
          kept: await keptKey(o, "8899aabbccddeeff"),
        };
        const { seat } = await side.wire(who).accept(answer);
        expect(seat).toMatchObject({ signs: held?.signs, reply: answer.reply, kept: answer.kept });
        // A stop in the middle that no waybill names is not in the shipment's id.
        const middle = far === 3 ? "stop:1" : "stop:2";
        const [name, other] = [far === 3 ? "hub" : "depot", Keypair.random()] as const;
        for (const signs of [other, null])
          expect([middle, await fault(accept(side, o, middle, name, { signs }))]).toEqual([
            middle,
            "done",
          ]);
        // A registration that is taken back before anything was locked lets go of the ends again.
        await side.wire("shipper").forgetWaybill(o.ref, { ...at, was: waybill.waybillId });
        expect([slot, await change(two)]).toEqual([slot, "done"]);
      }
    },
  ],
  [
    "a usual address at an end stop stays from the first waybill on too",
    async (side) => {
      const o = await whole(side);
      await lock(side, o, { position: 1, attempt: 0 });
      const change = (signs: Keypair | null) => fault(accept(side, o, "stop:3", "clinic", { signs }));
      expect(await change(Keypair.random())).toBe(REFUSED.already);
      expect(await change(null)).toBe("done");
      // A stop after the last one would make another stop the end. Nobody can take it.
      await invite(side, o, ["stop:4", "carrier:4"]);
      expect(await fault(accept(side, o, "stop:4", "carrier2b"))).toBe(REFUSED.already);
      expect(await fault(accept(side, o, "carrier:4", "carrier2b"))).toBe("done");
      expect(await change(Keypair.random())).toBe(REFUSED.already);
    },
  ],
  [
    "a report comes from the giver or the receiver of a waybill on the ledger",
    async (side) => {
      const o = await whole(side, ["stop:1"]);
      const at = { position: 1, attempt: 0 };
      const terms = termsFor(side, o, at);
      const id = side.chain.idOf(terms);
      const words = await report(o, at, id);
      await side.wire("shipper").waybill(o.ref, waybillOf(side, at, terms));
      side.chain.answer("down");
      expect(await fault(side.wire("hub").report(o.ref, words))).toBe(REFUSED.silent);
      side.chain.answer("up");
      expect(await fault(side.wire("hub").report(o.ref, words))).toBe(REFUSED.bad);
      side.chain.open(terms);
      const filed = await side.wire("hub").report(o.ref, words);
      expect(filed).toEqual({
        id: new Bun.CryptoHasher("sha256").update(words.box).digest("hex"),
        ...words,
        signer: o.at("stop:1"),
        createdAt: side.now(),
      });
      await side.wait(60);
      const before = still(await facts(side, o));
      expect(await side.wire("hub").report(o.ref, words)).toEqual(filed);
      expect(still(await facts(side, o))).toEqual(before);
      // The same text from the other company, the carrier, a stop of another trip, a stranger and the wrong try.
      const anew = await report(o, at, id);
      expect(await fault(side.wire("factory").report(o.ref, words))).toBe(REFUSED.bad);
      expect(await fault(side.wire("carrier1").report(o.ref, anew))).toBe(REFUSED.bad);
      expect(await fault(side.wire("depot").report(o.ref, anew))).toBe(REFUSED.bad);
      expect(await fault(side.wire("shipper").report(o.ref, anew))).toBe(REFUSED.bad);
      expect(await fault(side.wire("carrier2b").report(o.ref, anew))).toBe(REFUSED.none);
      expect(await fault(side.wire("hub").report(o.ref, { ...anew, waybillId: random() }))).toBe(
        REFUSED.bad,
      );
      expect(await fault(side.wire("hub").report(o.ref, { ...anew, attempt: 1 }))).toBe(REFUSED.bad);
      // Both companies of the trip and the shipper read it. The one after them does not.
      for (const who of ["shipper", "factory", "hub", "carrier1"] as const)
        expect((await facts(side, o, who)).reports).toEqual([filed]);
      expect((await facts(side, o, "depot")).reports).toEqual([]);
    },
  ],
  [
    "a shipper that is a stop reports like any other",
    async (side) => {
      const o = await started(side);
      await invite(side, o, ["stop:1", "stop:3", "carrier:1"]);
      await accept(side, o, "stop:1", "hub");
      await accept(side, o, "stop:3", "clinic");
      await accept(side, o, "carrier:1", "carrier1");
      o.places.set("stop:0", { slot: "stop:0", who: "shipper", round: 1, signs: null });
      const at = { position: 1, attempt: 0 };
      const id = await lock(side, o, at);
      await side.wait(3);
      const filed = await side.wire("shipper").report(o.ref, await report(o, at, id));
      expect(filed.signer).toBe(address("shipper"));
    },
  ],
  [
    "an order goes only while no waybill is registered",
    async (side) => {
      const o = await whole(side);
      const s = side.wire("shipper");
      const at = { position: 1, attempt: 0 };
      const waybill = waybillOf(side, at, termsFor(side, o, at));
      await s.waybill(o.ref, waybill);
      expect(await fault(s.remove(o.ref))).toBe(REFUSED.already);
      await s.forgetWaybill(o.ref, { ...at, was: waybill.waybillId });
      expect(await fault(side.wire("hub").remove(o.ref))).toBe(REFUSED.none);
      await s.remove(o.ref);
      for (const who of ["shipper", "hub", "carrier1"] as const) {
        expect(await fault(facts(side, o, who))).toBe(REFUSED.none);
        expect((await side.wire(who).list()).orders).toEqual([]);
      }
      expect(await fault(side.reader.invite(o.token("stop:1")))).toBe(REFUSED.none);
    },
  ],
  [
    "a list has everything a company is in, newest first and 20 at a time, without a box",
    async (side) => {
      const all: Order[] = [];
      for (let n = 0; n < 22; n++) {
        const who = n < 9 ? "shipper" : n < 18 ? "carrier1" : "carrier2";
        const o = await started(side, who);
        all.push(o);
        await side.wire(who).invite(o.ref, [await invitation(o, "stop:1")]);
        await accept(side, o, "stop:1", "hub");
        // Several at the same second: the name decides between those.
        if (n % 4 === 3) await side.wait(1);
      }
      const first = await side.wire("hub").list();
      expect([first.me, first.orders.length]).toEqual([address("hub"), 20]);
      const second = await side.wire("hub").list(first.next ?? "");
      expect([second.orders.length, second.next]).toEqual([2, null]);
      const got = [...first.orders, ...second.orders];
      expect(new Set(got.map((f) => f.ref))).toEqual(new Set(all.map((o) => o.ref)));
      for (const [n, f] of got.entries()) {
        const after = got[n + 1];
        if (after)
          expect(
            f.createdAt > after.createdAt || (f.createdAt === after.createdAt && f.ref > after.ref),
          ).toBeTrue();
        expect(f.mine.map((m) => [m.slot, m.page, m.reply])).toEqual([["stop:1", null, null]]);
        expect(Object.keys(f)).not.toContain("reports");
        expect(Object.keys(f)).not.toContain("seats");
        expect(Object.keys(f)).not.toContain("fullRevision");
      }
      expect((await side.wire("shipper").list()).orders).toHaveLength(9);
      expect((await side.wire("carrier3").list()).orders).toEqual([]);
      for (const wrong of ["1", "x.y", `1.${"a".repeat(33)}`, `-1.p${"a".repeat(32)}`])
        expect(await fault(side.wire("hub").list(wrong))).toBe(REFUSED.bad);
    },
  ],
  [
    "the result link's page is written anew with each press, and needs every trip that is registered",
    async (side) => {
      const o = await whole(side);
      const s = side.wire("shipper");
      const secret = random();
      const write = async (trips: number, digest = tokenDigest(secret)) => ({
        digest,
        box: await locked("result", 2),
        trips,
      });
      expect(await fault(side.reader.result(tokenOf(secret)))).toBe(REFUSED.none);
      const page = await write(3);
      await s.result(o.ref, page);
      expect(await side.reader.result(tokenOf(secret))).toEqual({ box: page.box, outcome: "open" });
      const before = still(await facts(side, o));
      await s.result(o.ref, page);
      expect(still(await facts(side, o))).toEqual(before);
      await lock(side, o, { position: 3, attempt: 0 });
      expect(await fault(s.result(o.ref, await write(2)))).toBe(REFUSED.bad);
      expect(await fault(side.wire("hub").result(o.ref, await write(3)))).toBe(REFUSED.none);
      const later = await write(3);
      await s.result(o.ref, later);
      expect((await side.reader.result(tokenOf(secret))).box).toBe(later.box);
      const other = await started(side);
      expect(await fault(s.result(other.ref, await write(1)))).toBe(REFUSED.bad);
    },
  ],
  [
    "a silent ledger leaves the last known state and says that it is old",
    async (side) => {
      const o = await whole(side);
      const at = { position: 1, attempt: 0 };
      const id = await lock(side, o, at, { state: "moving", picked: side.now() });
      await side.wait(3);
      expect(tryIn(await facts(side, o), 1)?.state).toBe("moving");
      side.chain.set(id, { state: "delivered", delivered: side.now() + 5 });
      side.chain.answer("down");
      await side.wait(3);
      const down = await facts(side, o);
      expect([tryIn(down, 1)?.state, down.ledger.stale, down.ledger.reason]).toEqual([
        "moving",
        true,
        "down",
      ]);
      side.chain.answer("up");
      await side.wait(3);
      const up = await facts(side, o);
      expect([tryIn(up, 1)?.state, up.ledger.stale]).toEqual(["delivered", false]);
      expect(up.revision).toBe(down.revision + 1);
    },
  ],
  [
    "a waybill on the ledger that names somebody else than was registered is let go",
    async (side) => {
      const o = await whole(side);
      const at = { position: 1, attempt: 0 };
      const terms = termsFor(side, o, at);
      const waybill = waybillOf(side, at, terms);
      for (const change of [
        { sponsor: address("hub") },
        { carrier: address("carrier2") },
        { giver: address("depot") },
        { receiver: address("depot") },
      ]) {
        const waybillId = side.chain.open({ ...terms, ...change });
        await side.wire("shipper").waybill(o.ref, { ...waybill, waybillId });
        await side.wait(3);
        expect([change, (await facts(side, o)).trips]).toEqual([change, []]);
      }
    },
  ],
  [
    "an order holds 60 invitations, 4 reports of one address about a waybill, and 300,000 characters",
    async (side) => {
      const o = await started(side);
      const slots = [
        ...[0, 1, 2, 3, 4, 5, 6].map((n) => `stop:${n}`),
        ...["carrier:1", "carrier:2", "carrier:3"],
      ];
      for (let round = 1; round <= 5; round++) await invite(side, o, slots, round);
      await invite(side, o, slots.slice(0, 9), 6);
      expect(await fault(invite(side, o, ["carrier:4", "carrier:5"]))).toBe(REFUSED.full);
      expect((await facts(side, o)).seats).toHaveLength(59);
      await invite(side, o, ["carrier:4"]);
      expect(await fault(invite(side, o, ["carrier:5"]))).toBe(REFUSED.full);

      const other = await whole(side);
      const at = { position: 1, attempt: 0 };
      const id = await lock(side, other, at);
      const file = async (who: "hub" | "factory") =>
        fault(side.wire(who).report(other.ref, await report(other, at, id)));
      for (let n = 0; n < 4; n++) expect(await file("hub")).toBe("done");
      expect(await file("hub")).toBe(REFUSED.full);
      expect(await file("factory")).toBe("done");

      const big = await started(side);
      const s = side.wire("shipper");
      const full = { revision: 1, box: await locked(`full|${big.ref}`, 44) };
      await s.pages(big.ref, { full });
      const places = slots.slice(0, 9);
      await invite(side, big, places);
      const page = async (slot: string) => ({
        ...{ slot, round: 1, revision: 2 },
        box: await locked(`seat|${big.ref}|${slot}|1`, 20),
      });
      // 60,114 characters and 27,346 for each page: eight of them and the ninth small one fit, and nine do not.
      for (const slot of places.slice(0, 8)) await s.pages(big.ref, { seats: [await page(slot)] });
      const before = still(await facts(side, big));
      const last = await page(places[8] as string);
      expect(await fault(s.pages(big.ref, { seats: [last] }))).toBe(REFUSED.full);
      expect(still(await facts(side, big))).toEqual(before);
    },
  ],
];
