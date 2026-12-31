// A private order as browsers make it, over the same interface that the pages use. What it says holds for the real
// server and for every stand-in of it.
import {
  orderKey,
  refOf,
  reportKey,
  sealBox,
  seatSecret,
  tokenDigest,
  tokenOf,
} from "@steed/sdk/private";
import type { MySeat, OrderFacts, PrivateReader, PrivateWire } from "@steed/sdk/private-wire";
import { orderHash, shipmentId, tripNonce } from "@steed/sdk/shipment";
import { heldText } from "@steed/sdk/stop-address";
import type { WaybillTerms } from "@steed/sdk/waybill-types";
import { Keypair } from "@stellar/stellar-sdk";
import { fakeChain, silence } from "../../../apps/web/lib/ship/fake.ts";
import { fakeWire } from "../../../apps/web/lib/ship/private/fake-wire.ts";
import { privateReader, privateWire } from "../../../apps/web/lib/ship/private/wire.ts";
import { START } from "../../../apps/web/lib/ship/sample.ts";
import { type Seat, ShipFault } from "../../../apps/web/lib/ship/types.ts";
import type { ChainTerms, FakeLedger } from "./ledger.ts";
import { address, type Who, type World } from "./world.ts";

export const DAY = 86_400;
export type Side = {
  wire(who: Who): PrivateWire;
  reader: PrivateReader;
  chain: Pick<FakeLedger, "open" | "idOf" | "set" | "stored" | "forget" | "answer">;
  now(): number;
  /** Lets time pass. Every company is signed in afterwards. */
  wait(seconds: number): Promise<void>;
};
type Answered = {
  status: number;
  data: { error: { code: string; message: string; retryable: boolean } };
};
function answered<T>(r: Answered | { status: number; data: T }): T {
  if (r.status < 300) return r.data as T;
  const { code, message, retryable } = (r as Answered).data.error;
  throw new ShipFault(r.status, code, message, retryable);
}
/** The real server, asked by the browser's own code. */
export const served = (w: World, everybody: readonly Who[] = PEOPLE): Side => ({
  wire: (who) =>
    privateWire(
      async (_seat, path, body) =>
        answered(await (body === undefined ? w.get(who, path) : w.post(who, path, body))),
      {} as Seat,
    ),
  reader: privateReader(
    async (path, way) => answered(await w.read(path.slice("/public/shipments/".length), way.headers)),
    {},
  ),
  chain: w.chain,
  now: w.now,
  async wait(seconds) {
    w.wait(seconds);
    for (const who of everybody) await w.signIn(who);
  },
});
const wide = (t: ChainTerms): WaybillTerms => ({
  ...t,
  pickup_fee: BigInt(t.pickup_fee),
  delivery_fee: BigInt(t.delivery_fee),
  bonus: BigInt(t.bonus),
  pickup_by: BigInt(t.pickup_by),
  deliver_by: BigInt(t.deliver_by),
});
/** The pretend server, on the pretend chain of the fake build. A case moves waybills on as it does on the other one. */
export function pretend(): Side & { as(company: string): PrivateWire } {
  let time = START;
  const chain = fakeChain(() => time);
  const wire = fakeWire(chain, { made: true });
  const { rows } = chain.dump();
  const stored = new Map<string, ReturnType<FakeLedger["stored"]>>();
  const put = (id: string) => {
    const {
      terms,
      state,
      picked,
      delivered,
      closed,
      root = null,
    } = stored.get(id) as ReturnType<FakeLedger["stored"]>;
    const name = `${state.charAt(0).toUpperCase()}${state.slice(1)}` as "Open";
    rows.set(id, {
      ...{ id, terms: wide(terms), state: name, root },
      ...{ picked_at: picked, delivered_at: delivered, closed_at: closed },
    });
  };
  return {
    wire: (who) => wire.as(address(who)),
    /** A company that is not one of the sample's. */
    as: (company) => wire.as(company),
    reader: wire.reader,
    chain: {
      idOf: (terms) => chain.waybillId(wide(terms)),
      open(terms) {
        const id = chain.waybillId(wide(terms));
        stored.set(id, { terms, state: "open", picked: 0, delivered: 0, closed: 0 });
        put(id);
        return id;
      },
      set(id, change) {
        stored.set(id, { ...(stored.get(id) as ReturnType<FakeLedger["stored"]>), ...change });
        put(id);
      },
      stored: (id) => stored.get(id) as ReturnType<FakeLedger["stored"]>,
      forget: (id) => stored.delete(id) && rows.delete(id),
      answer: (mode) =>
        silence(mode === "up" ? 0 : Number.POSITIVE_INFINITY, {
          why: mode === "busy" ? "busy" : "down",
        }),
    },
    now: () => time,
    async wait(seconds) {
      time += seconds;
    },
  };
}
export const PEOPLE = [
  "shipper",
  "carrier1",
  "carrier2",
  "carrier3",
  "carrier2b",
  "factory",
  "hub",
  "depot",
  "clinic",
] as const satisfies Who[];

/** The status and the code of a refusal, or "done". */
export const fault = (work: Promise<unknown>): Promise<string> =>
  work.then(
    () => "done",
    (error) => {
      if (error instanceof ShipFault) return `${error.status} ${error.code}`;
      throw error;
    },
  );
export const REFUSED = {
  bad: "400 BAD_REQUEST",
  none: "404 NOT_FOUND",
  late: "409 EXPIRED",
  stale: "409 STALE_REVISION",
  already: "409 ALREADY_APPLIED",
  other: "409 IDEMPOTENCY_CONFLICT",
  full: "429 LIMIT_EXCEEDED",
  silent: "503 PENDING_CHAIN",
  going: "409 OPERATION_PENDING",
} as const;

export const random = () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex");
/** Locked text of a kind and of so many steps of 1,024 bytes. Nobody has its key. */
export const locked = (about: string, steps = 1): Promise<string> =>
  sealBox(random(), about, { v: 1, text: "x".repeat(steps * 1024 - 20) });

export type Place = { slot: string; who: Who; round: number; signs: Keypair | null };
export type Order = {
  root: string;
  key: string;
  ref: string;
  /** Who holds each place, by slot. */
  places: Map<string, Place>;
  token(slot: string, round?: number): string;
  /** The address that stands for a place on the waybills. */
  at(slot: string): string;
};
export function newOrder(root = random()): Order {
  const key = orderKey(root);
  const places = new Map<string, Place>();
  return {
    root,
    key,
    ref: refOf(key),
    places,
    token: (slot, round = 1) => tokenOf(seatSecret(root, slot, round)),
    at(slot) {
      const place = places.get(slot) as Place;
      return place.signs?.publicKey() ?? address(place.who);
    },
  };
}
export async function started(side: Side, who: Who = "shipper", root?: string): Promise<Order> {
  const o = newOrder(root);
  await side.wire(who).create({ ref: o.ref, read: tokenDigest(o.key) });
  return o;
}
/** What the shipper sends to invite a place. */
export const invitation = async (o: Order, slot: string, round = 1, revision = 1) => ({
  slot,
  round,
  digest: tokenDigest(seatSecret(o.root, slot, round)),
  revision,
  box: await locked(`seat|${o.ref}|${slot}|${round}`),
});
export const invite = async (side: Side, o: Order, slots: readonly string[], round = 1) =>
  side.wire("shipper").invite(o.ref, await Promise.all(slots.map((slot) => invitation(o, slot, round))));
export const keptKey = async (o: Order, mark = "0011223344556677") =>
  JSON.stringify({ credentialId: null, mark, box: await locked(`kept|${o.ref}|C|${mark}`) });
/** What a made address signs for the server: that this company has its key. */
export const heldBy = (
  key: Keypair,
  at: { ref: string; slot: string; round: number; company: string },
  address = key.publicKey(),
) => Buffer.from(key.signMessage(heldText(at, { ...at, address }))).toString("base64");
/** What a company sends to take a place. signs is the key of an address that it made for this order, by the company. */
export const taking = async (
  o: Order,
  slot: string,
  { round = 1, signs = null as Keypair | null, by = "" } = {},
) => ({
  token: o.token(slot, round),
  reply: await locked(`reply|${o.ref}|${slot}|${round}`),
  ...(signs && {
    signs: signs.publicKey(),
    kept: await keptKey(o),
    held: heldBy(signs, { ref: o.ref, slot, round, company: by }),
  }),
});
export async function accept(
  side: Side,
  o: Order,
  slot: string,
  who: Who,
  how: { round?: number; signs?: Keypair | null } = {},
): Promise<MySeat> {
  const { ref, seat } = await side.wire(who).accept(await taking(o, slot, { ...how, by: address(who) }));
  if (ref !== o.ref) throw Error("Another order");
  o.places.set(slot, { slot, who, round: how.round ?? 1, signs: how.signs ?? null });
  return seat;
}
/** Four stops and three trips, as in the sample. */
export const EVERYBODY: readonly [string, Who][] = [
  ["stop:0", "factory"],
  ["stop:1", "hub"],
  ["stop:2", "depot"],
  ["stop:3", "clinic"],
  ["carrier:1", "carrier1"],
  ["carrier:2", "carrier2"],
  ["carrier:3", "carrier3"],
];
/** An order with a company in every place. The stops named in made sign with an address of their own. */
export async function whole(side: Side, made: readonly string[] = []): Promise<Order> {
  const o = await started(side);
  await invite(
    side,
    o,
    EVERYBODY.map(([slot]) => slot),
  );
  for (const [slot, who] of EVERYBODY)
    await accept(side, o, slot, who, { signs: made.includes(slot) ? Keypair.random() : null });
  return o;
}

export type Tried = { position: number; attempt: number };
/** The terms of a try, with the companies that hold the places now. */
export function termsFor(
  side: Side,
  o: Order,
  { position, attempt }: Tried,
  change: Partial<ChainTerms> = {},
): ChainTerms {
  const id = shipmentId({
    key: o.key,
    sponsor: address("shipper"),
    origin: o.at("stop:0"),
    destination: o.at("stop:3"),
    orderHash: orderHash(new TextEncoder().encode("{}")),
  });
  return {
    nonce: tripNonce(o.key, id, position, attempt),
    sponsor: address("shipper"),
    carrier: o.at(`carrier:${position}`),
    giver: o.at(`stop:${position - 1}`),
    receiver: o.at(`stop:${position}`),
    logger: "a1".repeat(32),
    pickup_fee: "300000000",
    delivery_fee: "700000000",
    bonus: "200000000",
    pickup_by: side.now() + DAY,
    deliver_by: side.now() + 3 * DAY,
    prove_secs: 7200,
    ...change,
  };
}
export const waybillOf = (side: Side, at: Tried, terms: ChainTerms) => ({
  position: at.position,
  attempt: at.attempt,
  waybillId: side.chain.idOf(terms),
  carrier: terms.carrier,
  giver: terms.giver,
  receiver: terms.receiver,
});
/** Registers a try, puts it on the ledger and moves it on, in the order in which a browser does it. */
export async function lock(
  side: Side,
  o: Order,
  at: Tried,
  { terms, ...change }: Parameters<FakeLedger["set"]>[1] = {},
): Promise<string> {
  const all = termsFor(side, o, at, terms);
  await side.wire("shipper").waybill(o.ref, waybillOf(side, at, all));
  const id = side.chain.open(all);
  if (Object.keys(change).length) side.chain.set(id, change);
  return id;
}
export const report = async (o: Order, at: Tried, waybillId: string) => ({
  ...at,
  waybillId,
  box: await sealBox(
    reportKey(o.key, at.position, at.attempt),
    `report|${o.ref}|${at.position}|${at.attempt}|${waybillId}`,
    { v: 1, text: "Steed report", signature: "x", note: "" },
  ),
});
export const facts = (side: Side, o: Order, who: Who = "shipper"): Promise<OrderFacts> =>
  side.wire(who).get(o.ref);
