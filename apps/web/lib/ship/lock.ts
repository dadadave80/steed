// Locks the trips the shipper sees. Every term that is signed comes from the page at the moment of the press. The
// server is told and asked, and an answer that differs from the page ends the press before anything is signed. Which
// try of a trip is locked is decided from the ledger and this browser's own notes, never from the server's number.
import { loggerSeed, tripNonce } from "@steed/sdk/shipment";
import type { Shipment, Trip } from "@steed/sdk/shipment-wire";
import { waybillId } from "@steed/sdk/waybill";
import type { Answer, WaybillTerms } from "@steed/sdk/waybill-types";
import { isClock, liveTrips, unlocked } from "./board";
import { loggerKey, sameDeal, samePlan, sealedId } from "./matches";
import type { Office } from "./office";
import { nextTry, type Seen } from "./tries";

export type Lock = {
  answer:
    | Answer<null>
    /**
     * The server's answer was not the plan on the page, not what the ledger and this browser hold, not about the
     * shipment the page asked for, or not the shipment this browser sealed at its first lock.
     */
    | { kind: "unmatched"; with: "plan" | "ledger" | "shipment" | "sealed" }
    /** Stellar gave only part of the shipper's waybills. */
    | { kind: "partial" }
    /** This browser signed other terms for this trip, and they may still land until their pickup time. */
    | { kind: "pending"; position: number; until: number; now: number }
    /** This browser did not keep its note of a lock, so the lock was not sent. */
    | { kind: "unkept" }
    /** Another tab is locking. */
    | { kind: "elsewhere" };
  /** The trips this press locked, and those the ledger had already. */
  locked: number[];
  already: number[];
};
const stopped = (answer: Lock["answer"]): Lock => ({ answer, locked: [], already: [] });

/** Whether these terms hash to this id. Terms that cannot be read do not. */
const sound = (id: string, terms: WaybillTerms) => {
  try {
    return waybillId(terms) === id;
  } catch {
    return false;
  }
};

type Desk = Pick<Office, "me" | "api" | "chain" | "secrets" | "signed" | "sealed">;
async function lock(
  { me, api, chain, secrets, signed, sealed }: Desk,
  route: string,
  want: Shipment,
): Promise<Lock> {
  const unmatched = stopped({ kind: "unmatched", with: "plan" });
  const astray = stopped({ kind: "unmatched", with: "ledger" });
  const { signer } = me;
  // The keys are those of the shipment the page asked for. An answer under another id would be given a new key, and
  // with it new nonces for trips that are locked already.
  if (want.id !== route) return stopped({ kind: "unmatched", with: "shipment" });
  // Each row is judged alone below, so two live rows for one trip would both be locked. A trip number is hashed to
  // the same bytes as 1 and as "1", so only whole numbers are compared.
  const live = liveTrips(want.trips);
  if (live.some((t) => !Number.isInteger(t.position) || t.position < 1)) return unmatched;
  if (new Set(live.map((t) => t.position)).size !== live.length) return unmatched;
  const waiting = live.filter(unlocked);
  if (want.shipper.address !== signer.address) return unmatched;
  if (waiting.some((t) => !t.carrier || !t.giver || !t.receiver)) return unmatched;
  const { key, box } = secrets(route, want);
  const id = sealedId(want, key);
  if (!id) return unmatched;
  // Every nonce comes from the shipment's id, and that from an order and stops the server returns. The id this
  // browser fixed at its first lock is the only one it signs for.
  const fixed = sealed.of(route);
  if (fixed && fixed !== id) return stopped({ kind: "unmatched", with: "sealed" });

  let answer = await api.get(route);
  if (!samePlan(answer, want)) return unmatched;
  if (!answer.shipmentId) answer = await api.seal(route, key, id);
  let mine = waiting.map((t) => t.position);
  const fits = (from: Shipment) => from.shipmentId === id && samePlan(from, want, mine);
  if (!fits(answer)) return unmatched;

  // The ledger is asked which tries of these trips it holds, whatever the server says about them. Its search reaches
  // back only as far as the node keeps events, so every waybill this browser keeps a note of is read by its id too.
  const [time, opened] = await Promise.all([chain.time(), chain.opened(signer.address)]);
  if (time.kind !== "ok") return stopped(time);
  if (opened.kind !== "ok") return stopped(opened);
  if (!opened.value.complete) return stopped({ kind: "partial" });
  const notes = signed.all().filter((note) => /^[0-9a-f]{64}$/.test(note.id));
  const held = await chain.read([...new Set([...opened.value.ids, ...notes.map((n) => n.id)])]);
  if (held.kind !== "ok") return stopped(held);
  if (held.value.some((w) => w && !sound(w.id, w.terms))) return astray;
  // A lock the ledger shows is marked as landed, so that it still counts when a node no longer returns it.
  const mark = (id: string) => {
    try {
      signed.keep({ id, landed: true });
    } catch {
      // Without the mark the note counts until its pickup time, as before.
    }
  };
  for (const note of notes)
    if (note.terms && !note.landed && held.value.some((w) => w?.id === note.id)) mark(note.id);
  const seen: Seen = {
    sponsor: signer.address,
    whole: opened.value.complete,
    ledger: held.value,
    signed: notes.flatMap(({ id, terms, landed }) =>
      terms && sound(id, terms) ? [{ id, terms, landed }] : [],
    ),
    wanted: notes.flatMap(({ next }) => next ?? []),
    now: time.value.at,
  };
  const termsOf = (t: Trip): WaybillTerms => ({
    nonce: tripNonce(key, id, t.position, t.attempt),
    sponsor: signer.address,
    carrier: t.carrier?.address as string,
    giver: t.giver?.address as string,
    receiver: t.receiver?.address as string,
    logger: loggerKey(loggerSeed(box, t.position, t.attempt)),
    pickup_fee: BigInt(t.terms.pickupFee),
    delivery_fee: BigInt(t.terms.deliveryFee),
    bonus: BigInt(t.terms.bonus),
    pickup_by: BigInt(t.terms.pickupBy),
    deliver_by: BigInt(t.terms.deliverBy),
    prove_secs: t.terms.proveSecs,
  });
  const found: [Trip, string][] = [];
  const todo: Trip[] = [];
  for (const t of waiting) {
    const next = nextTry(t.attempt, (attempt) => tripNonce(key, id, t.position, attempt), seen);
    if (next.kind === "stop") return astray;
    if (next.kind === "locked") {
      if (!sameDeal(next.waybill.terms, signer.address, t)) return astray;
      found.push([t, next.waybill.id]);
      continue;
    }
    // Other deadlines under the same nonce would be a second lock, if the first one still lands.
    if (next.kind === "again" && !sound(next.signed.id, termsOf(t)))
      return stopped({
        kind: "pending",
        position: t.position,
        until: Number(next.signed.terms.pickup_by),
        now: time.value.at,
      });
    todo.push(t);
  }
  for (const [t, waybill] of found)
    if (t.waybillId !== waybill) await api.link(route, t.position, t.attempt, waybill);
  const already = found.map(([t]) => t.position);
  mine = todo.map((t) => t.position);

  // A plan's deadlines count from the lock. The real ones are written down before anything is signed.
  for (const t of todo) {
    if (isClock(t.terms.pickupBy)) continue;
    const { pickupBy, deliverBy } = t.terms;
    t.terms = {
      ...t.terms,
      pickupBy: time.value.at + pickupBy,
      deliverBy: time.value.at + deliverBy,
    };
    const { attempt, terms } = t;
    const plan = { attempt, terms, newCarrier: false, giver: "stop" } as const;
    if (!fits(await api.saveTrip(route, t.position, plan))) return unmatched;
  }
  const opens = todo.map((t) => {
    const terms = termsOf(t);
    return { position: t.position, attempt: t.attempt, terms, waybill: waybillId(terms) };
  });
  for (const { position, attempt, waybill } of opens) {
    const linked = await api.link(route, position, attempt, waybill);
    const trip = liveTrips(linked.trips).find((t) => t.position === position);
    if (!fits(linked) || trip?.waybillId !== waybill) return unmatched;
  }

  const locked: number[] = [];
  // The shipment id is fixed in this browser before its first lock. Without that, nothing is sent.
  if (opens.length && !fixed)
    try {
      sealed.keep(route, id);
      if (sealed.of(route) !== id) throw new Error("not kept");
    } catch {
      return { answer: { kind: "unkept" }, locked, already };
    }
  for (const { position, terms, waybill } of opens) {
    // Whether this press makes the note. An earlier send of the same waybill may still land, and its note is not
    // this press's to take back.
    const fresh = !notes.some((note) => note.id === waybill && note.terms);
    // The browser notes what it is about to sign. Without the note, nothing is sent.
    try {
      signed.keep({ id: waybill, terms });
    } catch {
      return { answer: { kind: "unkept" }, locked, already };
    }
    const sent = await chain.send({ kind: "open", terms }, { payer: signer, signers: [] });
    if (sent.kind === "ok") locked.push(position);
    // The contract has these very terms, so the trip is locked.
    else if (sent.kind === "refused" && sent.code === 302) already.push(position);
    else {
      // A lost answer is looked up before anything else is sent.
      const landed = await chain.read([waybill]);
      if (landed.kind === "ok" && landed.value[0]) {
        locked.push(position);
        mark(waybill);
        continue;
      }
      // A call that certainly did not land leaves no note, if nothing sent before it can still land. A silent one
      // may still land, and its note stays.
      if (fresh && landed.kind === "ok" && sent.kind !== "silent") signed.drop(waybill);
      return { answer: sent, locked, already };
    }
    mark(waybill);
  }
  return { answer: { kind: "ok", value: null }, locked, already };
}

const going = new Set<string>();
/**
 * Seals the shipment if it is new, writes the deadlines, registers each waybill, then opens them one after another.
 * route is the shipment the page asked for, and shown is the answer on the page when the shipper pressed. Null when
 * this page is already locking it: one press sends once.
 */
export function lockTrips(office: Desk, route: string, shown: Shipment): Promise<Lock> | null {
  if (going.has(route)) return null;
  going.add(route);
  const work = () => lock(office, route, structuredClone(shown));
  const locks = globalThis.navigator?.locks;
  const run = async (): Promise<Lock> =>
    locks
      ? await locks.request(`steed.ship/${route}/lock`, { ifAvailable: true }, (free) =>
          free ? work() : stopped({ kind: "elsewhere" }),
        )
      : work();
  return run().finally(() => going.delete(route));
}
