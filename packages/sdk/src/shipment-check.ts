// SPDX-License-Identifier: Apache-2.0
// The reader's check, protocol 13.3: are these waybills one shipment, in order, with no gap in custody, and did the
// box reach the stop the shipper named? It needs a link and three reads of the ledger. It trusts no server, and it
// moves nothing.
import { shipmentId as idOf, type ShipmentLink, tripNonce } from "./shipment";
import { waybillId } from "./waybill";
import { type Chain, WAYBILL_PIN, type Waybill } from "./waybill-types";

export type Verdict = "holds" | "does-not-hold" | "cannot-check";
export type ShipmentCheck = {
  /** arrived: one shipment, no gap, at the destination. so-far: no gap, and not there. unread: the ledger did not answer. */
  state: "arrived" | "so-far" | "fails" | "unread";
  rows: Record<
    "onLedger" | "oneShipment" | "custody" | "destination" | "money" | "results" | "hidden",
    Verdict
  >;
  /** Every waybill that belongs, by trip and try. index counts trips from 1, attempt counts tries from 0. */
  tries: { index: number; attempt: number; waybill: Waybill }[];
  /** Who signed for the box last, and the ledger's time of that signature. Null before the first pickup. */
  box: { with: string; since: number } | null;
  faults: string[];
  notes: string[];
  /** Waybills the link lists that take no part, and why. */
  dropped: { id: string; why: string }[];
};
type Try = ShipmentCheck["tries"][number];

// The most trips, and tries of one trip, a nonce is tested against.
const TRIPS = 32;
const TRIES = 16;
// The contract takes no delivery in the first 15 seconds after a pickup.
const SHORTEST = 15;
const NOT_THERE = "Not on the ledger";
const NOT_ITS_ID = "The terms do not make this id";
const QUIET = { kind: "silent" } as const;

function unchecked(
  state: ShipmentCheck["state"],
  faults: string[] = [],
  rows: Partial<ShipmentCheck["rows"]> = {},
): ShipmentCheck {
  const none = "cannot-check";
  return {
    state,
    rows: {
      onLedger: none,
      oneShipment: none,
      custody: none,
      destination: none,
      money: none,
      results: none,
      hidden: none,
      ...rows,
    },
    tries: [],
    box: null,
    faults,
    notes: [],
    dropped: [],
  };
}
/** The stored values fit one another, as the contract's own rules leave them. Then its money is where the state says. */
function fits(w: Waybill) {
  const { picked_at: picked, delivered_at: delivered, closed_at: closed, terms } = w;
  const proveBy = delivered + terms.prove_secs;
  const moved = picked > 0 && picked < Number(terms.pickup_by);
  const signed = moved && delivered >= picked + SHORTEST && delivered < Number(terms.deliver_by);
  if (w.state === "Cold" || w.state === "Warm")
    return signed && closed >= delivered && closed < proveBy && w.root !== null;
  if (w.root !== null) return false;
  if (w.state === "Open") return !picked && !delivered && !closed;
  if (w.state === "Moving") return moved && !delivered && !closed;
  if (w.state === "Delivered") return signed && !closed;
  if (delivered) return signed && closed >= proveBy;
  if (picked) return moved && closed >= Number(terms.deliver_by);
  return closed > 0;
}

/**
 * Check a shipment from its link alone. contract is the reader's own pin: the link's contract is compared with it
 * and never adopted. Waybills the search finds are checked with the link's own, and the link is said to have left
 * them out. No answer from the ledger is "unread". It is never a fault of the shipment.
 */
export async function checkShipment(
  shipmentId: string,
  link: ShipmentLink,
  chain: Pick<Chain, "time" | "read" | "opened">,
  contract: string = WAYBILL_PIN.contract,
): Promise<ShipmentCheck> {
  const refuse = (why: string) => unchecked("fails", [why], { oneShipment: "does-not-hold" });
  if (link.contract !== contract) return refuse("The link names another contract");
  const listed = [...new Set(link.waybillIds)];
  const nonces = new Map<string, [number, number]>();
  try {
    if (idOf(link) !== shipmentId) return refuse("The link's parts do not make this shipment id");
    if (!listed.length || listed.some((id) => !/^[a-f0-9]{64}$/.test(id))) throw Error("Invalid id");
    for (let index = 1; index <= TRIPS; index++)
      for (let attempt = 0; attempt < TRIES; attempt++)
        nonces.set(tripNonce(link.key, shipmentId, index, attempt), [index, attempt]);
  } catch {
    return refuse("The link is damaged");
  }

  const [time, first, search] = await Promise.all([
    chain.time().catch(() => QUIET),
    chain.read(listed).catch(() => QUIET),
    chain.opened(link.sponsor).catch(() => QUIET),
  ]);
  // The address holds other code or other settings than this reader's own pin.
  if (first.kind === "failed")
    return unchecked("fails", ["The contract is not the one this reader knows"], {
      onLedger: "does-not-hold",
    });
  if (time.kind !== "ok" || first.kind !== "ok") return unchecked("unread");
  const now = time.value.at;

  // 1. Which waybills belong.
  const tries: Try[] = [];
  const faults: string[] = [];
  const notes: string[] = [];
  const dropped: ShipmentCheck["dropped"] = [];
  const made = (waybill: Waybill) => {
    try {
      return waybillId(waybill.terms, contract);
    } catch {
      return null;
    }
  };
  const admit = (id: string, waybill: Waybill | null | undefined, searched: boolean) => {
    const place = waybill ? nonces.get(waybill.terms.nonce) : undefined;
    const why = !waybill
      ? NOT_THERE
      : made(waybill) !== id
        ? NOT_ITS_ID
        : waybill.terms.sponsor !== link.sponsor
          ? `Another company opened it: ${waybill.terms.sponsor}`
          : place
            ? null
            : "Its nonce belongs to no trip of this shipment";
    if (waybill && place && why === null) {
      tries.push({ index: place[0], attempt: place[1], waybill: { ...waybill, id } });
      if (searched)
        notes.push(`The link did not list trip ${place[0]}, try ${place[1] + 1}. The search found it`);
    } else if (!searched) dropped.push({ id, why: why ?? NOT_THERE });
  };
  listed.forEach((id, n) => {
    admit(id, first.value[n], false);
  });

  // 2. The search for waybills the link leaves out. It proves nothing is hidden only when every range was read
  // to its end and it reaches back far enough to hold the link's own waybills. A waybill named in an Opened event
  // exists, so a read that does not hold it is older than the search. That is no answer. It is not a fault.
  let hidden: Verdict = "cannot-check";
  if (search.kind === "ok") {
    const seen = new Set(search.value.ids);
    if (listed.some((id, n) => seen.has(id) && !first.value[n])) return unchecked("unread");
    const fresh = [...seen].filter((id) => !listed.includes(id));
    const more = fresh.length ? await chain.read(fresh).catch(() => QUIET) : null;
    const found = more === null ? [] : more.kind === "ok" ? more.value : null;
    if (found && fresh.every((_, n) => found[n])) {
      const shown = tries.length;
      const covered = tries.every((t) => seen.has(t.waybill.id));
      fresh.forEach((id, n) => {
        admit(id, found[n], true);
      });
      if (tries.length > shown) hidden = "does-not-hold";
      else if (search.value.complete && covered && shown) hidden = "holds";
    }
  }
  if (!tries.length) faults.push("None of these waybills belongs to this shipment");

  // 3. Twins, missing numbers, offers still open.
  tries.sort(
    (a, b) => a.index - b.index || a.attempt - b.attempt || (a.waybill.id < b.waybill.id ? -1 : 1),
  );
  tries.forEach((a, n) => {
    for (const b of tries.slice(n + 1))
      if (a.index === b.index && a.attempt === b.attempt)
        // A twin the box never moved on changes nothing. Two that were both picked up cannot both be the trip.
        (a.waybill.picked_at && b.waybill.picked_at ? faults : notes).push(
          `Two waybills claim to be trip ${a.index}, try ${a.attempt + 1}`,
        );
  });
  const top = Math.max(0, ...tries.map((t) => t.index));
  for (let index = 1; index <= top; index++) {
    const of = tries.filter((t) => t.index === index);
    const highest = of.at(-1)?.attempt ?? -1;
    if (!of.length) faults.push(`Trip ${index} is not shown`);
    for (let attempt = 0; attempt < highest; attempt++)
      if (!of.some((t) => t.attempt === attempt))
        faults.push(`Trip ${index}, try ${attempt + 1} is not shown`);
    for (const t of of)
      if (t.attempt < highest && t.waybill.state === "Open" && now < Number(t.waybill.terms.pickup_by))
        notes.push(`Trip ${index}, try ${t.attempt + 1} was replaced but not withdrawn`);
  }
  const roles = new Map([[link.sponsor, new Set(["shipper"])]]);
  const role = (address: string, name: string) =>
    roles.set(address, (roles.get(address) ?? new Set()).add(name));
  for (const { waybill } of tries) {
    role(waybill.terms.carrier, "carrier");
    role(waybill.terms.giver, "stop");
    role(waybill.terms.receiver, "stop");
  }
  for (const [address, held] of roles)
    if (held.size > 1)
      notes.push(`One address has ${held.size} roles (${[...held].join(", ")}): ${address}`);
  if (new Set(tries.map((t) => t.waybill.terms.logger)).size < tries.length)
    notes.push("Two trips name one logger");
  const beforeWalk = faults.length;

  // 4. The custody walk, in the order of the ledger's own pickup times. Two pickups in one second go by trip number.
  let holder = link.origin;
  let last = 0;
  let index = 0;
  let before = null as Waybill | null;
  const moved = tries
    .filter((t) => t.waybill.picked_at)
    .sort((a, b) => a.waybill.picked_at - b.waybill.picked_at || a.index - b.index);
  for (const t of moved) {
    const w = t.waybill;
    const name = `Trip ${t.index}, try ${t.attempt + 1}`;
    const undelivered = before !== null && !before.delivered_at;
    // A carrier that still holds the box after its own waybill ran out cannot be named as the giver of the next.
    const restart =
      before !== null &&
      undelivered &&
      w.terms.carrier === holder &&
      t.index === index &&
      (w.terms.giver === before.terms.giver || w.terms.giver === link.sponsor);
    if (w.terms.giver !== holder && !restart)
      faults.push(`Gap before ${name}: the box was with ${holder}, but ${w.terms.giver} handed it over`);
    if (w.picked_at < last)
      faults.push(
        `${name} is out of order: picked up at ${w.picked_at}, before the last signature at ${last}`,
      );
    if (t.index !== (before === null ? 1 : undelivered ? index : index + 1))
      faults.push(
        `${name} came after trip ${index}${undelivered ? ", which was not delivered" : ""}. The numbers are wrong or a trip is not shown`,
      );
    if (before !== null && undelivered && Number(before.terms.deliver_by) > w.picked_at)
      faults.push(`Two trips were live for one box before ${name}`);
    if (restart) notes.push(`${name} is a restart. The same carrier kept the box`);
    if (before !== null && !undelivered && w.picked_at === last)
      notes.push(`${name} was picked up in the same ledger second as the delivery before it`);
    holder = w.delivered_at ? w.terms.receiver : w.terms.carrier;
    last = w.delivered_at || w.picked_at;
    index = t.index;
    before = w;
  }

  // 5. Nothing missing at the end: the last signature is the destination's.
  const reached = holder === link.destination && !!before?.delivered_at;
  const hold = (yes: boolean): Verdict => (yes && tries.length ? "holds" : "does-not-hold");
  return {
    state: faults.length ? "fails" : reached ? "arrived" : "so-far",
    rows: {
      onLedger: hold(!dropped.some((d) => d.why === NOT_THERE || d.why === NOT_ITS_ID)),
      oneShipment: hold(beforeWalk === 0),
      custody: hold(faults.length === beforeWalk),
      destination: hold(reached),
      money: hold(tries.every((t) => fits(t.waybill))),
      // Each state was read from the pinned contract's own entry.
      results: hold(true),
      hidden,
    },
    tries,
    box: before ? { with: holder, since: last } : null,
    faults,
    notes,
    dropped,
  };
}
