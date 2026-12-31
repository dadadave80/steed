// Stand-ins for the private part of the Steed server and for a browser's shelf, kept in memory. For tests and for the
// fake build. The server's own cases run against both (packages/shipments/test/private-both.test.ts), so what holds
// here holds there. Only the daily counters are missing.
import { hashParts } from "@steed/schema";
import { boxLength, isRef, STEPS } from "@steed/sdk/private";
import type {
  InviteFacts,
  MySeat,
  OrderFacts,
  Outcome,
  PrivateReader,
  PrivateWire,
  ReportFacts,
  TripFacts,
} from "@steed/sdk/private-wire";
import type { Ledger, Terms } from "@steed/sdk/shipment-wire";
import { isHeld } from "@steed/sdk/stop-address";
import type { Chain, Waybill } from "@steed/sdk/waybill-types";
import { StrKey } from "@stellar/stellar-sdk";
import type { Held } from "../agreed";
import { StoreFault } from "../store";
import { ShipFault } from "../types";
import type { Book, Shelf } from "./book";

/** What a browser keeps of private orders besides its book. The pretend build has it with its other secrets. */
export type ShelfState = {
  shipments: { [ref: string]: Held & { order: string } };
  loggers?: { [place: string]: string };
};
export const emptyBook = (): Book => ({ names: {}, written: {}, taken: {}, named: [] });
/**
 * A browser of its own. secrets: the companies that it made, by address. keeps: false for one that keeps nothing. What
 * goes in and comes out is a copy, as from storage.
 */
export function memoryShelf(
  secrets: { [address: string]: string } = {},
  {
    state = { shipments: {} },
    book = emptyBook(),
    keeps = () => true,
    changed = () => {},
  }: { state?: ShelfState; book?: Book; keeps?: () => boolean; changed?: () => void } = {},
): Shelf {
  const kept = <T>(write: () => T): T => {
    if (!keeps()) throw new StoreFault();
    const answer = write();
    changed();
    return answer;
  };
  return {
    held: (ref) => structuredClone(state.shipments[ref]),
    hold: (ref, held) =>
      kept(() => {
        if (held) state.shipments[ref] = structuredClone(held);
        else delete state.shipments[ref];
      }),
    logger: (ref, position, seed) =>
      kept(() => {
        state.loggers = { ...state.loggers, [`${ref}/${position}`]: seed };
      }),
    book: () => structuredClone(book),
    change(edit) {
      const next = structuredClone(book);
      edit(next);
      return kept(() => structuredClone(Object.assign(book, next)));
    },
    secret: (address) => secrets[address] ?? null,
  };
}

type Seat = {
  slot: string;
  round: number;
  digest: string;
  page: string;
  pageRevision: number;
  expiresAt: number;
  company: string | null;
  signs: string | null;
  reply: string | null;
  kept: string | null;
  acceptedAt: number | null;
  removedAt: number | null;
};
type Taken = Seat & { company: string; reply: string; acceptedAt: number };
type Order = {
  ref: string;
  shipper: string;
  read: string;
  full: { revision: number; box: string } | null;
  result: { digest: string; box: string; trips: number } | null;
  revision: number;
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
  seats: Seat[];
  trips: TripFacts[];
  reports: ReportFacts[];
};
/** Everything the private part of a pretend server remembers. */
export type WireState = { orders: Order[] };
/** What the older part knows about a company's name. uses: an older order still needs it. */
export type Older = { names: Map<string, string>; uses(address: string): boolean };
export type FakeWire = {
  as(address: string): PrivateWire;
  reader: PrivateReader;
  dump(): WireState;
};
type Ground = Pick<Chain, "read" | "time"> & {
  now(): number;
  /** The faucet's stand-in. */
  fund?(address: string, stroops: bigint): void;
};

const DAY = 86_400;
const IDLE = 7 * DAY;
const INVITE = 72 * 3_600;
const KEEP = 30 * DAY;
/** How long a registered waybill that is not on the ledger stays with the browser that registered it. */
const HOLD = 600;
const PAGE = 20;
const MOST = {
  characters: 300_000,
  invitations: 60,
  invitedAtOnce: 13,
  pagesAtOnce: 60,
  tries: 12,
  reports: 24,
  reportsEach: 4,
};
const no = (status: number, code: string, message: string, retryable = false) =>
  new ShipFault(status, code, message, retryable);
const bad = () => no(400, "BAD_REQUEST", "This request does not fit.");
const none = () => no(404, "NOT_FOUND", "There is no such order.");
const applied = () => no(409, "ALREADY_APPLIED", "This was done already.");
const stale = () => no(409, "STALE_REVISION", "This changed somewhere else. Load it again.");
const full = () => no(429, "LIMIT_EXCEEDED", "This order has too many of these.");
const pending = () => no(409, "OPERATION_PENDING", "This waybill may still land.");
const quiet = () => no(503, "PENDING_CHAIN", "Stellar did not answer, so nothing was changed.", true);
const must = (fits: boolean) => {
  if (!fits) throw bad();
};

const digest = (text: string) => hashParts("", new TextEncoder().encode(text));
const isHex = (text: string) => /^[0-9a-f]{64}$/.test(text);
const isSlot = (slot: string) => /^(carrier:[1-6]|stop:[0-6])$/.test(slot);
const between = (n: number, from: number, to: number) => Number.isInteger(n) && n >= from && n <= to;
const isRound = (n: number) => between(n, 1, 60);
const isRevision = (n: number) => between(n, 1, 1_000_000);
const isTried = (t: { position: number; attempt: number }) =>
  between(t.position, 1, 6) && between(t.attempt, 0, 4);
const isAddress = (text: string) => StrKey.isValidContract(text) || StrKey.isValidEd25519PublicKey(text);
const once = <T>(all: readonly T[], name: (one: T) => string) =>
  new Set(all.map(name)).size === all.length;
/** Nobody can look into a box, so its first byte and its length are all there is to check. */
function isBox(kind: keyof typeof STEPS, box: string) {
  const whole = kind === "report" || kind === "kept";
  const steps = Array.from({ length: STEPS[kind] }, (_, n) => n + 1).filter(
    (n) => !whole || n === STEPS[kind],
  );
  return steps.some((n) => boxLength(n) === box.length) && /^A[Q-Za-f][A-Za-z0-9_-]+$/.test(box);
}
function isKept(text: string) {
  try {
    const kept = JSON.parse(text) as { credentialId?: unknown; mark?: unknown; box?: unknown };
    const { credentialId, mark, box } = kept;
    return (
      Object.keys(kept).sort().join() === "box,credentialId,mark" &&
      (credentialId === null || /^[A-Za-z0-9_-]{1,255}$/.test(String(credentialId))) &&
      /^[0-9a-f]{16}$/.test(String(mark)) &&
      typeof box === "string" &&
      isBox("kept", box) &&
      JSON.stringify(kept) === text
    );
  } catch {
    return false;
  }
}

const takenIn = (o: Order) =>
  o.seats.filter((s): s is Taken => s.company !== null && s.removedAt === null);
const addressOf = (s: { company: string; signs: string | null }) => s.signs ?? s.company;
const holderOf = (o: Order, slot: string) =>
  takenIn(o)
    .sort((a, b) => a.round - b.round)
    .findLast((s) => s.slot === slot);
const partiesOf = (t: Pick<TripFacts, "carrier" | "giver" | "receiver">) => [
  t.carrier,
  t.giver,
  t.receiver,
];
const newest = (o: Order) =>
  o.trips.filter((t) => !o.trips.some((x) => x.position === t.position && x.attempt > t.attempt));
const tried = (o: Order, at: { position: number; attempt: number }) =>
  o.trips.find((t) => t.position === at.position && t.attempt === at.attempt);
const same = (a: TripFacts, b: Pick<TripFacts, "waybillId" | "carrier" | "giver" | "receiver">) =>
  a.waybillId === b.waybillId && partiesOf(a).join() === partiesOf(b).join();
const isFinal = (t: TripFacts) => ["cold", "warm", "refunded"].includes(t.state ?? "");
const stopOf = (slot: string) => (slot.startsWith("stop:") ? Number(slot.slice(5)) : null);
/** The first and the last stop are part of the shipment's id, so they stay from the first registered waybill on. */
function isFixedEnd(o: Order, slot: string) {
  const n = stopOf(slot);
  if (n === null || !o.trips.length) return false;
  return n === 0 || takenIn(o).every((s) => (stopOf(s.slot) ?? 0) <= n);
}
function isTaken(o: Order, slot: string) {
  const [kind, place] = slot.split(":");
  const over =
    kind === "carrier" && newest(o).some((t) => t.position === Number(place) && t.state === "refunded");
  return !!holderOf(o, slot) && !over;
}
/** Whether a company may not have this place, or not with this address. The rules of the server's own clashes(). */
function clashes(o: Order, seat: Seat, me: string, signs: string | undefined) {
  const [kind, place] = seat.slot.split(":");
  const n = Number(place);
  const ids = signs === undefined ? [me] : [me, signs];
  const has = (slot: string) => {
    const other = holderOf(o, slot);
    return !!other && ids.some((a) => a === other.company || a === other.signs);
  };
  const strangers = o.seats.filter((s) => s !== seat && s.company !== me && s.signs !== null);
  if (strangers.some((s) => s.signs === signs || (s.removedAt === null && s.signs === me))) return true;
  const mine = takenIn(o).filter((s) => s.company === me && s !== seat);
  if (kind === "carrier")
    return (
      signs !== undefined ||
      me === o.shipper ||
      has(`stop:${n - 1}`) ||
      has(`stop:${n}`) ||
      mine.some((s) => s.signs !== null)
    );
  if (has(`carrier:${n}`) || has(`carrier:${n + 1}`)) return true;
  if (signs !== undefined) {
    if (me === o.shipper || [me, o.shipper, ...o.seats.map((s) => s.company)].includes(signs))
      return true;
    if (mine.some((s) => s.slot.startsWith("carrier"))) return true;
  }
  return mine.some((s) => s.slot.startsWith("stop") && addressOf(s) !== (signs ?? me));
}
function outcomeOf(trips: number, tries: readonly TripFacts[]): Outcome {
  const count = Math.max(trips, ...tries.map((t) => t.position));
  const last = Array.from({ length: count }, (_, n) =>
    tries
      .filter((t) => t.position === n + 1)
      .sort((a, b) => b.attempt - a.attempt)
      .at(0),
  );
  if (!last.every((t) => t && isFinal(t))) return "open";
  if (last.at(-1)?.deliveredAt == null) return "not-arrived";
  const cold = last.every((t) => t?.state === "cold");
  return cold && !tries.some((t) => t.pickedAt !== null && t.state !== "cold") ? "proven" : "not-proven";
}
const mySeat = (s: Taken, boxes = true): MySeat => ({
  slot: s.slot,
  round: s.round,
  signs: s.signs,
  page: boxes ? s.page : null,
  pageRevision: s.pageRevision,
  reply: boxes ? s.reply : null,
  kept: s.kept,
  acceptedAt: s.acceptedAt,
});
const termsOf = ({ terms: t }: Waybill): Terms => ({
  pickupFee: String(t.pickup_fee),
  deliveryFee: String(t.delivery_fee),
  bonus: String(t.bonus),
  pickupBy: Number(t.pickup_by),
  deliverBy: Number(t.deliver_by),
  proveSecs: t.prove_secs,
});

/** older: the part of the same pretend server that knows the older orders. */
export function fakeWire(
  chain: Ground,
  {
    state = { orders: [] },
    changed = () => {},
    older = { names: new Map(), uses: () => false },
    made = false,
  }: {
    state?: WireState;
    changed?: () => void;
    older?: Older;
    /** Whether a stop may answer with an address made for the order. */
    made?: boolean;
  } = {},
): FakeWire {
  let last: Pick<Ledger, "ledger" | "at"> = { ledger: null, at: null };

  const find = (ref: string) => state.orders.find((o) => o.ref === ref && o.expiresAt > chain.now());
  function own(ref: string, me: string) {
    const order = isRef(ref) ? find(ref) : undefined;
    if (order?.shipper !== me) throw none();
    return order;
  }
  function placesOf(o: Order | undefined, me: string) {
    const mine = o ? takenIn(o).filter((s) => s.company === me) : [];
    const shipper = o?.shipper === me;
    if (!o || (!shipper && !mine.length)) throw none();
    return { o, mine, shipper, addresses: new Set([...(shipper ? [me] : []), ...mine.map(addressOf)]) };
  }
  /** One change, whole or not at all. work answers "same" when there was nothing left to change. */
  function change(o: Order, work: (next: Order) => unknown) {
    const next = structuredClone(o);
    if (work(next) === "same") return;
    const size = [
      next.full?.box,
      next.result?.box,
      ...next.seats.flatMap((s) => [s.page, s.reply, s.kept]),
      ...next.reports.map((r) => r.box),
    ].reduce((sum, box) => sum + (box?.length ?? 0), 0);
    if (size > MOST.characters) throw full();
    next.revision++;
    next.updatedAt = chain.now();
    if (!next.trips.some((t) => t.state)) next.expiresAt = chain.now() + IDLE;
    state.orders.splice(state.orders.indexOf(o), 1, next);
    changed();
  }
  /** Brings registered tries up to date with the ledger. This is the only code that writes a try's state. */
  async function follow(orders: Order[], only?: (t: TripFacts) => boolean): Promise<Ledger> {
    const watched = orders.flatMap((o) => o.trips.filter((t) => !isFinal(t) && (!only || only(t))));
    if (!watched.length) return { stale: false, reason: null, ledger: null, at: null };
    const ids = [...new Set(watched.map((t) => t.waybillId))];
    const [time, read] = await Promise.all([chain.time(), chain.read(ids)]);
    if (time.kind !== "ok" || read.kind !== "ok") {
      const silent = [time, read].find((a) => a.kind === "silent");
      const busy = silent?.kind === "silent" && silent.why === "busy";
      return { stale: true, reason: busy ? "busy" : "down", ...last };
    }
    last = time.value;
    const found = new Map(read.value.flatMap((w) => (w ? [[w.id, w] as const] : [])));
    let lost = false;
    for (const { ref } of orders) {
      const o = state.orders.find((x) => x.ref === ref);
      if (!o) continue;
      let news = false;
      const trips = o.trips.flatMap((t) => {
        const w = found.get(t.waybillId);
        if (isFinal(t) || (only && !only(t))) return [t];
        if (!w) {
          lost ||= t.state !== null;
          return [t];
        }
        const here = w.state.toLowerCase() as NonNullable<TripFacts["state"]>;
        const [pickedAt, deliveredAt, closedAt] = [w.picked_at, w.delivered_at, w.closed_at].map(
          (at) => at || null,
        ) as [number | null, number | null, number | null];
        if (
          here === t.state &&
          pickedAt === t.pickedAt &&
          deliveredAt === t.deliveredAt &&
          closedAt === t.closedAt
        )
          return [t];
        news = true;
        const fits =
          w.terms.sponsor === o.shipper &&
          [w.terms.carrier, w.terms.giver, w.terms.receiver].join() === partiesOf(t).join();
        if (!t.state && !fits) return [];
        const seen = { seenLedger: time.value.ledger, seenAt: time.value.at };
        return [
          {
            ...t,
            state: here,
            terms: termsOf(w),
            logger: w.terms.logger,
            ...{ pickedAt, deliveredAt, closedAt, root: w.root },
            ...seen,
          },
        ];
      });
      if (!news) continue;
      const ends = trips.flatMap(({ terms }) =>
        terms ? [terms.deliverBy + terms.proveSecs + KEEP] : [],
      );
      Object.assign(o, {
        trips,
        revision: o.revision + 1,
        updatedAt: chain.now(),
        expiresAt: ends.length ? Math.max(...ends) : o.expiresAt,
      });
      changed();
    }
    return { stale: lost, reason: null, ...last };
  }
  const mayLand = (held: TripFacts, was: string | undefined) =>
    held.waybillId !== was && chain.now() - held.registeredAt < HOLD;
  /** For a change that depends on what the ledger says about these tries right now. */
  async function settle(o: Order, only: (t: TripFacts) => boolean) {
    if ((await follow([o], only)).stale) throw quiet();
  }

  function view(o: Order, me: string, ledger: Ledger, since: number | null): OrderFacts {
    const { mine, shipper, addresses } = placesOf(o, me);
    const trips = o.trips
      .filter((t) => shipper || partiesOf(t).some((a) => addresses.has(a)))
      .sort((a, b) => a.position - b.position || a.attempt - b.attempt);
    const sorted = <T extends Seat>(seats: T[]) =>
      [...seats].sort((a, b) => (a.slot < b.slot ? -1 : a.slot > b.slot ? 1 : a.round - b.round));
    return structuredClone({
      me,
      ref: o.ref,
      role: shipper ? "shipper" : "member",
      shipper: o.shipper,
      revision: o.revision,
      trips,
      ledger,
      createdAt: o.createdAt,
      updatedAt: o.updatedAt,
      expiresAt: o.expiresAt,
      mine: sorted(mine).map((s) => mySeat(s, since !== null)),
      ...(since !== null && {
        reports: o.reports.filter((r) => trips.some((t) => t.waybillId === r.waybillId)),
      }),
      ...(since !== null &&
        shipper && {
          seats: sorted(o.seats).map((s) => ({
            slot: s.slot,
            round: s.round,
            expiresAt: s.expiresAt,
            pageRevision: s.pageRevision,
            company: s.company,
            signs: s.signs,
            reply:
              (s.acceptedAt ?? -1) >= since || (s.company === me && s.removedAt === null)
                ? s.reply
                : null,
            acceptedAt: s.acceptedAt,
            removedAt: s.removedAt,
          })),
          fullRevision: o.full?.revision ?? 0,
        }),
    });
  }
  async function show(me: string, ref: string, since = 0) {
    const { o } = placesOf(isRef(ref) ? find(ref) : undefined, me);
    const ledger = await follow([o]);
    return view(placesOf(find(ref), me).o, me, ledger, since);
  }
  /** The invitation that a token opens, while its order lasts. */
  function invitation(token: string) {
    const known = isHex(token) ? digest(token) : "";
    const o = state.orders.find((x) => x.seats.some((s) => s.digest === known));
    const seat = o && find(o.ref)?.seats.find((s) => s.digest === known);
    if (!o || !seat || seat.removedAt !== null) throw none();
    return { o, seat };
  }
  function opened(token: string, me: string) {
    const { o, seat } = invitation(token);
    const mine = takenIn(o).find((s) => s.digest === seat.digest && s.company === me);
    if (!mine) throw none();
    return { ref: o.ref, seat: mySeat(mine) };
  }

  const as = (me: string): PrivateWire => ({
    async list(before) {
      const cursor = /^(\d{1,12})\.(p[0-9a-f]{32})$/.exec(before ?? "");
      must(before === undefined || !!cursor);
      const all = state.orders
        .filter((o) => find(o.ref) && (o.shipper === me || takenIn(o).some((s) => s.company === me)))
        .sort((a, b) => b.createdAt - a.createdAt || (a.ref < b.ref ? 1 : -1))
        .filter((o) => {
          if (!cursor) return true;
          const at = Number(cursor[1]);
          return o.createdAt < at || (o.createdAt === at && o.ref < (cursor[2] ?? ""));
        });
      const page = all.slice(0, PAGE);
      const ledger = await follow(page);
      const end = all.length > PAGE ? page.at(-1) : undefined;
      return {
        me,
        orders: page.flatMap(({ ref }) => {
          try {
            return [view(placesOf(find(ref), me).o, me, ledger, null)];
          } catch {
            return [];
          }
        }),
        next: end ? `${end.createdAt}.${end.ref}` : null,
        ledger,
      };
    },
    async create({ ref, read }) {
      must(isRef(ref) && isHex(read));
      const first = state.orders.find((o) => o.ref === ref);
      if (first) {
        if (first.shipper !== me) throw none();
        if (first.read !== read) throw no(409, "IDEMPOTENCY_CONFLICT", "This order exists already.");
      } else {
        if (state.orders.some((o) => o.read === read)) throw none();
        const now = chain.now();
        state.orders.push({
          ...{ ref, shipper: me, read, full: null, result: null, revision: 0 },
          ...{ createdAt: now, updatedAt: now, expiresAt: now + IDLE },
          ...{ seats: [], trips: [], reports: [] },
        });
        changed();
      }
      return show(me, ref);
    },
    async get(ref, since = 0) {
      must(between(since, 0, 999_999_999_999));
      return show(me, ref, since);
    },
    async remove(ref) {
      const o = own(ref, me);
      if (o.trips.length) throw applied();
      state.orders.splice(state.orders.indexOf(o), 1);
      changed();
    },
    async invite(ref, invites) {
      must(
        between(invites.length, 1, MOST.invitedAtOnce) &&
          once(invites, (i) => i.slot) &&
          invites.every(
            (i) =>
              isSlot(i.slot) &&
              isRound(i.round) &&
              isHex(i.digest) &&
              isRevision(i.revision) &&
              isBox("seat", i.box),
          ),
      );
      const before = own(ref, me);
      if (invites.some((i) => isTaken(before, i.slot))) await follow([before]);
      const made: { slot: string; expiresAt: number }[] = [];
      change(own(ref, me), (o) => {
        let fresh = 0;
        for (const { slot, round, digest: link, revision, box } of invites) {
          const rounds = o.seats.filter((s) => s.slot === slot);
          const again = rounds.find((s) => s.round === round && s.digest === link);
          if (again) {
            made.push({ slot, expiresAt: again.expiresAt });
            continue;
          }
          if (isTaken(o, slot)) throw applied();
          if (rounds.some((s) => s.round >= round)) throw bad();
          if (o.seats.length >= MOST.invitations) throw full();
          fresh++;
          for (const s of rounds)
            if (s.company === null && s.removedAt === null) s.removedAt = chain.now();
          if ([o, ...state.orders].some((x) => x.seats.some((s) => s.digest === link))) throw bad();
          const expiresAt = chain.now() + INVITE;
          o.seats.push({
            ...{ slot, round, digest: link, page: box, pageRevision: revision, expiresAt },
            ...{ company: null, signs: null, reply: null, kept: null },
            ...{ acceptedAt: null, removedAt: null },
          });
          made.push({ slot, expiresAt });
        }
        return fresh ? undefined : "same";
      });
      return made;
    },
    async uninvite(ref, slot, round) {
      must(isSlot(slot) && isRound(round));
      const before = own(ref, me);
      const latest = newest(before).map((t) => t.waybillId);
      const placed = before.seats.some(
        (s) => s.slot === slot && s.round === round && s.removedAt === null,
      );
      if (placed) await settle(before, (t) => latest.includes(t.waybillId));
      change(own(ref, me), (o) => {
        const seat = o.seats.find((s) => s.slot === slot && s.round === round);
        if (!seat || seat.removedAt !== null) return "same";
        if (seat.company !== null) {
          const address = seat.signs ?? seat.company;
          const named = newest(o).some((t) => t.state !== "refunded" && partiesOf(t).includes(address));
          if (named || isFixedEnd(o, slot)) throw applied();
        }
        seat.removedAt = chain.now();
      });
    },
    async pages(ref, { full: all, seats }) {
      must(
        (!!all || !!seats) &&
          (!all || (isRevision(all.revision) && isBox("full", all.box))) &&
          (!seats ||
            (between(seats.length, 1, MOST.pagesAtOnce) &&
              once(seats, (p) => `${p.slot}/${p.round}`) &&
              seats.every(
                (p) =>
                  isSlot(p.slot) && isRound(p.round) && isRevision(p.revision) && isBox("seat", p.box),
              ))),
      );
      change(own(ref, me), (o) => {
        let written = 0;
        const isNew = (
          held: number,
          box: string | undefined,
          page: { revision: number; box: string },
        ) => {
          if (page.revision > held) return true;
          if (page.revision === held && page.box === box) return false;
          throw stale();
        };
        if (all && isNew(o.full?.revision ?? 0, o.full?.box, all)) {
          written++;
          o.full = { ...all };
        }
        for (const page of seats ?? []) {
          const seat = o.seats.find((s) => s.slot === page.slot && s.round === page.round);
          if (!seat || seat.removedAt !== null) continue;
          if (!isNew(seat.pageRevision, seat.page, page)) continue;
          written++;
          Object.assign(seat, { page: page.box, pageRevision: page.revision });
        }
        return written ? undefined : "same";
      });
    },
    async waybill(ref, { was, ...w }) {
      must(isTried(w) && isHex(w.waybillId) && partiesOf(w).every(isAddress));
      must(was === undefined || isHex(was));
      const before = own(ref, me);
      const looked = tried(before, w)?.waybillId;
      const priorTry = { position: w.position, attempt: w.attempt - 1 };
      const held = tried(before, w);
      if (!held || !same(held, w)) {
        const about = [held, tried(before, priorTry)].flatMap((t) => t?.waybillId ?? []);
        await settle(before, (t) => about.includes(t.waybillId));
      }
      change(own(ref, me), (o) => {
        const now = tried(o, w);
        if (now && same(now, w)) {
          // It is about to be sent again, so its time begins anew.
          const kept = tried(own(ref, me), w);
          if (kept && !kept.state) kept.registeredAt = chain.now();
          changed();
          return "same";
        }
        if (now?.state) throw applied();
        if (now && now.waybillId !== looked) throw stale();
        if (now && mayLand(now, was)) throw pending();
        if (w.attempt > 0 && tried(o, priorTry)?.state !== "refunded") throw bad();
        if (!now && o.trips.length >= MOST.tries) throw full();
        const known = new Set([o.shipper, ...takenIn(o).map(addressOf)]);
        must(partiesOf(w).every((a) => known.has(a)));
        o.trips = o.trips.filter((t) => t !== now);
        if (o.trips.some((t) => t.waybillId === w.waybillId)) throw applied();
        const { position, attempt, waybillId, carrier, giver, receiver } = w;
        o.trips.push({
          ...{ position, attempt, waybillId, carrier, giver, receiver, registeredAt: chain.now() },
          ...{ state: null, terms: null, logger: null, pickedAt: null, deliveredAt: null },
          ...{ closedAt: null, root: null, seenLedger: null, seenAt: null },
        });
      });
      return show(me, ref);
    },
    async forgetWaybill(ref, { was, ...at }) {
      must(isTried(at) && (was === undefined || isHex(was)));
      const before = own(ref, me);
      const looked = tried(before, at)?.waybillId;
      if (looked) await settle(before, (t) => t.waybillId === looked);
      change(own(ref, me), (o) => {
        const now = tried(o, at);
        if (!now) return "same";
        if (now.state) throw applied();
        if (now.waybillId !== looked) throw stale();
        if (mayLand(now, was)) throw pending();
        o.trips = o.trips.filter((t) => t !== now);
      });
      return show(me, ref);
    },
    async report(ref, { position, attempt, waybillId, box }) {
      must(isTried({ position, attempt }) && isHex(waybillId) && isBox("report", box));
      const { o: before } = placesOf(isRef(ref) ? find(ref) : undefined, me);
      const unseen = tried(before, { position, attempt });
      const silent =
        unseen?.state === null &&
        (await follow([before], (t) => t.waybillId === unseen.waybillId)).stale;
      const { o: now } = placesOf(find(ref), me);
      let filed: ReportFacts | undefined;
      change(now, (o) => {
        const { addresses } = placesOf(o, me);
        const trip = tried(o, { position, attempt });
        const signer = trip && [trip.giver, trip.receiver].find((a) => addresses.has(a));
        if (!signer || trip.waybillId !== waybillId) throw bad();
        if (!trip.state) throw silent ? quiet() : bad();
        const id = digest(box);
        const first = o.reports.find((r) => r.id === id);
        if (first) {
          must(first.signer === signer && first.waybillId === waybillId);
          filed = first;
          return "same";
        }
        const own = o.reports.filter((r) => r.waybillId === waybillId && r.signer === signer);
        if (o.reports.length >= MOST.reports || own.length >= MOST.reportsEach) throw full();
        filed = { id, position, attempt, waybillId, signer, box, createdAt: chain.now() };
        o.reports.push(filed);
      });
      if (!filed) throw bad();
      return structuredClone(filed);
    },
    async accept({ token, reply, signs, kept, held }) {
      must(
        isHex(token) &&
          isBox("reply", reply) &&
          (signs === undefined) === (kept === undefined) &&
          (signs === undefined || StrKey.isValidEd25519PublicKey(signs)) &&
          (kept === undefined || (kept.length <= 2_000 && isKept(kept))) &&
          (held === undefined || (signs !== undefined && /^[A-Za-z0-9+/]{86}==$/.test(held))) &&
          (signs === undefined || made),
      );
      const found = invitation(token);
      if (found.seat.company !== null && found.seat.company !== me) throw none();
      if (found.seat.company === null && found.seat.expiresAt <= chain.now())
        throw no(409, "EXPIRED", "This invitation ran out.");
      change(found.o, (o) => {
        const seat = o.seats.find((s) => s.digest === found.seat.digest);
        if (!seat) throw none();
        if (seat.reply === reply && seat.signs === (signs ?? null) && seat.kept === (kept ?? null))
          return "same";
        if (signs !== undefined && signs !== seat.signs)
          must(
            isHeld(
              { ref: o.ref, slot: seat.slot },
              { round: seat.round, company: me, address: signs },
              held,
            ),
          );
        if (clashes(o, seat, me, signs)) throw bad();
        const old = seat.company && (seat.signs ?? seat.company);
        if (
          old !== (signs ?? me) &&
          (isFixedEnd(o, seat.slot) ||
            o.trips.some((t) => partiesOf(t).some((address) => address === old)))
        )
          throw applied();
        const at = Math.max(chain.now(), ...o.seats.map((s) => (s.acceptedAt ?? 0) + 1));
        Object.assign(seat, {
          ...{ company: me, signs: signs ?? null, reply, kept: kept ?? null, acceptedAt: at },
        });
        if (signs && signs !== old) chain.fund?.(signs, 20_000_000n);
      });
      return opened(token, me);
    },
    async open(token) {
      must(isHex(token));
      return opened(token, me);
    },
    async forgetName() {
      if (!older.names.has(me)) return { kept: false };
      if (older.uses(me)) return { kept: true };
      older.names.delete(me);
      changed();
      return { kept: false };
    },
    async result(ref, { digest: link, box, trips }) {
      must(isHex(link) && isBox("result", box) && between(trips, 1, 6));
      change(own(ref, me), (o) => {
        must(o.trips.every((t) => t.position <= trips));
        must(state.orders.every((x) => x.ref === ref || x.result?.digest !== link));
        const page = { digest: link, box, trips };
        if (JSON.stringify(o.result) === JSON.stringify(page)) return "same";
        o.result = page;
      });
    },
  });

  /** The order whose link this is. Every refusal is the same, so a guess learns nothing. */
  async function linked(token: string, fits: (o: Order, digest: string) => boolean) {
    const link = isHex(token) ? digest(token) : "";
    const found = state.orders.find((o) => find(o.ref) && fits(o, link));
    if (!found) throw none();
    const ledger = await follow([found]);
    const o = find(found.ref);
    if (!o) throw none();
    return { o, ledger };
  }
  const reader: PrivateReader = {
    async invite(token): Promise<InviteFacts> {
      const { o, seat } = invitation(token);
      if (seat.company !== null) return { accepted: true };
      if (seat.expiresAt <= chain.now()) throw no(409, "EXPIRED", "This invitation ran out.");
      const { slot, round, expiresAt, page } = seat;
      return { accepted: false, ref: o.ref, slot, round, shipper: o.shipper, box: page, expiresAt };
    },
    async full(token) {
      const { o, ledger } = await linked(token, (x, link) => x.read === link && !!x.full);
      if (!o.full) throw none();
      const { trips, reports } = view(o, o.shipper, ledger, 0);
      const { ref, updatedAt } = o;
      return { ref, ...o.full, trips, reports: reports ?? [], ledger, updatedAt };
    },
    async result(token) {
      const { o } = await linked(token, (x, link) => x.result?.digest === link);
      if (!o.result) throw none();
      return { box: o.result.box, outcome: outcomeOf(o.result.trips, o.trips) };
    },
  };
  return { as, reader, dump: () => state };
}
