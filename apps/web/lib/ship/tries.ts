// Which try of a trip may be locked next. The Steed server is an index, so the try number it names is only compared
// here with what the ledger holds and with what this browser signed. No trip is locked twice on the server's word.
import type { Waybill, WaybillTerms } from "@steed/sdk/waybill-types";

/** A reader looks for tries 0 to 15 of a trip. */
export const TRIES = 16;
/** What the page says when the ledger gave only part of the shipper's waybills. */
export const NOT_THE_WHOLE_LEDGER =
  "Stellar did not give the whole answer. Nothing was signed and nothing was sent. Try again in a minute.";

/**
 * A lock this browser signed. It is kept before it is sent, so it is known where the ledger's search does not reach.
 * landed: the ledger showed this waybill to this browser at least once.
 */
export type Signed = { id: string; terms: WaybillTerms; landed?: boolean };
export type Seen = {
  /** The shipper: the signer's own address. */
  sponsor: string;
  /** Whether the ledger's search for the shipper's waybills was complete. A half-read ledger is not an empty one. */
  whole: boolean;
  /** The waybills read from the ledger: every one the search found and every one this browser keeps a note of. */
  ledger: readonly (Waybill | null)[];
  signed: readonly Signed[];
  /** The nonces of the new tries the shipper asked for by pressing Replace, as this browser noted them. */
  wanted: readonly string[];
  /** The close time of the last ledger. */
  now: number;
};
export type Try =
  /** Sign new terms for this try. */
  | { kind: "open" }
  /** Send these very terms again and sign no others: this browser signed them, and they may still land. */
  | { kind: "again"; signed: Signed }
  /** The ledger holds this try. Sign nothing for it. */
  | { kind: "locked"; waybill: Waybill }
  /** Sign nothing. why names the first thing that does not agree. */
  | { kind: "stop"; why: string };

/**
 * What a lock may do for one trip. asked is the try the screen names, which came from the server. nonceOf gives the
 * nonce of each try of this trip. Every try from 0 to 15 is looked for among the shipper's waybills and this browser's
 * own locks. The next try is one more than the highest one found, or 0, and it is signed only when the ledger shows
 * the one before as Refunded and the shipper pressed Replace. Any other number is a mismatch.
 */
export function nextTry(asked: number, nonceOf: (attempt: number) => string, seen: Seen): Try {
  const stop = (why: string): Try => ({ kind: "stop", why });
  if (!seen.whole) return stop("half-read ledger");
  if (!Number.isInteger(asked) || asked < 0 || asked >= TRIES) return stop("try");
  const landed = new Map<string, Waybill>();
  for (const w of seen.ledger) if (w && w.terms.sponsor === seen.sponsor) landed.set(w.id, w);
  const unseen = new Map<string, Signed>();
  for (const s of seen.signed)
    if (s.terms.sponsor === seen.sponsor && !landed.has(s.id)) unseen.set(s.id, s);
  const tries = Array.from({ length: TRIES }, (_, attempt) => {
    const nonce = nonceOf(attempt);
    return {
      nonce,
      landed: [...landed.values()].filter((w) => w.terms.nonce === nonce),
      unseen: [...unseen.values()].filter((s) => s.terms.nonce === nonce),
    };
  });
  let highest = -1;
  for (const [attempt, found] of tries.entries())
    if (found.landed.length + found.unseen.length > 0) highest = attempt;
  if (asked < highest || asked > highest + 1) return stop("try");

  const mine = tries[asked];
  if (!mine || mine.landed.length > 1) return stop("twin");
  const [waybill] = mine.landed;
  if (waybill) return waybill.state === "Refunded" ? stop("refunded try") : { kind: "locked", waybill };
  // A lock the ledger once showed did land. A node that no longer returns it does not make the try free again.
  if (mine.unseen.some((s) => s.landed)) return stop("lost waybill");
  // The contract refuses terms whose pickup time has passed, so a lock that never landed can no longer land.
  const alive = mine.unseen.filter((s) => s.terms.pickup_by > BigInt(seen.now));
  if (alive.length > 1) return stop("twin");
  if (alive[0]) return { kind: "again", signed: alive[0] };
  if (asked === 0) return { kind: "open" };
  const before = tries[asked - 1]?.landed ?? [];
  if (before.length !== 1 || before[0]?.state !== "Refunded") return stop("try before");
  return seen.wanted.includes(mine.nonce) ? { kind: "open" } : stop("replace");
}
