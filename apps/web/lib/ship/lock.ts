// Locks the trips the shipper sees. Every term that is signed comes from the page at the moment of the press. The
// server is told and asked, and an answer that differs from the page ends the press before anything is signed.
import { loggerSeed, tripNonce } from "@steed/sdk/shipment";
import type { Shipment } from "@steed/sdk/shipment-wire";
import { waybillId } from "@steed/sdk/waybill";
import type { Answer, WaybillTerms } from "@steed/sdk/waybill-types";
import { isClock, liveTrips, unlocked } from "./board";
import { loggerKey, sameDeal, samePlan, sealedId } from "./matches";
import type { Office } from "./office";

export type Lock = {
  /** unmatched: the server's answer was not the plan on the page. elsewhere: another tab is locking. */
  answer: Answer<null> | { kind: "unmatched" } | { kind: "elsewhere" };
  /** The trips this press locked, and those the ledger had already. */
  locked: number[];
  already: number[];
};
const stopped = (answer: Lock["answer"]): Lock => ({ answer, locked: [], already: [] });

async function lock(
  { me, api, chain, secrets }: Pick<Office, "me" | "api" | "chain" | "secrets">,
  want: Shipment,
): Promise<Lock> {
  const unmatched = stopped({ kind: "unmatched" });
  const { signer } = me;
  const waiting = liveTrips(want.trips).filter(unlocked);
  if (want.shipper.address !== signer.address) return unmatched;
  if (waiting.some((t) => !t.carrier || !t.giver || !t.receiver)) return unmatched;
  const { key, box } = secrets(want);
  const id = sealedId(want, key);
  if (!id) return unmatched;

  let answer = await api.get(want.id);
  if (!samePlan(answer, want)) return unmatched;
  if (!answer.shipmentId) answer = await api.seal(want.id, key, id);
  let mine = waiting.map((t) => t.position);
  const fits = (from: Shipment) => from.shipmentId === id && samePlan(from, want, mine);
  if (!fits(answer)) return unmatched;

  // The ledger is asked which of these tries it already has, whatever the server says about them.
  const [time, opened] = await Promise.all([chain.time(), chain.opened(signer.address)]);
  if (time.kind !== "ok") return stopped(time);
  if (opened.kind !== "ok") return stopped(opened);
  const held = await chain.read(opened.value.ids);
  if (held.kind !== "ok") return stopped(held);
  const nonceOf = (t: (typeof waiting)[number]) => tripNonce(key, id, t.position, t.attempt);
  const already: number[] = [];
  for (const t of waiting) {
    const w = held.value.find((each) => each?.terms.nonce === nonceOf(t));
    if (!w) continue;
    if (!sameDeal(w.terms, signer.address, t)) return unmatched;
    if (t.waybillId !== w.id) await api.link(want.id, t.position, t.attempt, w.id);
    already.push(t.position);
  }
  const todo = waiting.filter((t) => !already.includes(t.position));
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
    if (!fits(await api.saveTrip(want.id, t.position, plan))) return unmatched;
  }
  const opens = todo.map((t) => {
    const terms: WaybillTerms = {
      nonce: nonceOf(t),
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
    };
    return { position: t.position, attempt: t.attempt, terms, waybill: waybillId(terms) };
  });
  for (const { position, attempt, waybill } of opens) {
    const linked = await api.link(want.id, position, attempt, waybill);
    const trip = liveTrips(linked.trips).find((t) => t.position === position);
    if (!fits(linked) || trip?.waybillId !== waybill) return unmatched;
  }

  const locked: number[] = [];
  for (const { position, terms, waybill } of opens) {
    const sent = await chain.send({ kind: "open", terms }, { payer: signer, signers: [] });
    if (sent.kind === "ok") locked.push(position);
    // The contract has these very terms, so the trip is locked.
    else if (sent.kind === "refused" && sent.code === 302) already.push(position);
    else {
      // A lost answer is looked up before anything else is sent.
      const seen = await chain.read([waybill]);
      if (seen.kind !== "ok" || !seen.value[0]) return { answer: sent, locked, already };
      locked.push(position);
    }
  }
  return { answer: { kind: "ok", value: null }, locked, already };
}

const going = new Set<string>();
/**
 * Seals the shipment if it is new, writes the deadlines, registers each waybill, then opens them one after another.
 * Null when this page is already locking it: one press sends once.
 */
export function lockTrips(
  office: Pick<Office, "me" | "api" | "chain" | "secrets">,
  shown: Shipment,
): Promise<Lock> | null {
  if (going.has(shown.id)) return null;
  going.add(shown.id);
  const work = () => lock(office, structuredClone(shown));
  const locks = globalThis.navigator?.locks;
  const run = async (): Promise<Lock> =>
    locks
      ? await locks.request(`steed.ship/${shown.id}/lock`, { ifAvailable: true }, (free) =>
          free ? work() : stopped({ kind: "elsewhere" }),
        )
      : work();
  return run().finally(() => going.delete(shown.id));
}
