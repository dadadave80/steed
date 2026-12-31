// What the locked boxes of a private order hold: who gets to see what, and the checks on everything that comes out of
// one. A box opens for whoever has its key, and that is all it proves. So each value is built anew here from the fields
// that belong there, and a page with one field too many, too few or out of its limits counts as if it had not opened.
import { openBox, orderKey, pageKey, replyKey, reportKey } from "@steed/sdk/private";
import type {
  From,
  FullPage,
  Goods,
  Named,
  PagePlace,
  PageTrip,
  Reply,
  ReportBox,
  ResultPage,
  SeatPage,
  TripFacts,
} from "@steed/sdk/private-wire";
import { carrierSeed } from "@steed/sdk/shipment";
import type { Mode, Terms } from "@steed/sdk/shipment-wire";
import { plainName, plainText, type Statement } from "@steed/sdk/stop-address";
import { StrKey } from "@stellar/stellar-sdk";
import type { Written, WrittenSeat, WrittenTrip } from "./book";

/** What an order's pages are made of. text is the one that is hashed into the shipment's id. */
export type PrivateOrder = { ref: string; text: string; shipper: Named; written: Written };
export type ReportPlace = Pick<TripFacts, "position" | "attempt" | "waybillId"> & { ref: string };
type SeatPlace = { ref: string; slot: string; round: number };
export type OrderText = {
  v: 1;
  number: string;
  goods: Goods;
  deliverTo: string;
  needBy: string;
  note: string;
  stops: { name: string; place: string }[];
};

/** The most bytes of an order's text. */
export const TEXT_BYTES = 8_192;
const TRIPS = 6;
const TRIES = 12;
const MODES: readonly Mode[] = ["boat", "truck", "drone", "other"];
const FROM: readonly From[] = ["stop", "carrier", "shipper"];
/** A key's 64 bytes, or what a passkey's device answered. */
const KEY_SIGNED = /^[A-Za-z0-9+/]{86}==$/;
const PASSKEY_SIGNED = /^p1\.[A-Za-z0-9_-]{400,3000}$/;
const HEX = /^[0-9a-f]{64}$/;
const bytes = (text: string) => new TextEncoder().encode(text).length;
const triedAs = (t: { position: number; attempt: number }) => `${t.position}/${t.attempt}`;

// One check for each kind of value. Each gives the value back with its type, or throws.
function must(right: boolean): asserts right {
  if (!right) throw Error("Not what it must be");
}
function record(value: unknown): Record<string, unknown> {
  must(typeof value === "object" && value !== null && !Array.isArray(value));
  return Object.fromEntries(Object.entries(value));
}
/** The fields of an object that has exactly these names. Those after the "?" may be missing. */
function fields(value: unknown, names: string): Record<string, unknown> {
  const [due = [], free = []] = names.split("?").map((part) => part.split(" ").filter(Boolean));
  const all = record(value);
  const there = Object.keys(all);
  must(due.every((name) => there.includes(name)));
  must(there.every((name) => due.includes(name) || free.includes(name)));
  return all;
}
function string(value: unknown, most = Number.POSITIVE_INFINITY): string {
  must(typeof value === "string" && value.length <= most);
  return value;
}
/** Words that somebody typed. A sign in them that nobody sees could turn a name or an amount beside them round. */
function typed(value: unknown, most = Number.POSITIVE_INFINITY, lines = false): string {
  const text = string(value, most);
  must(plainText(text, lines) === text);
  return text;
}
function words(value: unknown, most: number): string {
  const text = typed(value, most);
  must(text.trim() !== "");
  return text;
}
function matching(value: unknown, ...patterns: RegExp[]): string {
  const text = string(value);
  must(patterns.some((pattern) => pattern.test(text)));
  return text;
}
function whole(value: unknown, from: number, to: number): number {
  must(typeof value === "number" && Number.isInteger(value) && value >= from && value <= to);
  return value;
}
function one<T extends string>(value: unknown, all: readonly T[]): T {
  const found = all.find((known) => known === value);
  must(found !== undefined);
  return found;
}
const orNull = <T>(value: unknown, check: (value: unknown) => T): T | null =>
  value === null ? null : check(value);
function list<T>(value: unknown, from: number, to: number, check: (value: unknown) => T): T[] {
  must(Array.isArray(value) && value.length >= from && value.length <= to);
  return value.map((item) => check(item));
}
/** The first version of a page. */
function first(value: unknown): 1 {
  must(value === 1);
  return 1;
}
function same(value: unknown, due: string): string {
  must(value === due);
  return due;
}

const isAccount = (address: string) => StrKey.isValidEd25519PublicKey(address);
function company(value: unknown): string {
  const address = string(value);
  must(isAccount(address) || StrKey.isValidContract(address));
  return address;
}
const nameOrNull = (value: unknown) =>
  orNull(value, (name) => {
    const text = string(name);
    must(plainName(text) === text);
    return text;
  });
function named(value: unknown): Named {
  const f = fields(value, "address name");
  return { address: company(f.address), name: nameOrNull(f.name) };
}
/** Its shape. Whether the two keys signed it is for checkStatement, by everybody who relies on it. */
function statement(value: unknown): Statement {
  const f = fields(value, "round company name address byCompany byAddress");
  const signed = {
    round: whole(f.round, 1, 60),
    company: company(f.company),
    name: nameOrNull(f.name),
    address: company(f.address),
    byCompany: matching(f.byCompany, KEY_SIGNED, PASSKEY_SIGNED),
    byAddress: matching(f.byAddress, KEY_SIGNED),
  };
  must(isAccount(signed.address) && signed.address !== signed.company);
  return signed;
}
function goodsIn(value: unknown): Goods {
  const goods = list(value, 1, 20, (item) => {
    const f = fields(item, "name quantity unit");
    return {
      name: words(f.name, TEXT_BYTES),
      quantity: whole(f.quantity, 1, 4_294_967_295),
      unit: typed(f.unit, TEXT_BYTES),
    };
  });
  // A stop's report carries the sum in 32 bits.
  must(goods.reduce((sum, line) => sum + line.quantity, 0) <= 4_294_967_295);
  return goods;
}
function stopIn(value: unknown) {
  const f = fields(value, "name place");
  return { name: words(f.name, 60), place: typed(f.place, 80) };
}
function placeIn(value: unknown): PagePlace {
  const {
    position,
    company,
    statement: said,
    ...stop
  } = fields(value, "position name place company ? statement");
  const place = {
    position: whole(position, 0, TRIPS),
    ...stopIn(stop),
    company: orNull(company, named),
  };
  if (said === undefined) return place;
  const signed = statement(said);
  must(signed.address === place.company?.address && signed.name === place.company.name);
  return { ...place, statement: signed };
}
function termsIn(value: unknown): Terms {
  const f = fields(value, "pickupFee deliveryFee bonus pickupBy deliverBy proveSecs");
  // Stroops. The contract wants something for the delivery and for the proof.
  const [any, some] = [/^(0|[1-9]\d{0,17})$/, /^[1-9]\d{0,17}$/];
  const terms = {
    pickupFee: matching(f.pickupFee, any),
    deliveryFee: matching(f.deliveryFee, some),
    bonus: matching(f.bonus, some),
    pickupBy: whole(f.pickupBy, 1, 4_102_444_800),
    deliverBy: whole(f.deliverBy, 1, 4_102_444_800),
    proveSecs: whole(f.proveSecs, 60, 86_400),
  };
  must(terms.deliverBy - terms.pickupBy >= 60);
  return terms;
}
function tripIn(value: unknown): PageTrip {
  const f = fields(value, "position attempt live mode from terms waybillId carrier giver receiver");
  must(typeof f.live === "boolean");
  const trip = {
    position: whole(f.position, 1, TRIPS),
    attempt: whole(f.attempt, 0, 4),
    live: f.live,
    mode: one(f.mode, MODES),
    from: one(f.from, FROM),
    terms: termsIn(f.terms),
    waybillId: orNull(f.waybillId, (id) => matching(id, HEX)),
    carrier: orNull(f.carrier, named),
    giver: orNull(f.giver, named),
    receiver: orNull(f.receiver, named),
  };
  must(trip.waybillId === null || !!(trip.carrier && trip.giver && trip.receiver));
  return trip;
}
/** The stops and tries of a page: exactly these stops in their order, and no try or live trip twice. */
function route(f: Record<string, unknown>, stops: readonly number[], trips: readonly number[]) {
  const places = list(f.places, stops.length, stops.length, placeIn);
  must(places.every((place, n) => place.position === stops[n]));
  const all = list(f.trips, 0, TRIES, tripIn);
  must(all.every((trip) => trips.includes(trip.position)));
  must(new Set(all.map(triedAs)).size === all.length);
  const live = all.filter((trip) => trip.live);
  must(new Set(live.map((trip) => trip.position)).size === live.length);
  return { places, trips: all };
}
/** A secret for each of some tries, by "<position>/<attempt>". */
const secretsIn = (value: unknown) =>
  Object.fromEntries(
    Object.entries(record(value)).map(([tried, secret]) => [
      matching(tried, /^[1-6]\/[0-4]$/),
      matching(secret, HEX),
    ]),
  );
/** The numbers of the stops and trips that a place has to do with. */
function reach(slot: string, tripCount: number) {
  const [kind, place] = slot.split(":");
  const n = Number(place);
  const within = (all: number[], from: number) => all.filter((at) => at >= from && at <= tripCount);
  return kind === "stop"
    ? { stops: within([n - 1, n, n + 1], 0), trips: within([n, n + 1], 1) }
    : { stops: within([n - 1, n], 0), trips: within([n], 1) };
}

/** An order's text, or null when it is not exactly as Steed writes one. */
export function readText(text: string): OrderText | null {
  try {
    must(bytes(text) <= TEXT_BYTES);
    const f = fields(JSON.parse(text), "v number goods deliverTo needBy note stops");
    const order = {
      v: first(f.v),
      number: words(f.number, TEXT_BYTES),
      goods: goodsIn(f.goods),
      deliverTo: typed(f.deliverTo),
      needBy: typed(f.needBy),
      note: typed(f.note, TEXT_BYTES, true),
      stops: list(f.stops, 2, TRIPS + 1, stopIn),
    };
    must(JSON.stringify(order) === text);
    return order;
  } catch {
    return null;
  }
}
function textOf(text: string): OrderText {
  const order = readText(text);
  must(order !== null);
  return order;
}

function seatPage(value: unknown, at: SeatPlace): SeatPage {
  const f = fields(
    value,
    "v ref slot round revision label number goods shipper tripCount places trips seeds reportKeys",
  );
  const tripCount = whole(f.tripCount, 1, TRIPS);
  const near = reach(at.slot, tripCount);
  const page = {
    v: first(f.v),
    ref: same(f.ref, at.ref),
    slot: same(f.slot, at.slot),
    round: whole(f.round, at.round, at.round),
    revision: whole(f.revision, 1, 1_000_000),
    label: words(f.label, 60),
    number: words(f.number, TEXT_BYTES),
    goods: goodsIn(f.goods),
    shipper: named(f.shipper),
    tripCount,
    ...route(f, near.stops, near.trips),
    seeds: secretsIn(f.seeds),
    reportKeys: secretsIn(f.reportKeys),
  };
  const locked = page.trips.filter((trip) => trip.waybillId !== null);
  must(Object.keys(page.reportKeys).sort().join() === locked.map(triedAs).sort().join());
  const seeds = Object.keys(page.seeds);
  if (at.slot.startsWith("carrier")) {
    must(seeds.every((tried) => tried in page.reportKeys));
    // It has a seed for each waybill that it carries. The only other one it sees is one that starts with it.
    must(locked.every((trip) => seeds.includes(triedAs(trip)) || trip.from === "carrier"));
  } else must(!seeds.length && page.places.every((place) => !place.statement));
  return page;
}
function fullPage(value: unknown, ref: string): FullPage {
  const f = fields(value, "v ref revision order shipper places trips");
  const order = string(f.order);
  const { stops } = textOf(order);
  const page = {
    v: first(f.v),
    ref: same(f.ref, ref),
    revision: whole(f.revision, 1, 1_000_000),
    order,
    shipper: named(f.shipper),
    ...route(
      f,
      stops.map((_, n) => n),
      stops.slice(1).map((_, n) => n + 1),
    ),
  };
  // Only the text is hashed into the shipment's id, so a stop beside it has to say the same.
  must(
    page.places.every((place, n) => place.name === stops[n]?.name && place.place === stops[n]?.place),
  );
  return page;
}
function replyIn(value: unknown, at: SeatPlace): Reply {
  const f = fields(value, "v ref slot round company address statement");
  const reply = {
    v: first(f.v),
    ref: same(f.ref, at.ref),
    slot: same(f.slot, at.slot),
    round: whole(f.round, at.round, at.round),
    company: named(f.company),
    address: company(f.address),
    statement: orNull(f.statement, statement),
  };
  const { company: usual, address, statement: said } = reply;
  if (address === usual.address) must(said === null);
  else {
    must(said !== null && at.slot.startsWith("stop"));
    must(said.company === usual.address && said.name === usual.name);
    must(said.address === address && said.round === at.round);
  }
  return reply;
}
function reportIn(value: unknown): ReportBox {
  const f = fields(value, "v text signature note");
  const report = {
    v: first(f.v),
    text: string(f.text, 1_000),
    signature: matching(f.signature, KEY_SIGNED, PASSKEY_SIGNED),
    note: typed(f.note, 500, true),
  };
  must(bytes(report.note) <= 500);
  return report;
}
function resultPage(value: unknown): ResultPage {
  const f = fields(value, "v number goods to shipper");
  return {
    v: first(f.v),
    number: words(f.number, TEXT_BYTES),
    goods: goodsIn(f.goods),
    to: stopIn(f.to),
    shipper: nameOrNull(f.shipper),
  };
}

async function open<T>(key: string, about: string, box: string, check: (value: unknown) => T) {
  const value = await openBox(key, about, box);
  try {
    return check(value);
  } catch {
    return null;
  }
}
const placed = ({ ref, slot, round }: SeatPlace) => `${ref}|${slot}|${round}`;
/** Opens and checks one box. Null when it does not open or is not exactly what it must be. seat is the invitation's secret. */
export const openSeat = (seat: string, at: SeatPlace, box: string): Promise<SeatPage | null> =>
  open(pageKey(seat), `seat|${placed(at)}`, box, (value) => seatPage(value, at));
/** key is the full link's. */
export const openFull = (key: string, ref: string, box: string): Promise<FullPage | null> =>
  open(pageKey(key), `full|${ref}`, box, (value) => fullPage(value, ref));
export const openReply = (seat: string, at: SeatPlace, box: string): Promise<Reply | null> =>
  open(replyKey(seat), `reply|${placed(at)}`, box, (value) => replyIn(value, at));
/** key is the report key of this one try. Who signed the report is still to be checked. */
export const openReport = (
  key: string,
  { ref, position, attempt, waybillId }: ReportPlace,
  box: string,
): Promise<ReportBox | null> =>
  open(key, `report|${ref}|${position}|${attempt}|${waybillId}`, box, reportIn);
/** secret is the result link's. */
export const openResult = (secret: string, box: string): Promise<ResultPage | null> =>
  open(pageKey(secret), "result", box, resultPage);

type Answered = WrittenSeat & { reply: Reply };
const answered = (seat: WrittenSeat): seat is Answered => seat.reply !== null && seat.reply !== "bad";
/** Who has a place now: the newest company that answered well and was not let go. */
export const holderOf = (written: Pick<Written, "seats">, slot: string): Answered | undefined =>
  written.seats
    .filter(answered)
    .filter((seat) => seat.slot === slot && !seat.end)
    .sort((a, b) => b.round - a.round)[0];

/** The parts that both kinds of pages are made of. */
function partsOf({ text, shipper, written }: PrivateOrder) {
  const order = textOf(text);
  // A company's name is the one that it gave last. An address on an old waybill keeps the name of whoever had it.
  const names = new Map(
    written.seats
      .filter(answered)
      .sort((a, b) => (a.acceptedAt ?? 0) - (b.acceptedAt ?? 0))
      .map(({ reply }) => [reply.address, reply.company.name]),
  ).set(shipper.address, shipper.name);
  const called = (address: string | null | undefined): Named | null =>
    address ? { address, name: names.get(address) ?? null } : null;
  const at = (slot: string) => called(holderOf(written, slot)?.reply.address);

  function place(position: number, signed: boolean): PagePlace {
    const stop = order.stops[position];
    must(stop !== undefined);
    const said = signed && holderOf(written, `stop:${position}`)?.reply.statement;
    // Beside a statement stands the name that is signed in it, also where the company has called itself anew since.
    const company = said ? { address: said.address, name: said.name } : at(`stop:${position}`);
    return { position, ...stop, company, ...(said && { statement: said }) };
  }
  /** Before its lock a try has the companies that hold the places now. After it, the ones on its waybill. */
  function trip(t: WrittenTrip): PageTrip {
    const { position, attempt, live, mode, from, terms, waybillId } = t;
    const giver =
      from === "stop" ? at(`stop:${position - 1}`) : from === "shipper" ? shipper : called(t.giver);
    const planned = { carrier: at(`carrier:${position}`), giver, receiver: at(`stop:${position}`) };
    const locked = { carrier: called(t.carrier), giver: called(t.giver), receiver: called(t.receiver) };
    return { position, attempt, live, mode, from, terms, waybillId, ...(waybillId ? locked : planned) };
  }
  const trips = [...written.trips].sort((a, b) => a.position - b.position || a.attempt - b.attempt);
  return { order, trips, place, trip };
}

/** Whether a try is one for this place: a stop hands it over or receives it, a carrier carries it or still has the box. */
function concerns(t: WrittenTrip, seat: WrittenSeat): boolean {
  const [kind, place] = seat.slot.split(":");
  const n = Number(place);
  if (t.position !== n && !(kind === "stop" && t.position === n + 1)) return false;
  const me = answered(seat) ? seat.reply.address : null;
  if (kind === "carrier" && t.from === "carrier" && me !== null && t.giver === me) return true;
  if (t.waybillId) {
    const mine = kind === "carrier" ? t.carrier : t.position === n ? t.receiver : t.giver;
    return me !== null && mine === me;
  }
  // Only a plan so far. It is for whoever has the place now, or is invited to it.
  return t.live && !seat.end && (kind === "carrier" || t.position === n || t.from === "stop");
}
/** What one invitation opens, from the book alone. root is the order's own secret. It has no revision yet. */
export function seatPageOf(
  order: PrivateOrder,
  seat: WrittenSeat,
  root: string,
): Omit<SeatPage, "revision"> {
  const { order: words, ...parts } = partsOf(order);
  const tripCount = words.stops.length - 1;
  const carries = seat.slot.startsWith("carrier");
  const mine = parts.trips.filter((t) => concerns(t, seat));
  const locked = mine.filter((t) => t.waybillId);
  const trips = mine.map(parts.trip);
  const known = new Set(trips.flatMap((t) => [t.carrier, t.giver, t.receiver].map((c) => c?.address)));
  const places = reach(seat.slot, tripCount).stops.map((position) => {
    const { statement: said, company, ...stop } = parts.place(position, carries);
    // A carrier that was replaced goes on reading its own tries, and not who came after them.
    if (seat.end && !known.has(company?.address)) return { ...stop, company: null };
    return { ...stop, company, ...(said && { statement: said }) };
  });
  const key = orderKey(root);
  const me = answered(seat) ? seat.reply.address : null;
  return {
    v: 1,
    ref: order.ref,
    slot: seat.slot,
    round: seat.round,
    label: seat.label,
    number: words.number,
    goods: words.goods,
    shipper: order.shipper,
    tripCount,
    places,
    trips,
    seeds: Object.fromEntries(
      locked.flatMap((t) =>
        carries && me !== null && t.carrier === me
          ? [[triedAs(t), carrierSeed(root, t.position, t.attempt, me)]]
          : [],
      ),
    ),
    reportKeys: Object.fromEntries(
      locked.map((t) => [triedAs(t), reportKey(key, t.position, t.attempt)]),
    ),
  };
}
/** What a full link opens. It has no revision yet. */
export function fullPageOf(order: PrivateOrder): Omit<FullPage, "revision"> {
  const parts = partsOf(order);
  return {
    v: 1,
    ref: order.ref,
    order: order.text,
    shipper: order.shipper,
    places: parts.order.stops.map((_, position) => parts.place(position, true)),
    trips: parts.trips.map(parts.trip),
  };
}
/** What a result link opens. */
export function resultPageOf({ text, shipper }: Pick<PrivateOrder, "text" | "shipper">): ResultPage {
  const { number, goods, stops } = textOf(text);
  const to = stops.at(-1);
  must(to !== undefined);
  return { v: 1, number, goods, to, shipper: shipper.name };
}
