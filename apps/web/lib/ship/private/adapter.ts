// Private orders behind the same interface as the older ones. It opens and locks the boxes, plans in this browser, and
// asks the server only for what stands in private-wire.ts. Every page and the lock go on using ShipApi.
import { hashParts } from "@steed/schema";
import {
  isRef,
  linkPart,
  openBox,
  orderKey,
  pageKey,
  readPart,
  refOf,
  replyKey,
  reportKey,
  resultSecret,
  sealBox,
  seatSecret,
  TooLong,
  tokenDigest,
  tokenOf,
} from "@steed/sdk/private";
import type {
  InviteFacts,
  Kept,
  MySeat,
  Named,
  OrderFacts,
  OrderPage,
  PagePlace,
  PrivateReader,
  PrivateWire,
  Reply,
  ReportBox,
  SeatFacts,
  SeatPage,
} from "@steed/sdk/private-wire";
import { orderHash, parseReport, type ShipmentLink, shipmentId } from "@steed/sdk/shipment";
import type { Company, Draft, InvitePreview, Report, Shipment, Summary } from "@steed/sdk/shipment-wire";
import { reportSigner } from "@steed/sdk/statement";
import { checkStatement, plainName, type Statement } from "@steed/sdk/stop-address";
import { readOrder } from "../agreed";
import { asOf } from "../asked";
import type { PublicApi } from "../client";
import { StoreFault } from "../store";
import { type Seat, type ShipApi, ShipFault } from "../types";
import { browserShelf, type Shelf, type Taken, type Written, type WrittenSeat } from "./book";
import { HAS } from "./facts";
import { fill } from "./fund";
import { ON } from "./on";
import {
  fullPageOf,
  holderOf,
  openFull,
  openReply,
  openReport,
  openResult,
  openSeat,
  type PrivateOrder,
  readText,
  resultPageOf,
  seatPageOf,
  TEXT_BYTES,
} from "./pages";
import { makeStop, StopFault, signAgain } from "./stop";
import {
  allSigned,
  closedView,
  type Owns,
  openView,
  ownsOnStellar,
  routeOf,
  rowOf,
  type Shown,
  sixTerms,
} from "./view";

/** The server's own words are made for every demo of Steed. These are the ones for an order. */
const WORDS = {
  BAD_REQUEST: "Steed did not take this, so nothing was changed. Load the page again.",
  NOT_FOUND: "There is no shipment here for this company.",
  ALREADY_APPLIED: "This cannot change any more. Load the page again.",
  STALE_REVISION: "This plan changed somewhere else. Load it again.",
  SOURCE_MISMATCH: "This trip changed. Nothing was saved.",
  OPERATION_PENDING:
    "Another browser of your company is locking this trip. Nothing was signed here. Load the page again in ten minutes.",
  EXPIRED: "This invitation has ended. Ask for a new one.",
};
const LIMIT =
  "An order has a limit, and so has a company in one day. Nothing was changed. Try again tomorrow.";
const TODAY =
  "No more new orders can be sent today. A company can send 10 a day, and Steed has a limit for everybody. Nothing was sent. Try again after midnight UTC.";
const none = () => new ShipFault(404, "NOT_FOUND", WORDS.NOT_FOUND);
const misfit = (why = "This order cannot be saved as it is. Check its names, amounts and times.") =>
  new ShipFault(400, "BAD_REQUEST", why);
const applied = () => new ShipFault(409, "ALREADY_APPLIED", WORDS.ALREADY_APPLIED);
const stale = () => new ShipFault(409, "STALE_REVISION", WORDS.STALE_REVISION);
const tooLong = () =>
  new ShipFault(400, "TOO_LONG", "This order is too long. Shorten the note or the goods.");
const mismatch = () =>
  new ShipFault(409, "SOURCE_MISMATCH", "The shipment's id did not match. Nothing was sealed.");
const damaged = (words = "This invitation cannot be read. Ask for a new one.") =>
  new ShipFault(409, "DAMAGED", words);
const tooMany = (words: string) => new ShipFault(429, "TOO_MANY", words);
const cannotLock = () =>
  new ShipFault(
    409,
    "NO_LOCK",
    "This browser cannot lock an order, so nothing was sent. Open Steed over https in a newer browser.",
  );
const moved = (who: string) =>
  new ShipFault(
    409,
    "ADDRESS_CHANGED",
    `${who} signs with another address now than the one in this order. Nothing was signed. Load the page again. If it stays like this, write a new order for the trips that are left.`,
  );
const garbled = () =>
  new ShipFault(
    502,
    "BAD_ANSWER",
    "Steed gave an answer that this page cannot read. Load it again.",
    true,
  );
const canLock = () => !!globalThis.crypto?.subtle;
const said = (error: unknown, code: string) => error instanceof ShipFault && error.code === code;
/** The server refused, so nothing was done. An answer for somebody else says nothing about what was done. */
const refused = (error: unknown) =>
  error instanceof ShipFault &&
  error.status >= 400 &&
  error.status < 500 &&
  !["OTHER_COMPANY", "OTHER_SHIPMENT"].includes(error.code);

/** The same routes, with words that fit an order. client.ts calls it while this module may still be loading. */
function plainly<T extends object>(routes: T): T {
  return new Proxy(routes, {
    get(from, name) {
      const ask: unknown = Reflect.get(from, name);
      if (typeof ask !== "function") return ask;
      return async (...given: unknown[]) => {
        try {
          return await ask.apply(from, given);
        } catch (error) {
          if (!(error instanceof ShipFault)) throw error;
          const { status, code, message, retryable } = error;
          if (code === "LIMIT_EXCEEDED") throw tooMany(name === "create" ? TODAY : LIMIT);
          // Nothing can be missing yet for an order that is only being sent. This server does not take one.
          if (code === "NOT_FOUND" && name === "create") throw new ShipFault(502, "NO_ORDERS", "", true);
          const words = Object.entries(WORDS).find(([known]) => known === code)?.[1];
          throw new ShipFault(status, code, words ?? message, retryable);
        }
      };
    },
  });
}

const bytes = (text: string) => new TextEncoder().encode(text);
const digest = (text: string) => hashParts("", bytes(text));
const random = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, "0")).join(
    "",
  );
const triedAs = (t: { position: number; attempt: number }) => `${t.position}/${t.attempt}`;
const seatName = (s: { slot: string; round: number }) => `${s.slot}/${s.round}`;
const about = (kind: "seat" | "reply", ref: string, s: { slot: string; round: number }) =>
  `${kind}|${ref}|${s.slot}|${s.round}`;
const DAY = 86_400;
const INVITE = 3 * DAY;
const ROUNDS = 60;
const TRIES = 12;
/** Characters of boxes in one request. The server takes 65,536 bytes. */
const ROOM = 62_000;
/** A time after every answer. */
const NEVER = 999_999_999_999;
/** After a refusal, pages that a read wanted to write wait this long. */
const REST = 30_000;

type Good = WrittenSeat & { reply: Reply };
const isGood = (seat: WrittenSeat): seat is Good => seat.reply !== null && seat.reply !== "bad";
const [kindOf, numberOf] = [
  (slot: string) => slot.split(":")[0],
  (slot: string) => Number(slot.split(":")[1]),
];
/** Whether a plan with so many trips has this place. */
const hasPlace = (slot: string, trips: number) =>
  /^(carrier:[1-6]|stop:[0-6])$/.test(slot) && numberOf(slot) <= trips;
/** The company's own locked key as it travels, with its exact shape. */
const readKept = (text: string | null): Kept | null => {
  try {
    const { credentialId, mark, box, ...more } = JSON.parse(text ?? "") as Record<string, unknown>;
    const whole =
      !Object.keys(more).length &&
      (credentialId === null || typeof credentialId === "string") &&
      typeof mark === "string" &&
      /^[0-9a-f]{16}$/.test(mark) &&
      typeof box === "string" &&
      /^A[Q-Za-f][A-Za-z0-9_-]+$/.test(box);
    return whole ? { credentialId, mark, box } : null;
  } catch {
    return null;
  }
};

// Whatever writes the book or the pages of one order waits for its turn: in this page here, and among the tabs of the
// browser under a lock of its own. The lock of a shipment has another name, so it never waits for itself.
const turns = new Map<string, Promise<unknown>>();
async function inTurn<T>(ref: string, work: () => Promise<T>): Promise<T> {
  const { locks } = globalThis.navigator ?? {};
  // A fault goes out of the lock as an answer. Firefox reports one that is thrown in there, also when it is caught here.
  const held = () =>
    work().then(
      (got) => ({ got }),
      (fault: unknown) => ({ fault }),
    );
  const alone = async () => (locks ? await locks.request(`steed.ship/${ref}/pages`, held) : null);
  const turn = (turns.get(ref) ?? Promise.resolve()).then(async () => {
    const one = await alone();
    if (!one) return work();
    if ("fault" in one) throw one.fault;
    return one.got;
  });
  const over = turn.catch(() => {});
  turns.set(ref, over);
  try {
    return await turn;
  } finally {
    if (turns.get(ref) === over) turns.delete(ref);
  }
}
/** By order: until when pages that nobody waits for are not sent again. */
const resting = new Map<string, number>();
/** By company and order: the news for which a list has read the order itself. */
const looked = new Map<string, string>();
/** The companies that this page has asked about already, by the shelf their names are on. */
const askedNames = new WeakMap<Shelf, Set<string>>();

/** Locks a value and opens it again, so nothing is sent that its reader could not read. */
async function lockAs<T>(
  key: string,
  what: string,
  value: T,
  open: (box: string) => Promise<unknown>,
): Promise<string> {
  if (!canLock()) throw cannotLock();
  let box: string;
  try {
    box = await sealBox(key, what, value);
    if (await open(box)) return box;
  } catch (error) {
    throw error instanceof TooLong ? tooLong() : cannotLock();
  }
  // It opens, so its words do not fit. Or this browser's cipher gave something back that is no box.
  throw (await openBox(key, what, box)) === null ? cannotLock() : misfit();
}

/** The order's text, byte for byte as its hash in every waybill has it. */
function textOf({ orderFile, stops }: Draft): string {
  const order = readOrder(orderFile);
  if (!order) throw misfit("This order cannot be read.");
  const text = JSON.stringify({
    v: 1,
    number: order.number,
    goods: order.goods.map(({ name, quantity, unit }) => ({ name, quantity, unit })),
    deliverTo: order.deliverTo,
    needBy: order.needBy,
    note: order.note,
    stops: stops.map(({ name, place }) => ({ name, place })),
  });
  if (bytes(text).length > TEXT_BYTES) throw tooLong();
  if (!readText(text)) throw misfit();
  return text;
}
const tripsOf = ({ trips }: Draft): Written["trips"] =>
  trips.map(({ mode, ...terms }, n) => ({
    position: n + 1,
    attempt: 0,
    live: true,
    mode,
    from: "stop",
    terms: sixTerms(terms),
    waybillId: null,
    carrier: null,
    giver: null,
    receiver: null,
  }));

/** An order that this browser wrote, with its secrets. */
type Own = { ref: string; root: string; key: string; text: string; sealed?: string; written: Written };
/** As few requests as fit. */
function packed<T extends { box: string }>(all: readonly T[]): T[][] {
  const batches: T[][] = [];
  let size = 0;
  for (const one of all) {
    size += one.box.length;
    if (!batches.length || size > ROOM) {
      batches.push([]);
      size = one.box.length;
    }
    batches.at(-1)?.push(one);
  }
  return batches;
}
/** What Stellar and the person's own device are asked. A test brings its own. */
export type Ground = {
  owns: Owns;
  makeStop: typeof makeStop;
  signAgain: typeof signAgain;
  /** Asks for test money for an address that was just made. */
  fill(address: string): Promise<void>;
};
const browser: Ground = { owns: ownsOnStellar, makeStop, signAgain, fill };
/** One place of a company in this browser, as it was opened. */
type Opened = { entry: Taken; page: SeatPage; own: Statement | null };

/**
 * seat is the company that is signed in, never one from seatIn. old answers for every id that is not a private order's.
 * A new order never goes there: it is locked here, and only its name and the digest of its key are sent.
 */
export function withPrivate(
  seat: Seat,
  old: ShipApi,
  routes: PrivateWire,
  asked: PrivateReader,
  shelf: Shelf = browserShelf,
  { owns, makeStop, signAgain, fill }: Ground = browser,
): ShipApi {
  const me = seat.signer.address;
  const [given, reader] = [plainly(routes), plainly(asked)];
  /** Facts that were made for another company, or that no page could read, are thrown away. */
  const wire: PrivateWire = {
    ...given,
    async list(before) {
      const page = ours(await given.list(before));
      if (Array.isArray(page.orders) && page.orders.every(HAS.order)) return page;
      throw garbled();
    },
    create: async (order) => sound(await given.create(order)),
    get: async (ref, since) => sound(await given.get(ref, since)),
    waybill: async (ref, trip) => sound(await given.waybill(ref, trip)),
    forgetWaybill: async (ref, trip) => sound(await given.forgetWaybill(ref, trip)),
    accept: async (answer) => placed(await given.accept(answer)),
    open: async (token) => placed(await given.open(token)),
    async report(ref, report) {
      const filed = await given.report(ref, report);
      if (HAS.report(filed)) return filed;
      throw garbled();
    },
  };
  function ours<T extends { me: string }>(facts: T): T {
    if (facts?.me === me) return facts;
    throw new ShipFault(
      409,
      "OTHER_COMPANY",
      "This answer was for another company. Nothing is shown.",
      true,
    );
  }
  function sound(facts: OrderFacts): OrderFacts {
    if (HAS.order(ours(facts))) return facts;
    throw garbled();
  }
  function placed<T extends { ref: string; seat: MySeat }>(answer: T): T {
    if (HAS.place(answer.seat)) return answer;
    throw garbled();
  }
  const called = (): Named => ({ address: me, name: plainName(shelf.book().names[me]) });

  // What this company wrote in this browser.

  function written(ref: string): Own | null {
    const held = shelf.held(ref);
    const plan = shelf.book().written[ref];
    if (!held?.order || plan?.company !== me) return null;
    // The secrets are this order's own, or nothing is locked and nothing is sent with them.
    const whole = /^[0-9a-f]{64}$/.test(held.box) && orderKey(held.box) === held.key;
    if (!whole || refOf(held.key) !== ref || !readText(held.order)) return null;
    return { ref, root: held.box, key: held.key, text: held.order, sealed: held.sealed, written: plan };
  }
  function mine(ref: string): Own {
    const own = written(ref);
    if (!own) throw none();
    return own;
  }
  function edit(ref: string, change: (plan: Written) => void): Own {
    shelf.change((book) => {
      const plan = book.written[ref];
      if (!plan) throw none();
      change(plan);
    });
    return mine(ref);
  }
  const orderOf = (own: Own): PrivateOrder => ({
    ref: own.ref,
    text: own.text,
    shipper: called(),
    written: own.written,
  });
  const lastStop = (own: Own) => (readText(own.text)?.stops.length ?? 0) - 1;
  const secretOf = (own: Own, s: { slot: string; round: number }) =>
    seatSecret(own.root, s.slot, s.round);

  /** The shipment's id on the ledger, from what this browser has of the order. Null while an end stop is missing. */
  function idOf(own: Own): string | null {
    const { places } = fullPageOf(orderOf(own));
    const [origin, destination] = [places[0]?.company?.address, places.at(-1)?.company?.address];
    if (!origin || !destination) return null;
    const hash = orderHash(bytes(own.text));
    return shipmentId({ key: own.key, sponsor: me, origin, destination, orderHash: hash });
  }
  /** Locks the full page as it would be now. Everything that a plan may not be is refused here, before it is kept. */
  const lockFull = (own: Own, revision = 1) =>
    lockAs(pageKey(own.key), `full|${own.ref}`, { ...fullPageOf(orderOf(own)), revision }, (box) =>
      openFull(own.key, own.ref, box),
    );
  function lockSeat(own: Own, place: WrittenSeat, revision: number) {
    const secret = secretOf(own, place);
    const { slot, round } = place;
    return lockAs(
      pageKey(secret),
      about("seat", own.ref, place),
      { ...seatPageOf(orderOf(own), place, own.root), revision },
      (box) => openSeat(secret, { ref: own.ref, slot, round }, box),
    );
  }

  /** Gives the server an order that it does not have yet. The same order again is the same order there. */
  async function send(own: Own): Promise<OrderFacts | null> {
    if (own.written.sent) return null;
    const facts = await wire.create({ ref: own.ref, read: tokenDigest(own.key) });
    edit(own.ref, (plan) => {
      plan.sent = true;
      plan.createdAt = facts.createdAt;
      plan.editedAt = facts.createdAt;
    });
    return facts;
  }
  /** The server's newest facts, with every new answer to an invitation taken into the book. */
  async function read(ref: string): Promise<{ own: Own; facts: OrderFacts }> {
    const own = mine(ref);
    await send(own);
    const { seats } = own.written;
    const since = Math.max(0, ...seats.map((s) => s.acceptedAt ?? 0));
    let facts = await wire.get(ref, since);
    // Two answers can come in at once, and the one with the earlier time last.
    const missed = facts.seats?.some(({ acceptedAt, reply, removedAt, ...answer }) => {
      const place = seats.find((s) => !s.end && seatName(s) === seatName(answer));
      const news = place && acceptedAt !== null && acceptedAt > (place.acceptedAt ?? 0);
      return news && reply === null && removedAt === null;
    });
    if (missed) facts = await wire.get(ref);
    return { own: await adopt(mine(ref), facts), facts };
  }
  async function adopt(own: Own, facts: OrderFacts): Promise<Own> {
    const plan = structuredClone(own.written);
    const news = [...(facts.seats ?? [])].sort((a, b) => (a.acceptedAt ?? 0) - (b.acceptedAt ?? 0));
    for (const answer of news) {
      // Which places there are, and which company was removed, only the book says.
      const place = plan.seats.find((s) => seatName(s) === seatName(answer));
      if (!place) continue;
      place.expiresAt = answer.expiresAt;
      if (place.end || answer.reply === null || answer.acceptedAt === null) continue;
      if (place.acceptedAt !== null && answer.acceptedAt <= place.acceptedAt) continue;
      const { slot, round } = place;
      const reply = await openReply(secretOf(own, place), { ref: own.ref, slot, round }, answer.reply);
      if (reply && (await counts({ ...own, written: plan }, place, reply, answer))) {
        place.reply = reply;
        place.acceptedAt = answer.acceptedAt;
      } else if (!isGood(place)) {
        // One that was good stays. The server cannot empty a place with an answer that does not check.
        place.reply = "bad";
        place.acceptedAt = answer.acceptedAt;
      }
    }
    if (JSON.stringify(plan) === JSON.stringify(own.written)) return own;
    return edit(own.ref, (now) => Object.assign(now, plan));
  }
  /** Whether an answer that opened is one from the company that the server names, and one that may have this place. */
  async function counts(own: Own, place: WrittenSeat, reply: Reply, answer: SeatFacts) {
    const { ref, written: plan } = own;
    const { slot } = place;
    if (reply.company.address !== answer.company) return false;
    if (reply.address !== (answer.signs ?? answer.company)) return false;
    if (reply.statement && !(ON.stops && (await checkStatement({ ref, slot }, reply.statement))))
      return false;
    const before = isGood(place) ? place.reply.address : null;
    if (before !== null && before !== reply.address) {
      // The two ends are in the shipment's id, and a waybill has its stops for good.
      if (isEnd(own, slot) && isFixed(own)) return false;
      if (plan.trips.some((t) => t.waybillId && [t.giver, t.receiver].includes(before))) return false;
    }
    return !clashes(plan.seats, place, reply);
  }
  const isEnd = (own: Own, slot: string) =>
    kindOf(slot) === "stop" && [0, lastStop(own)].includes(numberOf(slot));
  /** From the first lock on. Its waybill, or the id that was kept for it, has the two ends in it. */
  const isFixed = (own: Own) => !!own.sealed || own.written.trips.some((t) => t.waybillId !== null);
  /** Whether a company may not have this place, or not with this address. The server has the same rules. */
  function clashes(seats: readonly WrittenSeat[], place: WrittenSeat, { company, address }: Reply) {
    const others = seats.filter(isGood).filter((s) => s !== place && s.end !== "gone");
    const ids = [company.address, address];
    const made = address !== company.address;
    const has = (slot: string) => {
      const holder = others.filter((s) => s.slot === slot).sort((a, b) => b.round - a.round)[0]?.reply;
      return !!holder && (ids.includes(holder.company.address) || ids.includes(holder.address));
    };
    const own = others.filter((s) => s.reply.company.address === company.address);
    const strangers = others.filter((s) => s.reply.company.address !== company.address);
    if (strangers.some(({ reply }) => reply.statement && ids.includes(reply.address))) return true;
    const n = numberOf(place.slot);
    if (kindOf(place.slot) === "carrier")
      return (
        made ||
        ids.includes(me) ||
        has(`stop:${n - 1}`) ||
        has(`stop:${n}`) ||
        own.some((s) => s.reply.statement)
      );
    if (has(`carrier:${n}`) || has(`carrier:${n + 1}`)) return true;
    if (made) {
      if (company.address === me || address === me) return true;
      if (others.some((s) => s.reply.company.address === address)) return true;
      if (own.some((s) => kindOf(s.slot) === "carrier")) return true;
    }
    return own.some((s) => kindOf(s.slot) === "stop" && s.reply.address !== address);
  }

  /**
   * Writes every page that says something new. Pages go out in as few requests as fit. Another tab may have written
   * one since, so a number that is too low is raised once.
   */
  async function writePages(ref: string, facts: OrderFacts): Promise<void> {
    const own = mine(ref);
    const order = orderOf(own);
    const there = new Set(facts.seats?.flatMap((s) => (s.removedAt === null ? seatName(s) : [])));
    const places = own.written.seats.filter((s) => s.end !== "gone" && there.has(seatName(s)));
    const all = [
      // Nobody has the full link before the first lock.
      ...(own.written.trips.some((t) => t.waybillId)
        ? [{ name: "full", place: null, says: digest(JSON.stringify(fullPageOf(order))) }]
        : []),
      ...places.map((place) => ({
        name: seatName(place),
        place,
        says: digest(JSON.stringify(seatPageOf(order, place, own.root))),
      })),
    ];
    let left = all.filter(({ name, says }) => own.written.wrote[name] !== says);
    let revision = own.written.revision;
    for (let again = true; left.length; again = false) {
      const next = ++revision;
      edit(ref, (plan) => {
        plan.revision = next;
      });
      const locked = await Promise.all(
        left.map(async (page) => ({
          ...page,
          box: await (page.place ? lockSeat(own, page.place, next) : lockFull(own, next)),
        })),
      );
      try {
        for (const batch of packed(locked)) {
          const full = batch.find((page) => !page.place);
          const seats = batch.flatMap(({ place, box }) =>
            place ? [{ slot: place.slot, round: place.round, revision: next, box }] : [],
          );
          await wire.pages(ref, {
            ...(full && { full: { revision: next, box: full.box } }),
            ...(seats.length && { seats }),
          });
          edit(ref, (plan) => {
            for (const { name, says } of batch) plan.wrote[name] = says;
          });
          left = left.filter(({ name }) => !batch.some((page) => page.name === name));
        }
      } catch (error) {
        if (!again || !said(error, "STALE_REVISION")) throw error;
        const now = await factsOf(ref);
        const theirs = (now.seats ?? []).map((s) => s.pageRevision);
        revision = Math.max(revision, now.fullRevision ?? 0, ...theirs);
      }
    }
  }
  /** What a read brings in order by the way: an invitation that never arrived, and pages that changed. */
  async function catchUp(ref: string, facts: OrderFacts): Promise<void> {
    if (Date.now() < (resting.get(ref) ?? 0)) return;
    try {
      const there = new Set(facts.seats?.map(seatName));
      const own = mine(ref);
      const lost = own.written.seats.filter(
        (s) => !s.end && s.reply === null && !there.has(seatName(s)),
      );
      if (lost.length) {
        await sendInvites(own, lost);
        await writePages(ref, await factsOf(ref));
      } else await writePages(ref, facts);
      resting.delete(ref);
    } catch (error) {
      if (!(error instanceof ShipFault)) throw error;
      resting.set(ref, Date.now() + REST);
    }
  }

  async function view(own: Own, facts: OrderFacts): Promise<Shipment> {
    const { ref, key, sealed, written: plan } = own;
    const page = fullPageOf(orderOf(own));
    const order = readText(page.order);
    const shown: Shown = {
      ...{ ref, me, shipper: page.shipper, places: page.places, trips: page.trips },
      ...{ number: order?.number ?? "", goods: order?.goods ?? [] },
      tripCount: page.places.length - 1,
      revision: plan.edits,
      reportKey: ({ position, attempt }) => reportKey(key, position, attempt),
    };
    const open = await openView(shown, facts, "shipper", { owns, sealed, editedAt: plan.editedAt });
    if (!open) return asOf(closedView(facts, sealed));
    const companyAt = (place: Good): Company =>
      open.stops.find((s) => place.slot === `stop:${s.position}`)?.company ?? {
        address: place.reply.address,
        name: place.reply.company.name,
      };
    const places = plan.seats
      .filter((s) => !s.end)
      .sort((a, b) => (a.slot < b.slot ? -1 : a.slot > b.slot ? 1 : 0));
    return {
      ...asOf(open),
      orderFile: own.text,
      key,
      invites: places.map((place) => ({
        slot: place.slot,
        label: place.label,
        expiresAt: place.expiresAt,
        acceptedBy: isGood(place) ? companyAt(place) : null,
        ...(place.reply === "bad" && { bad: true as const }),
        token: linkPart("i2", secretOf(own, place)),
      })),
      log: logOf(own, facts),
    };
  }
  /** What happened to the order, from the times that are there. */
  function logOf({ written: plan }: Own, facts: OrderFacts): NonNullable<Shipment["log"]> {
    const lines: Omit<NonNullable<Shipment["log"]>[number], "sequence">[] = [];
    const line = (at: number | null, kind: string, position: number | null = null, actor = me) => {
      if (at !== null) lines.push({ at, actor, kind, position });
    };
    line(plan.createdAt, "order.written");
    for (const at of new Set(plan.seats.map((s) => s.expiresAt - INVITE))) line(at, "invites.sent");
    for (const place of plan.seats) {
      const n = numberOf(place.slot);
      if (isGood(place)) line(place.acceptedAt, "invite.accepted", n, place.reply.address);
      const there = facts.seats?.find((s) => seatName(s) === seatName(place));
      const newer = plan.seats.some((s) => s.slot === place.slot && s.round > place.round);
      // A newer invitation takes the place of one that nobody answered. Nobody removed that one.
      if (place.end === "gone" && (place.reply || !newer))
        line(there?.removedAt ?? null, "invite.removed", n);
    }
    for (const t of plan.trips) line(t.plannedAt ?? null, "trip.replaced", t.position);
    for (const t of facts.trips) line(t.registeredAt, "waybill.registered", t.position);
    for (const r of facts.reports ?? []) line(r.createdAt, "report.filed", r.position, r.signer);
    return lines.sort((a, b) => a.at - b.at).map((one, n) => ({ sequence: n + 1, ...one }));
  }
  const clock = (facts: OrderFacts) => facts.ledger.at ?? Math.floor(Date.now() / 1000);
  /** A change to a plan of this browser, in its turn. work is given the server's facts, and gives those of afterwards. */
  const changing = (ref: string, work: (own: Own, facts: OrderFacts) => Promise<OrderFacts>) =>
    inTurn(ref, async () => {
      const { own, facts } = await read(ref);
      const after = await work(own, facts);
      return { own: mine(ref), after };
    }).then(({ own, after }) => view(own, after));

  // The way into the server for each change of the shipper.

  const live = (own: Own, position: number) =>
    own.written.trips.find((t) => t.live && t.position === position);
  /** The waybill that this browser registered for a try. Whoever has another copy of the order cannot name it. */
  const ownOf = (t: Written["trips"][number]) => t.waybillId ?? undefined;
  const onServer = (facts: OrderFacts, t: { position: number; attempt: number } | undefined) =>
    t && facts.trips.find((f) => triedAs(f) === triedAs(t));
  /** Whether somebody new can be asked to this place. */
  function isOpen(own: Own, facts: OrderFacts, slot: string) {
    const n = numberOf(slot);
    const carrier = kindOf(slot) === "carrier";
    const state = onServer(facts, live(own, n))?.state;
    if (carrier && state === "refunded") return true;
    if (holderOf(own.written, slot)) return false;
    return own.written.trips.some(
      (t) =>
        t.live &&
        !onServer(facts, t)?.state &&
        (t.position === n || (!carrier && t.position === n + 1 && t.from === "stop")),
    );
  }
  /** Sends invitations that stand in the book, each with its page. */
  async function sendInvites(own: Own, places: readonly WrittenSeat[]) {
    const revision = own.written.revision + 1;
    edit(own.ref, (plan) => {
      plan.revision = revision;
    });
    const made = await Promise.all(
      places.map(async (place) => ({ place, box: await lockSeat(own, place, revision) })),
    );
    for (const batch of packed(made)) {
      const answer = await wire.invite(
        own.ref,
        batch.map(({ place, box }) => ({
          slot: place.slot,
          round: place.round,
          digest: tokenDigest(secretOf(own, place)),
          revision,
          box,
        })),
      );
      edit(own.ref, (plan) => {
        for (const { place } of batch) {
          const now = plan.seats.find((s) => seatName(s) === seatName(place));
          const expiresAt = answer.find((a) => a.slot === place.slot)?.expiresAt;
          if (now && expiresAt && HAS.time(expiresAt)) now.expiresAt = expiresAt;
          plan.wrote[seatName(place)] = digest(
            JSON.stringify(seatPageOf(orderOf(own), place, own.root)),
          );
        }
      });
    }
  }
  /** Takes an invitation back, on the server first. One that never arrived there is gone already. */
  async function takeBack(ref: string, place: WrittenSeat) {
    await wire.uninvite(ref, place.slot, place.round);
    edit(ref, (plan) => endOf(plan, place, "gone"));
  }
  function endOf(plan: Written, place: WrittenSeat, end: "gone" | "past") {
    for (const s of plan.seats) if (seatName(s) === seatName(place)) s.end = end;
  }
  /**
   * Whether a carrier that leaves its trip has carried an earlier try of it. Then it goes on reading that one, and it
   * may be the one that hands the box to the next carrier, so the server must still know it.
   */
  const staysOn = (own: Own, facts: OrderFacts, place: WrittenSeat) =>
    kindOf(place.slot) === "carrier" &&
    isGood(place) &&
    own.written.trips.some(
      (t) =>
        t.waybillId !== null &&
        t.carrier === place.reply.address &&
        (!t.live || onServer(facts, t)?.state === "refunded"),
    );
  /** The facts alone, with none of the replies. */
  const factsOf = (ref: string) => wire.get(ref, NEVER);
  const newestAt = (own: Own, slot: string) =>
    own.written.seats.filter((s) => s.slot === slot && !s.end).sort((a, b) => b.round - a.round)[0];

  /** Keeps a new order, and reads it back. Nothing has been sent when this throws. */
  async function write(draft: Draft, request: string): Promise<string> {
    if (!canLock()) throw cannotLock();
    const text = textOf(draft);
    if (draft.trips.length !== draft.stops.length - 1) throw misfit();
    const root = random();
    const key = orderKey(root);
    const ref = refOf(key);
    const at = Math.floor(Date.now() / 1000);
    const plan: Written = {
      ...{ company: me, request, sent: false, createdAt: at, editedAt: at, edits: 0, revision: 0 },
      ...{ trips: tripsOf(draft), seats: [], wrote: {} },
    };
    await lockFull({ ref, root, key, text, written: plan });
    shelf.hold(ref, { key, box: root, order: text });
    try {
      shelf.change((book) => {
        book.written[ref] = plan;
      });
      const back = written(ref);
      if (back?.text !== text || back.root !== root || back.written.request !== request)
        throw new StoreFault();
    } catch (error) {
      shelf.hold(ref, null);
      throw error;
    }
    return ref;
  }
  /** Lets go of an order that is not on the server any more. */
  function drop(ref: string) {
    shelf.hold(ref, null);
    shelf.change((book) => {
      delete book.written[ref];
      const others = (book.taken[ref] ?? []).filter((t) => t.company !== me);
      if (others.length) book.taken[ref] = others;
      else delete book.taken[ref];
    });
  }
  /** Stops a lock where the server has another address in a place than this browser does. */
  function sameAddresses(own: Own, facts: OrderFacts, slots: readonly string[]) {
    const last = lastStop(own);
    const stops = readText(own.text)?.stops ?? [];
    for (const slot of new Set(["stop:0", `stop:${last}`, ...slots])) {
      const ours = holderOf(own.written, slot)?.reply.address;
      const theirs = facts.seats
        ?.filter((s) => s.slot === slot && s.company !== null && s.removedAt === null)
        .sort((a, b) => b.round - a.round)[0];
      if (!ours || !theirs || (theirs.signs ?? theirs.company) === ours) continue;
      const n = numberOf(slot);
      throw moved(
        kindOf(slot) === "stop" ? `The company at ${stops[n]?.name}` : `The carrier of trip ${n}`,
      );
    }
  }

  const shipper = {
    create: (draft: Draft, request: string): Promise<Shipment> =>
      // The same press twice is one order, also when the second one comes before the first is done.
      inTurn(`new/${me}`, async () => {
        const again = Object.entries(shelf.book().written).find(
          ([ref, plan]) => plan.company === me && plan.request === request && written(ref),
        )?.[0];
        const ref = again ?? (await write(draft, request));
        return inTurn(ref, async () => {
          try {
            const facts = (await send(mine(ref))) ?? (await read(ref)).facts;
            return { facts, own: mine(ref) };
          } catch (error) {
            // The server said no, so there is no such order. After silence there may be one, and it is sent again.
            if (refused(error) && !mine(ref).written.sent) drop(ref);
            throw error;
          }
        });
      }).then(({ own, facts }) => view(own, facts)),
    async get(ref: string): Promise<Shipment> {
      const { own, facts } = await inTurn(ref, async () => {
        const { facts } = await read(ref);
        await catchUp(ref, facts);
        return { own: mine(ref), facts };
      });
      return view(own, facts);
    },
    savePlan: (ref: string, revision: number, draft: Draft) =>
      changing(ref, async (own, facts) => {
        const text = textOf(draft);
        if (facts.trips.length || (own.sealed && text !== own.text)) throw applied();
        if (revision !== own.written.edits) throw stale();
        if (draft.trips.length !== draft.stops.length - 1) throw misfit();
        const trips = tripsOf(draft);
        const seats = own.written.seats.filter((s) => hasPlace(s.slot, trips.length));
        await lockFull({ ...own, text, written: { ...own.written, trips, seats } });
        const over = own.written.seats.filter((s) => !s.end && !hasPlace(s.slot, trips.length));
        for (const place of over) await takeBack(ref, place);
        const held = shelf.held(ref);
        if (!held?.order) throw none();
        shelf.hold(ref, { ...held, order: text });
        try {
          edit(ref, (plan) => {
            plan.trips = trips;
            plan.edits++;
            plan.editedAt = clock(facts);
          });
        } catch (error) {
          // Both or none: the text says how many stops the plan has.
          shelf.hold(ref, { ...held, order: own.text });
          throw error;
        }
        return over.length ? factsOf(ref) : facts;
      }),
    remove: (ref: string) =>
      inTurn(ref, async () => {
        const own = mine(ref);
        try {
          await wire.remove(ref);
        } catch (error) {
          // Deleted before, and only the answer was lost. An order with a waybill keeps its keys, whatever the server
          // has forgotten: the money may be on Stellar.
          if (!said(error, "NOT_FOUND") || own.written.trips.some((t) => t.waybillId)) throw error;
        }
        drop(ref);
      }),
    invite: (ref: string, wanted: Parameters<ShipApi["invite"]>[1]) =>
      inTurn(ref, async () => {
        const { own, facts } = await read(ref);
        const slots = new Set(wanted.map((w) => w.slot));
        if (!wanted.length || slots.size !== wanted.length) throw misfit();
        for (const slot of slots) if (!hasPlace(slot, lastStop(own))) throw misfit();
        for (const slot of slots) if (!isOpen(own, facts, slot)) throw applied();
        // Whoever answered with something that does not check still has the place on the server.
        for (const slot of slots) {
          const place = newestAt(own, slot);
          if (place?.reply === "bad") await takeBack(ref, place);
        }
        const before = mine(ref).written.seats;
        const expiresAt = clock(facts) + INVITE;
        const places = wanted.map(({ slot, label }): WrittenSeat => {
          const round = 1 + Math.max(0, ...before.flatMap((s) => (s.slot === slot ? s.round : [])));
          return { slot, round, label: label.trim(), expiresAt, reply: null, acceptedAt: null };
        });
        if (places.some((s) => s.round > ROUNDS))
          throw tooMany("This place was offered too many times.");
        // They are in the book before anything is sent, so a link that arrived is never one that nobody knows.
        const now = edit(ref, (plan) => {
          for (const s of plan.seats)
            if (!s.end && slots.has(s.slot)) s.end = isGood(s) ? "past" : "gone";
          plan.seats.push(...places);
        });
        try {
          await sendInvites(now, places);
        } catch (error) {
          // The server said no to these, so what was there before still counts.
          if (refused(error))
            edit(ref, (plan) => {
              const missed = places.filter((s) => !(seatName(s) in plan.wrote));
              for (const s of plan.seats) {
                if (!missed.some((m) => m.slot === s.slot)) continue;
                const was = before.find((b) => seatName(b) === seatName(s));
                if (!was) s.end = "gone";
                else if (was.end) s.end = was.end;
                else delete s.end;
              }
            });
          throw error;
        }
        const { written: plan } = mine(ref);
        return places.map((place) => ({
          slot: place.slot,
          token: linkPart("i2", secretOf(own, place)),
          expiresAt: plan.seats.find((s) => seatName(s) === seatName(place))?.expiresAt ?? expiresAt,
        }));
      }),
    removeInvite: (ref: string, slot: string) =>
      changing(ref, async (own, facts) => {
        if (!hasPlace(slot, lastStop(own))) throw misfit();
        if (isEnd(own, slot) && isFixed(own)) throw applied();
        const place = newestAt(own, slot);
        if (!place) return facts;
        if (staysOn(own, facts, place)) {
          edit(ref, (plan) => endOf(plan, place, "past"));
          return facts;
        }
        await takeBack(ref, place);
        return factsOf(ref);
      }),
    saveTrip: (ref: string, position: number, to: Parameters<ShipApi["saveTrip"]>[2]) =>
      changing(ref, async (own, facts) => {
        const now = live(own, position);
        if (!now) throw misfit();
        const there = onServer(facts, now);
        const again = there?.state === "refunded" && to.attempt === now.attempt + 1;
        if (!again && (there?.state || to.attempt !== now.attempt)) throw applied();
        if (again && own.written.trips.length >= TRIES)
          throw tooMany("This order was planned again too many times.");
        const holder = facts.trips
          .filter((f) => f.position === position && f.attempt < to.attempt && f.pickedAt !== null)
          .sort((a, b) => b.attempt - a.attempt)[0];
        if (to.giver === "carrier" && !holder) throw misfit();
        const next: Written["trips"][number] = {
          ...now,
          attempt: to.attempt,
          from: to.giver,
          terms: sixTerms(to.terms),
          waybillId: null,
          carrier: null,
          giver: to.giver === "carrier" ? (holder?.carrier ?? null) : null,
          receiver: null,
          ...(again && { plannedAt: clock(facts) }),
        };
        const planned = (trips: Written["trips"]) => [
          ...trips.flatMap((t) =>
            t.position !== position || !t.live ? t : again ? { ...t, live: false } : [],
          ),
          next,
        ];
        const place = to.newCarrier ? newestAt(own, `carrier:${position}`) : undefined;
        await lockFull({ ...own, written: { ...own.written, trips: planned(own.written.trips) } });
        // Its waybill is on no ledger, and the server looks once more before it lets go of it.
        const news = there && !again;
        if (news) await wire.forgetWaybill(ref, { position, attempt: now.attempt, was: ownOf(now) });
        const over = place && !staysOn(own, facts, place);
        if (over) await takeBack(ref, place);
        edit(ref, (plan) => {
          plan.trips = planned(plan.trips);
          if (place && !over) endOf(plan, place, "past");
          plan.edits++;
          plan.editedAt = clock(facts);
        });
        return news || over ? factsOf(ref) : facts;
      }),
    async seal(ref: string, key: string, id: string): Promise<Shipment> {
      // Nothing of this is sent. The lock has fixed the id in this browser, and it is the only one that counts.
      const { own, facts } = await inTurn(ref, () => read(ref));
      if (key !== own.key || id !== own.sealed || id !== idOf(own)) throw mismatch();
      return view(own, facts);
    },
    link: (ref: string, position: number, attempt: number, waybillId: string) =>
      changing(ref, async (own, facts) => {
        const now = live(own, position);
        if (now?.attempt !== attempt || !/^[0-9a-f]{64}$/.test(waybillId)) throw misfit();
        if (!own.sealed || own.sealed !== idOf(own)) throw mismatch();
        const there = onServer(facts, now);
        if (there?.state && there.waybillId !== waybillId) throw applied();
        // Who stands in the waybill: whoever has the places now, as the plan on the screen has it.
        const plain = { ...own.written, trips: [{ ...now, waybillId: null }] };
        const [trip] = fullPageOf(orderOf({ ...own, written: plain })).trips;
        const [carrier, giver, receiver] = [trip?.carrier, trip?.giver, trip?.receiver];
        if (!carrier || !giver || !receiver) throw misfit();
        const from = now.from === "stop" ? [`stop:${position - 1}`] : [];
        sameAddresses(own, facts, [...from, `stop:${position}`, `carrier:${position}`]);
        const tried = {
          ...{ position, attempt, waybillId },
          ...{ carrier: carrier.address, giver: giver.address, receiver: receiver.address },
        };
        const put = (to: Written["trips"][number]) =>
          edit(ref, (plan) => {
            plan.trips = plan.trips.map((t) => (triedAs(t) === triedAs(now) ? to : t));
          });
        put({ ...now, ...tried });
        try {
          // When a trip is locked, every company has its page already, and in it its keys.
          await writePages(ref, facts);
          return await wire.waybill(ref, { ...tried, was: ownOf(now) });
        } catch (error) {
          if (refused(error)) put(now);
          throw error;
        }
      }),
    /** The part of the result link after the "#". The page goes out anew each time: the server may have lost it. */
    shareResult: (ref: string) =>
      inTurn(ref, async () => {
        const { own } = await read(ref);
        // Until the first lock its text can still change, and a link would go on showing the old one.
        if (!own.sealed) throw misfit("There is a link once the first trip is locked.");
        const secret = resultSecret(own.root);
        const box = await lockAs(pageKey(secret), "result", resultPageOf(orderOf(own)), (locked) =>
          openResult(secret, locked),
        );
        await wire.result(ref, { digest: tokenDigest(secret), box, trips: lastStop(own) });
        return linkPart("r1", secret);
      }),
  };

  // What this company holds in orders that others wrote, or that it wrote in another browser.

  const entries = (ref: string) => (shelf.book().taken[ref] ?? []).filter((t) => t.company === me);
  /** Writes one place down and reads it back. The newest stands last: it says which address signs. */
  function keep(ref: string, entry: Taken) {
    shelf.change((book) => {
      const others = (book.taken[ref] ?? []).filter(
        (t) => t.company !== entry.company || seatName(t) !== seatName(entry),
      );
      book.taken[ref] = [...others, entry];
    });
    if (JSON.stringify(entries(ref).at(-1)) !== JSON.stringify(entry)) throw new StoreFault();
  }
  /** What this company answered for a place, as only its own browsers could write it. */
  async function answered(secret: string, ref: string, m: MySeat) {
    const { slot, round } = m;
    const reply = m.reply === null ? null : await openReply(secret, { ref, slot, round }, m.reply);
    if (reply?.company.address !== me || reply.address !== (m.signs ?? me)) return null;
    const { statement, address } = reply;
    if (statement && !(await checkStatement({ ref, slot }, statement))) return null;
    const own = readKept(m.kept);
    return !!statement === !!own ? { address, statement, kept: own } : null;
  }
  /** Opens the company's places with the keys of this browser, and keeps the newest page of each. */
  async function open(ref: string, facts: OrderFacts): Promise<Opened[]> {
    const opened: Opened[] = [];
    for (const m of facts.mine) {
      const entry = entries(ref).find((t) => seatName(t) === seatName(m));
      if (!entry) continue;
      const page = m.page === null ? null : await openPlace(entry.seat, ref, m, m.page);
      const own = await answered(entry.seat, ref, m);
      const newer = page && page.revision > (entry.page?.revision ?? 0);
      const next: Taken = {
        ...entry,
        // The address may have been made on another device. The answer that opened says which one it is.
        ...(own && { address: own.address, kept: own.kept }),
        page: newer ? page : entry.page,
      };
      if (JSON.stringify(next) !== JSON.stringify(entry))
        shelf.change((book) => {
          book.taken[ref] = (book.taken[ref] ?? []).map((t) =>
            t.company === me && seatName(t) === seatName(next) ? next : t,
          );
        });
      if (next.page) opened.push({ entry: next, page: next.page, own: own?.statement ?? null });
    }
    keepSeeds(
      ref,
      opened.map((one) => one.page),
    );
    return opened;
  }
  /** A carrier's logger signs with the seed of its newest try that has a waybill. */
  function keepSeeds(ref: string, pages: readonly SeatPage[]) {
    const newest = new Map<number, { attempt: number; seed: string }>();
    for (const [tried, seed] of pages.flatMap((page) => Object.entries(page.seeds))) {
      const [position = 0, attempt = 0] = tried.split("/").map(Number);
      if (attempt >= (newest.get(position)?.attempt ?? 0)) newest.set(position, { attempt, seed });
    }
    for (const [position, { seed }] of newest) shelf.logger(ref, position, seed);
  }
  /** The places that a company holds in one order, as one view of it. The newest page says what the order is. */
  function join(ref: string, opened: readonly Opened[]): Shown | null {
    const pages = opened.map((o) => o.page).sort((a, b) => b.revision - a.revision);
    const [first] = pages;
    if (!first) return null;
    const places = new Map<number, PagePlace>();
    const trips = new Map<string, SeatPage["trips"][number]>();
    for (const page of pages) {
      for (const place of page.places) {
        const known = places.get(place.position);
        const same = known?.company && known.company.address === place.company?.address;
        // Only a carrier's page has the statements, and a page of a try that is over leaves out who came later.
        const more = known?.company ? same && place.statement && !known.statement : place.company;
        if (!known || more) places.set(place.position, place);
      }
      for (const trip of page.trips) if (!trips.has(triedAs(trip))) trips.set(triedAs(trip), trip);
    }
    const all = [...trips.values()].sort((a, b) => a.position - b.position || a.attempt - b.attempt);
    const keys = Object.assign({}, ...pages.map((page) => page.reportKeys).reverse());
    const own = opened.flatMap(({ entry, own }) => (own ? [[numberOf(entry.slot), own] as const] : []));
    const newest = entries(ref).findLast((t) => opened.some((o) => seatName(o.entry) === seatName(t)));
    /** Its page names a company only once the shipper has read its answer. It knows its own places before that. */
    const at = (slot: string): Named | null => {
      const place = opened.find(({ entry }) => entry.slot === slot);
      return place ? { address: place.entry.address, name: called().name } : null;
    };
    return {
      ref,
      me: newest?.address ?? me,
      shipper: first.shipper,
      number: first.number,
      goods: first.goods,
      tripCount: first.tripCount,
      revision: first.revision,
      places: [...places.values()]
        .sort((a, b) => a.position - b.position)
        .map((place) => ({ ...place, company: place.company ?? at(`stop:${place.position}`) })),
      trips: all.map((t) => ({
        ...t,
        ...(!t.waybillId && {
          carrier: t.carrier ?? at(`carrier:${t.position}`),
          giver: t.giver ?? (t.from === "stop" ? at(`stop:${t.position - 1}`) : null),
          receiver: t.receiver ?? at(`stop:${t.position}`),
        }),
        live: t.live && !all.some((o) => o.position === t.position && o.attempt > t.attempt),
      })),
      own: new Map(own),
      reportKey: (tried) => keys[triedAs(tried)],
    };
  }
  async function memberView(facts: OrderFacts, opened: readonly Opened[]): Promise<Shipment> {
    const { ref } = facts;
    const shown = join(ref, opened);
    // The shipper in another browser than the one that wrote the order sees the places it holds, as a stop does.
    // A company of the browser that wrote the order can have the id that its lock kept.
    const sealed = shelf.held(ref)?.sealed;
    const view = shown && (await openView(shown, facts, "member", { owns, sealed }));
    return asOf(view ?? closedView(facts, sealed));
  }
  async function visit(ref: string) {
    return inTurn(ref, async () => {
      const facts = await wire.get(ref);
      return { facts, opened: await open(ref, facts) };
    });
  }
  const get = async (ref: string): Promise<Shipment> => {
    if (written(ref)) return shipper.get(ref);
    const { facts, opened } = await visit(ref);
    return memberView(facts, opened);
  };
  async function row(facts: OrderFacts): Promise<Summary> {
    const own = written(facts.ref);
    if (own) return rowOf(await view(own, facts));
    const places = entries(facts.ref);
    const held = facts.mine.flatMap((m) => {
      const entry = places.find((t) => seatName(t) === seatName(m));
      return entry ? [{ entry, late: (entry.page?.revision ?? 0) < m.pageRevision }] : [];
    });
    // Once, and not at every reading of the list: the same page may not open the next time either.
    const seen = `${me}/${facts.ref}`;
    const late = held.filter((one) => one.late).map(({ entry }) => seatName(entry));
    const news = `${late}/${facts.updatedAt}`;
    if (late.length && looked.get(seen) !== news)
      try {
        const shipment = await get(facts.ref);
        looked.set(seen, news);
        return rowOf(shipment);
      } catch (error) {
        // The list still shows what this browser had of it.
        if (!(error instanceof ShipFault)) throw error;
      }
    const opened = held.flatMap(({ entry }) =>
      entry.page ? [{ entry, page: entry.page, own: null }] : [],
    );
    return rowOf(await memberView(facts, opened));
  }
  const older = async (before?: string) => {
    const page = await old.list(before);
    return { ...page, next: page.next && `o~${page.next}` };
  };
  async function list(before?: string): ReturnType<ShipApi["list"]> {
    if (before && !before.startsWith("p~")) return older(before.replace(/^o~/, ""));
    if (!before)
      for (const [ref, plan] of Object.entries(shelf.book().written))
        if (!plan.sent && written(ref))
          await inTurn(ref, () => send(mine(ref))).catch((error: unknown) => {
            if (!(error instanceof ShipFault)) throw error;
          });
    let page: OrderPage;
    try {
      page = await wire.list(before?.slice(2));
    } catch (error) {
      // A server without the tables of private orders still has the older ones. Whoever has a private order here is
      // told that Steed does not answer, and not shown a list without it.
      const { written, taken } = shelf.book();
      const has =
        Object.values(written).some((plan) => plan.company === me) ||
        Object.values(taken).some((places) => places.some((t) => t.company === me));
      if (before || has || !(error instanceof ShipFault && error.status >= 500)) throw error;
      return older();
    }
    const shipments: Summary[] = [];
    for (const facts of page.orders) if (isRef(facts.ref)) shipments.push(await row(facts));
    if (page.next) return { shipments, next: `p~${page.next}`, ledger: page.ledger };
    const rest = await older();
    const [a, b] = [page.ledger, rest.ledger];
    const ledger = a.stale || (!b.stale && (a.at ?? 0) >= (b.at ?? 0)) ? a : b;
    return { shipments: [...shipments, ...rest.shipments], next: rest.next, ledger };
  }

  /** The name that this company goes by here. One that only the server has comes home, and the server lets go of it. */
  async function company(): Promise<Company> {
    const server = await old.company();
    const theirs = plainName(server.name);
    if (server.name !== null) {
      const asked = askedNames.get(shelf) ?? new Set();
      askedNames.set(shelf, asked);
      try {
        if (shelf.book().names[me] === undefined && theirs)
          shelf.change((book) => {
            book.names[me] = theirs;
          });
        if (shelf.book().names[me] !== undefined && !asked.has(me)) {
          asked.add(me);
          void forgetName();
        }
      } catch (error) {
        // A browser that keeps nothing leaves the name where it is.
        if (!(error instanceof StoreFault)) throw error;
      }
    }
    return { ...server, name: called().name ?? server.name };
  }
  async function forgetName() {
    try {
      const { kept: stays } = await wire.forgetName();
      if (shelf.book().named.includes(me) === stays) return;
      shelf.change((book) => {
        book.named = [...book.named.filter((address) => address !== me), ...(stays ? [me] : [])];
      });
    } catch {
      // The next page that loads asks again.
    }
  }
  async function nameCompany(name: string): Promise<Company> {
    const plain = plainName(name);
    if (!plain) throw misfit("Use one line of at most 60 characters.");
    shelf.change((book) => {
      book.names[me] = plain;
    });
    return { address: me, name: plain };
  }

  async function preview(token: string): Promise<InvitePreview> {
    if (!isPrivate(token)) return old.preview(token);
    const { preview: shown, facts } = await previewOf(reader, token);
    try {
      const { mine: places } = await wire.get(facts.ref);
      return { ...shown, mine: places.map(({ slot, signs }) => ({ slot, made: signs !== null })) };
    } catch (error) {
      if (said(error, "NOT_FOUND")) return { ...shown, mine: [] };
      if (error instanceof ShipFault) return shown;
      throw error;
    }
  }

  /** Whether the place in an answer is this company's own, as this browser or another one of it took it. */
  async function takeUp(ref: string, secret: string, place: MySeat): Promise<{ id: string }> {
    if (!isRef(ref) || place.page === null) throw damaged();
    const page = await openPlace(secret, ref, place, place.page);
    const own = page && (await answered(secret, ref, place));
    if (!page || !own) throw damaged();
    const { slot, round } = place;
    const had = entries(ref).find((t) => seatName(t) === seatName(place));
    // The key that this browser made and has kept is its own word against the server's.
    const box = had?.address === own.address && had.kept ? had.kept : own.kept;
    keep(ref, { company: me, slot, round, seat: secret, address: own.address, kept: box, page });
    keepSeeds(ref, [page]);
    return { id: ref };
  }
  async function accept(token: string, as: "made" | "usual" = "usual"): Promise<{ id: string }> {
    if (!isPrivate(token)) {
      // An older order's pages read the names on the server.
      const { name } = called();
      if (name) await old.nameCompany(name);
      return old.accept(token);
    }
    if (!canLock()) throw cannotLock();
    const secret = readPart("i2", token);
    if (!secret) throw damaged();
    const facts = await reader.invite(tokenOf(secret));
    if (!HAS.invite(facts)) throw garbled();
    if (facts.accepted) {
      const { ref, seat: place } = await wire.open(tokenOf(secret));
      return inTurn(ref, () => takeUp(ref, secret, place));
    }
    const { page } = await openInvite(secret, facts);
    const { ref, slot, round } = facts;
    const made = as === "made" ? await makeAddress(ref, slot, round, secret) : null;
    const address = made?.address ?? me;
    const { name } = made?.statement ?? called();
    const reply: Reply = {
      ...{ v: 1, ref, slot, round, company: { address: me, name }, address },
      statement: made?.statement ?? null,
    };
    const box = await lockAs(replyKey(secret), about("reply", ref, facts), reply, (locked) =>
      openReply(secret, { ref, slot, round }, locked),
    );
    const own = made && JSON.stringify(made.kept);
    return inTurn(ref, async () => {
      const before = entries(ref).find((t) => seatName(t) === seatName(facts));
      const entry: Taken = {
        ...{ company: me, slot, round, seat: secret, address, kept: made?.kept ?? null, page },
      };
      // A browser that keeps nothing stops here: it could never open the place again.
      keep(ref, entry);
      let answer: Awaited<ReturnType<PrivateWire["accept"]>>;
      try {
        answer = await wire.accept({
          token: tokenOf(secret),
          reply: box,
          ...(made && own && { signs: made.address, kept: own, held: made.held }),
        });
      } catch (error) {
        // The server said no, so this press took nothing. After silence it may have: the next press finds out.
        if (refused(error))
          shelf.change((book) => {
            const all = book.taken[ref] ?? [];
            book.taken[ref] = [
              ...all.filter((t) => t.company !== me || seatName(t) !== seatName(entry)),
              ...(before ? [before] : []),
            ];
          });
        throw error;
      }
      const { seat: place } = answer;
      const same =
        answer.ref === ref &&
        seatName(place) === seatName(facts) &&
        place.signs === (made?.address ?? null) &&
        place.kept === own;
      if (!same)
        throw new ShipFault(
          409,
          "NOT_MINE",
          "Steed did not keep what this browser sent. Press accept again on this device.",
          true,
        );
      const newer = place.page === null ? null : await openPlace(secret, ref, place, place.page);
      if (newer) keep(ref, { ...entry, page: newer });
      if (made) void fill(made.address);
      return { id: ref };
    });
  }
  /** An address for this order: the one that this company has in it already, on whatever device, or a new one. */
  async function makeAddress(ref: string, slot: string, round: number, secret: string) {
    if (!ON.stops) throw new StopFault("unable");
    const places = await wire.get(ref).then(
      (facts) => facts.mine,
      (error: unknown) => {
        if (said(error, "NOT_FOUND")) return [];
        throw error;
      },
    );
    const before = places.find((m) => m.signs !== null);
    const box = before && readKept(before.kept);
    if (before && !box) throw new StopFault("other");
    const had = before?.signs && box ? { address: before.signs, kept: box } : null;
    const { name } = called();
    const made = await makeStop({ seat, ref, slot, round, name, secret, had, shelf });
    if (had && made.address !== had.address) throw new StopFault("other");
    if (!(await checkStatement({ ref, slot }, made.statement))) throw new StopFault("unable");
    return made;
  }
  /** Signs once more, with the passkey of now, that the addresses made for this order are this company's. */
  async function vouchAgain(ref: string): Promise<void> {
    const { facts } = await visit(ref);
    let done = false;
    for (const m of facts.mine) {
      const entry = entries(ref).find((t) => seatName(t) === seatName(m));
      const own = entry ? await answered(entry.seat, ref, m) : null;
      if (!entry || !own?.statement || m.signs === null || m.kept === null) continue;
      const { slot, round } = m;
      const statement = await signAgain(seat, { ref, slot }, own.statement);
      const reply: Reply = {
        ...{ v: 1, ref, slot, round, company: { address: me, name: statement.name } },
        ...{ address: m.signs, statement },
      };
      if (!(await checkStatement({ ref, slot }, statement))) throw new StopFault("unable");
      const box = await lockAs(replyKey(entry.seat), about("reply", ref, m), reply, (locked) =>
        openReply(entry.seat, { ref, slot, round }, locked),
      );
      const { signs, kept: same } = m;
      await inTurn(ref, () =>
        wire.accept({ token: tokenOf(entry.seat), reply: box, signs, kept: same }),
      );
      done = true;
    }
    if (!done) throw none();
  }

  async function report(ref: string, given: Omit<ReportBox, "v">): Promise<Report> {
    const invalid = (why: string) => new ShipFault(422, "INVALID_PROOF", why);
    const fields = parseReport(given.text);
    if (!fields) throw invalid("This is not a stop report.");
    if (fields.note !== (given.note ? digest(given.note) : "0".repeat(64)))
      throw invalid("The note is not the one that was signed.");
    if (!(await reportSigner(given.text, given.signature)))
      throw invalid("The signature does not fit the report.");
    const own = written(ref);
    const { facts, shown } = own
      ? await inTurn(ref, () => read(ref)).then(({ facts, own: now }) => ({
          facts,
          shown: {
            trips: fullPageOf(orderOf(now)).trips,
            reportKey: (t: { position: number; attempt: number }): string | undefined =>
              reportKey(now.key, t.position, t.attempt),
          },
        }))
      : await visit(ref).then(({ facts, opened }) => ({ facts, shown: join(ref, opened) }));
    const trip = shown?.trips.find((t) => t.waybillId === fields.waybill);
    const key = trip && shown?.reportKey(trip);
    if (!trip || !key) throw new ShipFault(409, "SOURCE_MISMATCH", WORDS.SOURCE_MISMATCH);
    const addresses = [me, ...entries(ref).map((t) => t.address)];
    if (!addresses.includes(fields.stop))
      throw new ShipFault(403, "NOT_AUTHORIZED", "Only the stop that signed a report may send it.");
    if (trip[fields.role]?.address !== fields.stop)
      throw invalid("That is not this company's role on the trip.");
    const at = { ...{ ref, position: trip.position, attempt: trip.attempt }, waybillId: fields.waybill };
    const filed = ({ id, createdAt }: { id: string; createdAt: number }): Report => ({
      ...{ id, waybillId: fields.waybill, signer: { address: fields.stop, name: called().name } },
      ...{ text: given.text, signature: given.signature, note: given.note, createdAt },
    });
    // The same report again is the same one. Locked anew it would look like another to the server.
    for (const one of facts.reports ?? []) {
      if (one.signer !== fields.stop || one.waybillId !== fields.waybill) continue;
      if ((await openReport(key, at, one.box))?.text === given.text) return filed(one);
    }
    const { text, signature, note } = given;
    const inside: ReportBox = { v: 1, text, signature, note };
    const box = await lockAs(
      key,
      `report|${ref}|${at.position}|${at.attempt}|${at.waybillId}`,
      inside,
      (locked) => openReport(key, at, locked),
    );
    return filed(
      await wire.report(ref, {
        ...{ position: at.position, attempt: at.attempt, waybillId: at.waybillId, box },
      }),
    );
  }

  return {
    shared: old.shared,
    company,
    nameCompany,
    list,
    create: shipper.create,
    get: (id) => (isRef(id) ? get(id) : old.get(id)),
    savePlan: (id, revision, draft) =>
      isRef(id) ? shipper.savePlan(id, revision, draft) : old.savePlan(id, revision, draft),
    remove: (id) => (isRef(id) ? shipper.remove(id) : old.remove(id)),
    invite: (id, invites) => (isRef(id) ? shipper.invite(id, invites) : old.invite(id, invites)),
    removeInvite: (id, slot) =>
      isRef(id) ? shipper.removeInvite(id, slot) : old.removeInvite(id, slot),
    accept,
    seal: (id, key, of) => (isRef(id) ? shipper.seal(id, key, of) : old.seal(id, key, of)),
    link: (id, position, attempt, waybillId) =>
      isRef(id)
        ? shipper.link(id, position, attempt, waybillId)
        : old.link(id, position, attempt, waybillId),
    saveTrip: (id, position, plan) =>
      isRef(id) ? shipper.saveTrip(id, position, plan) : old.saveTrip(id, position, plan),
    report: (id, given) => (isRef(id) ? report(id, given) : old.report(id, given)),
    vouchAgain,
    shareResult: shipper.shareResult,
    preview,
  };
}

const isPrivate = (token: string) => token.startsWith("i2.");
/** A place's page, if everybody whose address was made for the order signed for it. */
async function openPlace(
  secret: string,
  ref: string,
  { slot, round }: { slot: string; round: number },
  box: string,
): Promise<SeatPage | null> {
  const page = await openSeat(secret, { ref, slot, round }, box);
  return page && (await allSigned(ref, page.places)) ? page : null;
}
type Waiting = Extract<InviteFacts, { accepted: false }>;
async function openInvite(secret: string, facts: Waiting): Promise<{ page: SeatPage }> {
  const page = isRef(facts.ref) ? await openPlace(secret, facts.ref, facts, facts.box) : null;
  if (page?.shipper.address !== facts.shipper) throw damaged();
  return { page };
}
/** What an invitation says before anybody accepts it. The server is shown a token, and never the link. */
async function previewOf(
  reader: PrivateReader,
  token: string,
): Promise<{ preview: InvitePreview; facts: Waiting }> {
  if (!canLock()) throw cannotLock();
  const secret = readPart("i2", token);
  if (!secret) throw damaged();
  const facts = await reader.invite(tokenOf(secret));
  if (!HAS.invite(facts)) throw garbled();
  if (facts.accepted)
    throw new ShipFault(
      409,
      "ACCEPTED",
      "This invitation was accepted. It opens for that company only.",
    );
  const { page } = await openInvite(secret, facts);
  const position = numberOf(facts.slot);
  const carrier = kindOf(facts.slot) === "carrier";
  const stop = (n: number) => {
    const at = page.places.find((p) => p.position === n);
    return at ? { name: at.name, place: at.place } : null;
  };
  const trip = page.trips.find((t) => t.live && t.position === position);
  const receiver = trip?.receiver?.address;
  return {
    facts,
    preview: {
      ref: facts.ref,
      shipper: page.shipper,
      label: page.label,
      role: carrier ? "carrier" : "stop",
      position,
      tripCount: page.tripCount,
      goods: page.goods,
      from: stop(position - 1),
      to: stop(carrier ? position : position + 1),
      terms: carrier && trip ? trip.terms : null,
      shipperSigns: carrier && receiver ? receiver === page.shipper.address : null,
      expiresAt: facts.expiresAt,
    },
  };
}

/** What a stand-in answers for an order that it does not have. */
export const gone = async (): Promise<never> => {
  throw new ShipFault(404, "NOT_FOUND", "There is no such order.");
};
/** The same for a link's reader. An invitation that starts with "i2." is private. */
export function withPrivateReader(
  old: Pick<ShipApi, "shared" | "preview">,
  asked: PrivateReader,
): PublicApi {
  const reader = plainly(asked);
  return {
    shared: old.shared,
    preview: async (token) =>
      isPrivate(token) ? (await previewOf(reader, token)).preview : old.preview(token),
    async full(link: ShipmentLink) {
      const unreadable = () => damaged("This link's order cannot be read. Ask for the link again.");
      if (!canLock()) throw unreadable();
      const facts = await reader.full(tokenOf(link.key));
      const ref = refOf(link.key);
      const page =
        facts.ref === ref && HAS.full(facts) ? await openFull(link.key, ref, facts.box) : null;
      const order = page && readText(page.order);
      const route = page && (await routeOf({ ...page, ref }, facts.trips));
      if (!order || !route) throw unreadable();
      const reports: Report[] = [];
      const bad = new Map<number, number>();
      for (const one of facts.reports) {
        const key = reportKey(link.key, one.position, one.attempt);
        const inside = await openReport(key, { ref, ...one }, one.box);
        if (!inside) {
          bad.set(one.position, (bad.get(one.position) ?? 0) + 1);
          continue;
        }
        const { text, signature, note } = inside;
        const { id, waybillId, signer: address, createdAt } = one;
        const signer = route.stops.find((s) => s.company?.address === address)?.company;
        reports.push({
          ...{ id, waybillId, signer: signer ?? { address, name: null } },
          ...{ text, signature, note, createdAt },
        });
      }
      return {
        shipmentId: shipmentId(link),
        number: order.number,
        goods: order.goods,
        shipper: page.shipper,
        ...route,
        reports,
        ...(bad.size && {
          badReports: [...bad].map(([position, count]) => ({ position, count, unread: 0 })),
        }),
        ledger: facts.ledger,
        orderFile: page.order,
      };
    },
    async result(secret) {
      if (!canLock()) throw cannotLock();
      const { box, outcome } = await reader.result(tokenOf(secret));
      const page = await openResult(secret, box);
      if (!page || !["proven", "not-proven", "not-arrived", "open"].includes(outcome))
        throw damaged("This link cannot be read. Ask for it again.");
      return { ...page, outcome };
    },
  };
}
