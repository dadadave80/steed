// The one way to a lock, for the plan and for the trip screen. The server is told and asked, the ledger and this
// browser's notes are read, and after every answer lockable in agreed.ts says whether anything may still be signed.
import type { Shipment, Trip } from "@steed/sdk/shipment-wire";
import { waybillId } from "@steed/sdk/waybill";
import type { Answer, Signer, WaybillTerms } from "@steed/sdk/waybill-types";
import {
  giverOf,
  isOffset,
  lockable,
  type Note,
  type Notes,
  type Seen,
  termsOf,
  type Verdict,
  waits,
} from "./agreed";
import type { Office } from "./office";
import { madeAt, type Ready, readyToLock } from "./private/ready";
import type { ShipApi } from "./types";

export type Lock = {
  answer:
    | Answer<null>
    /**
     * The server's answer was not the plan on the page, not what the ledger holds, not what this browser signed
     * before, not about the shipment the page asked for, or not the shipment this browser sealed. giver: the trip's
     * giver is none that a server can be asked for. order: the order was not written in this browser.
     */
    | {
        kind: "unmatched";
        with: "plan" | "ledger" | "note" | "shipment" | "sealed" | "giver" | "holder" | "order";
      }
    /** Stellar gave only part of the shipper's waybills. */
    | { kind: "partial" }
    /** This browser signed other terms for this trip, and they may still land until their pickup time. */
    | { kind: "pending"; position: number; until: number; now: number }
    /** This browser did not keep its note of a lock, so the lock was not sent. */
    | { kind: "unkept" }
    /** Another tab is locking. */
    | { kind: "elsewhere" }
    /** The person closed the approval of a trip. late: its pickup time passed while the approval was read. */
    | { kind: "closed" }
    | { kind: "late" }
    /** An address that was made for this order does not check, or has no test money. words says which and why. */
    | Exclude<Ready, { kind: "ok" }>;
  /** The trips this press locked, and those the ledger had already. */
  locked: number[];
  already: number[];
};
const stopped = (answer: Lock["answer"]): Lock => ({ answer, locked: [], already: [] });
/**
 * What a company reads before its device asks: one trip, and the very terms its key signs if it says yes. locked: the
 * trips that this press has locked by then.
 */
export type Approval = { trip: Trip; terms: WaybillTerms; locked: number[] };
/** Shows an approval and answers whether the person said yes. Nothing is written, sent or signed before that. */
export type Ask = (approval: Approval) => Promise<boolean>;

export type Desk = Pick<Office, "me" | "chain" | "held" | "signed" | "sealed"> & {
  api: Pick<ShipApi, "get" | "seal" | "link" | "saveTrip">;
  /**
   * Whether the stops of these trips can sign with the addresses made for them. A desk without it looks all the same,
   * but its shipper opens no address that the faucet did not.
   */
  ready?(trips: Trip[], shipment: Shipment): Promise<Ready>;
};
type Reader = Pick<Desk, "chain" | "signed">;
/** A lock the ledger shows is marked as landed, so that it still counts when a node no longer returns it. */
function mark(signed: Notes, id: string) {
  try {
    signed.keep({ id, landed: true });
  } catch {
    // Without the mark the note counts until its pickup time.
  }
}

/**
 * What the ledger and this browser's notes hold of a shipper's locks. The ledger's search reaches back only as far as
 * the node keeps events, so every waybill this browser keeps a note of is read by its id too. Half a search is no
 * ground for a lock.
 */
export async function known(
  { chain, signed }: Reader,
  sponsor: string,
): Promise<{ seen: Seen; notes: Note[] } | { answer: Lock["answer"] }> {
  const [time, opened] = await Promise.all([chain.time(), chain.opened(sponsor)]);
  if (time.kind !== "ok") return { answer: time };
  if (opened.kind !== "ok") return { answer: opened };
  if (!opened.value.complete) return { answer: { kind: "partial" } };
  const notes = signed.all().filter((note) => /^[0-9a-f]{64}$/.test(note.id));
  const ids = [...new Set([...opened.value.ids, ...notes.map((note) => note.id)])];
  const held = ids.length ? await chain.read(ids) : ({ kind: "ok", value: [] } as const);
  if (held.kind !== "ok") return { answer: held };
  for (const note of notes)
    if (note.terms && !note.landed && held.value.some((w) => w?.id === note.id)) mark(signed, note.id);
  return {
    notes,
    seen: {
      sponsor,
      whole: opened.value.complete,
      ledger: held.value,
      signed: notes.flatMap(({ id, terms, landed }) => (terms ? [{ id, terms, landed }] : [])),
      wanted: notes.flatMap(({ next }) => next ?? []),
      now: time.value.at,
    },
  };
}

/**
 * Sends one lock. The browser notes the terms before they go out, and without the note nothing is sent. A lost answer
 * is looked up before anything else is said. notes are those read before this press. look: read the ledger first.
 * called: the carrier's name on the shipper's screen, for the note.
 * Answers locked, already when the contract has these very terms, or what stopped the lock.
 */
export async function send(
  { chain, signed }: Reader,
  payer: Signer,
  terms: WaybillTerms,
  notes: readonly Note[],
  look = false,
  called?: string,
): Promise<"locked" | "already" | Lock["answer"]> {
  const id = waybillId(terms);
  // Somebody else is locking these trips too. What the ledger has by now is not sent again.
  if (look) {
    const there = await chain.read([id]);
    if (there.kind === "ok" && there.value[0]) return "already";
  }
  // Whether this press makes the note. An earlier send of the same waybill may still land, and its note is not this
  // press's to take back.
  const fresh = !notes.some((note) => note.id === id && note.terms);
  try {
    signed.keep({ id, terms, called });
  } catch {
    return { kind: "unkept" };
  }
  const sent = await chain.send({ kind: "open", terms }, { payer, signers: [] });
  const has = sent.kind === "refused" && sent.code === 302;
  if (sent.kind !== "ok" && !has) {
    const landed = await chain.read([id]);
    if (landed.kind !== "ok" || !landed.value[0]) {
      // A call that certainly did not land leaves no note, if nothing sent before it can still land. A silent one
      // may still land, and its note stays.
      if (fresh && landed.kind === "ok" && sent.kind !== "silent") signed.drop(id);
      return sent;
    }
  }
  mark(signed, id);
  return has ? "already" : "locked";
}

/** The trip with its deadlines counted from this moment. Times that are fixed already stay. */
const timed = (trip: Trip, from: number): Trip => {
  const { pickupBy, deliverBy } = trip.terms;
  return {
    ...trip,
    terms: {
      ...trip.terms,
      pickupBy: isOffset(pickupBy) ? from + pickupBy : pickupBy,
      deliverBy: isOffset(deliverBy) ? from + deliverBy : deliverBy,
    },
  };
};

/**
 * Seals the shipment if it is new, writes the deadlines, registers each waybill, then opens them one after another.
 * route is the shipment the page asked for, and shown is the plan on the screen when the shipper pressed. Every
 * decision is lockable's. The caller holds the browser's lock for this shipment. ask: this press locks one trip only,
 * the first that waits, after the person said yes to its terms. next: the plan to go on with when others still wait.
 */
export async function lock(
  desk: Desk,
  route: string,
  shown: Shipment,
  ask?: Ask,
): Promise<Lock & { next?: Shipment }> {
  const { api, chain, sealed, ready = readyToLock } = desk;
  const { signer } = desk.me;
  const sponsor = signer.address;
  let saw = shown;
  let now = 0;
  const no = (verdict: Exclude<Verdict, { kind: "go" }>) =>
    stopped(
      verdict.kind === "pending"
        ? { ...verdict, now }
        : // A plan that is still not sealed when it is to be signed for is not the plan on the page.
          { kind: "unmatched", with: verdict.kind === "seal" ? "plan" : verdict.with },
    );
  // Before a key is looked up or the server is asked: the page's own plan, for the shipment it asked for.
  const plain = lockable({ route, saw, answer: saw, sponsor, now });
  if (plain.kind !== "go") return no(plain);
  // Only the browser that wrote the order locks it. Showing a server's text and pressing Lock makes no order this
  // browser's own, and without one the server is not asked for anything.
  const kept = desk.held(route);
  if (!kept?.order) return stopped({ kind: "unmatched", with: "order" });
  const held = { ...kept, sealed: sealed.of(route), stops: sealed.stops(route) };
  const time = await chain.time();
  if (time.kind !== "ok") return stopped(time);
  now = time.value.at;

  let answer = await api.get(route);
  const judge = (seen?: Seen) => lockable({ route, saw, answer, sponsor, held, now }, seen);
  let verdict = judge();
  if (verdict.kind !== "go") return no(verdict);
  const found = await known(desk, sponsor);
  if ("answer" in found) return stopped(found.answer);
  let { seen, notes } = found;
  verdict = judge(seen);
  if (verdict.kind !== "go" && verdict.kind !== "seal") return no(verdict);

  /** What ends a lock because of an address made for this order. An order without one asks nobody. */
  const unready = async (trips: Trip[]): Promise<Lock["answer"] | null> => {
    if (!madeAt(answer, trips).length) return null;
    const found = await ready(trips, answer);
    if (found.kind !== "ok") return found;
    // Test money takes its time to come.
    const later = await chain.time();
    if (later.kind !== "ok") return later;
    now = later.value.at;
    return null;
  };
  const waiting =
    verdict.kind === "go"
      ? verdict.steps.flatMap((step) => (step.kind === "locked" ? [] : step.trip))
      : saw.trips.filter((t) => t.live && waits(t)).sort((a, b) => a.position - b.position);
  const before = await unready(waiting);
  if (before) return stopped(before);

  /** The one trip that the person said yes to, with the times it was shown, and the waybill those terms make. */
  let approved: { trip: Trip; waybill: string } | undefined;
  if (ask) {
    const trip = waiting[0] && timed(waiting[0], now);
    const terms = trip && termsOf(trip, sponsor, held, verdict.id);
    if (trip && !terms) return stopped({ kind: "unmatched", with: "plan" });
    // Nothing to approve, though the screen offers a trip that the ledger does not hold. The answer hides it.
    const { steps } = verdict.kind === "go" ? verdict : { steps: [] };
    const here = (position: number) => steps.some((step) => step.trip.position === position);
    if (!trip && saw.trips.some((t) => t.live && waits(t) && !here(t.position)))
      return stopped({ kind: "unmatched", with: "plan" });
    if (trip && terms) {
      if (!(await ask({ trip, terms, locked: [] }))) return stopped({ kind: "closed" });
      approved = { trip, waybill: waybillId(terms) };
      // The person took their time, so everything is read and judged again.
      const again = await chain.time();
      if (again.kind !== "ok") return stopped(again);
      now = again.value.at;
      if (now >= trip.terms.pickupBy) return stopped({ kind: "late" });
      answer = await api.get(route);
      const newest = await known(desk, sponsor);
      if ("answer" in newest) return stopped(newest.answer);
      ({ seen, notes } = newest);
      verdict = judge(seen);
      if (verdict.kind !== "go" && verdict.kind !== "seal") return no(verdict);
    }
  }
  /** Whether this press is about a trip: every one, or with ask only the one that was approved. */
  const wanted = (trip: Trip) => !ask || trip.position === approved?.trip.position;

  // The shipment id and its number of stops are fixed in this browser, and read back, before the server is asked to
  // seal a new order and before anything is written or sent for a lock.
  if (held.sealed === undefined || held.stops === undefined)
    try {
      sealed.keep(route, verdict.id, saw.stops.length);
      if (sealed.of(route) !== verdict.id || sealed.stops(route) !== saw.stops.length)
        throw Error("not kept");
    } catch {
      return stopped({ kind: "unkept" });
    }
  if (verdict.kind === "seal") {
    answer = await api.seal(route, held.key, verdict.id);
    verdict = judge(seen);
    if (verdict.kind !== "go") return no(verdict);
  }

  const already: number[] = [];
  for (const step of verdict.steps) {
    if (step.kind !== "locked") continue;
    already.push(step.trip.position);
    if (step.trip.waybillId === step.waybill) continue;
    answer = await api.link(route, step.trip.position, step.trip.attempt, step.waybill);
    const after = judge();
    if (after.kind !== "go") return no(after);
  }
  // A plan's deadlines count from the lock. The real ones are written down before anything is signed.
  for (const { kind, trip } of verdict.steps) {
    const { pickupBy, deliverBy } = trip.terms;
    if (kind === "locked" || !wanted(trip) || !(isOffset(pickupBy) || isOffset(deliverBy))) continue;
    const giver = giverOf(saw, trip);
    if (!giver) return stopped({ kind: "unmatched", with: "giver" });
    const { terms } = approved?.trip ?? timed(trip, now);
    saw = {
      ...saw,
      trips: saw.trips.map((t) => (t.live && t.position === trip.position ? { ...t, terms } : t)),
    };
    answer = await api.saveTrip(route, trip.position, {
      attempt: trip.attempt,
      terms,
      newCarrier: false,
      giver,
    });
    const after = judge();
    if (after.kind !== "go") return no(after);
  }
  verdict = judge(seen);
  for (const step of verdict.kind === "go" ? verdict.steps : []) {
    if (step.kind === "locked" || !step.waybill || !wanted(step.trip)) continue;
    // What is registered and signed is what the person was shown, to the last field.
    if (ask && step.waybill !== approved?.waybill) return stopped({ kind: "unmatched", with: "plan" });
    // Also one that is registered already: from now on the server keeps the trip for this browser until it is sent.
    answer = await api.link(route, step.trip.position, step.trip.attempt, step.waybill);
    const after = judge();
    if (after.kind !== "go") return no(after);
  }
  // The last answer decides. Each lock is for a waybill that this answer registers under its own trip.
  verdict = judge(seen);
  if (verdict.kind !== "go") return no(verdict);
  const opens: { trip: Trip; terms: WaybillTerms; called?: string }[] = [];
  for (const { kind, trip, ...step } of verdict.steps) {
    if (kind === "locked" || !wanted(trip)) continue;
    if (!("terms" in step) || !step.terms || trip.waybillId !== step.waybill)
      return stopped({ kind: "unmatched", with: "plan" });
    if (ask && step.waybill !== approved?.waybill) return stopped({ kind: "unmatched", with: "plan" });
    // The name that the person read last: on the approval, or on the plan. The last answer may have another one.
    const read =
      approved?.trip ?? saw.trips.find((t) => t.live && t.position === trip.position && waits(t));
    opens.push({
      trip,
      terms: step.terms,
      called: read?.carrier?.name ?? undefined,
    });
  }

  // A yes that no lock came of, or a trip that waits though nobody was asked about it, is another plan than the one
  // that was shown.
  const others = verdict.steps.some(({ kind, trip }) => kind !== "locked" && !wanted(trip));
  const taken = verdict.steps.some(
    ({ kind, trip }) => kind === "locked" && trip.position === approved?.trip.position,
  );
  if (ask && (approved ? !opens.length && !taken : others))
    return stopped({ kind: "unmatched", with: "plan" });
  const last = await unready(opens.map(({ trip }) => trip));
  if (last) return { answer: last, locked: [], already };
  if (opens.some(({ terms }) => now >= Number(terms.pickup_by)))
    return { answer: { kind: "late" }, locked: [], already };

  const locked: number[] = [];
  let look = false;
  for (const [n, { trip, terms, called }] of opens.entries()) {
    const { position } = trip;
    // The trips before it took their time.
    if (n) await api.link(route, position, trip.attempt, waybillId(terms));
    // Another browser with a copy of this order may have locked the trip since the last search. Its deadlines are
    // others, so the contract would take both.
    const newest = await known(desk, sponsor);
    if ("answer" in newest) return { answer: newest.answer, locked, already };
    const there = newest.seen.ledger.filter(
      (w) => w?.terms.sponsor === sponsor && w.terms.nonce === terms.nonce,
    );
    if (there.some((w) => w?.id !== waybillId(terms)))
      return { answer: { kind: "unmatched", with: "ledger" }, locked, already };
    if (there.length) {
      already.push(position);
      look = true;
      continue;
    }
    const landed = await send(desk, signer, terms, notes, look, called);
    if (landed === "locked") locked.push(position);
    else if (landed === "already") {
      already.push(position);
      look = true;
    } else return { answer: landed, locked, already };
  }
  const all = { answer: { kind: "ok", value: null }, locked, already } as const;
  return approved && others ? { ...all, next: saw } : all;
}

const second = () => new Promise<void>((done) => setTimeout(done, 1000));
/** One trip after another, each with an approval of its own. The first one that is not given ends the press. */
async function lockEach(
  desk: Desk,
  route: string,
  shown: Shipment,
  ask: Ask,
  wait: () => Promise<void>,
): Promise<Lock> {
  const locked: number[] = [];
  const already: number[] = [];
  for (let saw = shown; ; ) {
    const one = await lock(desk, route, saw, (a) => ask({ ...a, locked: [...locked] }));
    locked.push(...one.locked);
    already.push(...one.already.filter((n) => !locked.includes(n) && !already.includes(n)));
    if (!one.next) return { answer: one.answer, locked, already };
    saw = one.next;
    // The node that is asked next can be a ledger behind the one that took this lock. A lock it does not show yet
    // would end the next trip's press.
    const { chain, signed } = desk;
    for (let left = 10; left; left--) {
      const landed = signed.all().flatMap((note) => (note.landed ? note.id : []));
      const there = await chain.read(landed);
      if (there.kind !== "ok" || there.value.every(Boolean)) break;
      await wait();
    }
  }
}

const going = new Set<string>();
/**
 * One press of the plan's lock. Null when this page is already locking the shipment: one press sends once. Another
 * tab that is locking it holds the browser's lock, and this one sends nothing. ask: every trip waits for its own yes.
 */
export function lockTrips(
  office: Desk,
  route: string,
  shown: Shipment,
  ask?: Ask,
  wait = second,
): Promise<Lock> | null {
  if (going.has(route)) return null;
  going.add(route);
  const work = () => {
    const saw = structuredClone(shown);
    return ask ? lockEach(office, route, saw, ask, wait) : lock(office, route, saw);
  };
  const locks = globalThis.navigator?.locks;
  const run = async (): Promise<Lock> =>
    locks
      ? await locks.request(`steed.ship/${route}/lock`, { ifAvailable: true }, (free) =>
          free ? work() : stopped({ kind: "elsewhere" }),
        )
      : work();
  return run().finally(() => going.delete(route));
}
