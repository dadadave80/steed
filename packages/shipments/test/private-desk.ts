// The companies of a private order as their own browsers have them: each with its own shelf, its own signer and the
// adapter that the pages use. Works over the real server and over the pretend one.
import { hashParts } from "@steed/schema";
import { readPart, replyKey, sealBox, tokenOf } from "@steed/sdk/private";
import type { Kept, PrivateWire, Reply } from "@steed/sdk/private-wire";
import { type ReportFields, reportText } from "@steed/sdk/shipment";
import type { Draft, Shipment } from "@steed/sdk/shipment-wire";
import { type Statement, stopAddressText } from "@steed/sdk/stop-address";
import type { WaybillTerms } from "@steed/sdk/waybill-types";
import type { Keypair } from "@stellar/stellar-sdk";
import { type Book as Notebook, notesOf, sealedOf } from "../../../apps/web/lib/ship/agreed.ts";
import { fakeSeats } from "../../../apps/web/lib/ship/fake.ts";
import { type Lock, lockTrips } from "../../../apps/web/lib/ship/lock.ts";
import type { Office } from "../../../apps/web/lib/ship/office.ts";
import { type Ground, withPrivate } from "../../../apps/web/lib/ship/private/adapter.ts";
import type { Shelf } from "../../../apps/web/lib/ship/private/book.ts";
import { memoryShelf } from "../../../apps/web/lib/ship/private/fake-wire.ts";
import { readyToLock } from "../../../apps/web/lib/ship/private/ready.ts";
import { vouch } from "../../../apps/web/lib/ship/private/vouch.ts";
import { DRAFT, SEATS } from "../../../apps/web/lib/ship/sample.ts";
import type { Seat, ShipApi } from "../../../apps/web/lib/ship/types.ts";
import type { ChainTerms } from "./ledger.ts";
import { EVERYBODY, heldBy, type Side } from "./private-world.ts";
import { address, type Who } from "./world.ts";

const seats = fakeSeats();
export const seatOf = (who: Who) => seats[SEATS.findIndex((s) => s.key === who)] as Seat;
export const nameOf = (who: Who) => seatOf(who).name;

/** The older part of the server, which a private order may never reach. asked: what was asked of it all the same. */
export function olderPart(who: Who, asked: string[], name: string | null = null): ShipApi {
  const known: Partial<ShipApi> = {
    company: async () => ({ address: address(who), name }),
    list: async () => ({
      shipments: [],
      next: null,
      ledger: { ledger: null, at: null, stale: false, reason: null },
    }),
  };
  return new Proxy(known as ShipApi, {
    get: (_, method: keyof ShipApi) =>
      known[method] ??
      (async (...given: unknown[]) => {
        asked.push(`${method} ${JSON.stringify(given)}`);
        throw Error(`A private order reached the older part: ${method}`);
      }),
  });
}
const narrow = (t: WaybillTerms): ChainTerms => ({
  ...t,
  pickup_fee: String(t.pickup_fee),
  delivery_fee: String(t.delivery_fee),
  bonus: String(t.bonus),
  pickup_by: Number(t.pickup_by),
  deliver_by: Number(t.deliver_by),
});
/** The ledger as a shipper's browser reads and writes it. sent: every lock that went out. */
export function deskChain(side: Side) {
  const sent: WaybillTerms[] = [];
  const ok = <T>(value: T) => ({ kind: "ok", value }) as const;
  const chain: Office["chain"] = {
    time: async () => ok({ ledger: 1000, at: side.now() }),
    opened: async () => ok({ ids: sent.map((t) => side.chain.idOf(narrow(t))), complete: true }),
    read: async (ids) =>
      ok(
        ids.map((id) => {
          const terms = sent.find((t) => side.chain.idOf(narrow(t)) === id);
          const there = terms && side.chain.stored(id);
          if (!there) return null;
          const state = `${there.state.charAt(0).toUpperCase()}${there.state.slice(1)}` as "Open";
          return {
            ...{ id, terms, state, root: there.root ?? null },
            ...{ picked_at: there.picked, delivered_at: there.delivered, closed_at: there.closed },
          };
        }),
      ),
    async send(act) {
      if (act.kind !== "open") throw Error("A desk only locks");
      sent.push(act.terms);
      side.chain.open(narrow(act.terms));
      return { kind: "ok", value: { hash: "ab".repeat(32), ledger: 1001, at: side.now() } } as never;
    },
  };
  return { chain, sent };
}

export type Browser = {
  who: Who;
  api: ShipApi;
  shelf: Shelf;
  /** What the older part of the server was asked. It stays empty. */
  asked: string[];
};
type Own = { shelf?: Shelf; name?: string | null; ground?: Partial<Ground> };
const never = async (): Promise<never> => {
  throw Error("Nobody asked for an address of its own");
};
/** One company in one browser. */
export function browserOf(
  side: Pick<Side, "wire" | "reader">,
  who: Who,
  { shelf = memoryShelf(), name, ground }: Own = {},
): Browser {
  const asked: string[] = [];
  const api = withPrivate(seatOf(who), olderPart(who, asked, name), side.wire(who), side.reader, shelf, {
    owns: async () => "yes",
    makeStop: never,
    signAgain: never,
    fill: async () => {},
    ...ground,
  });
  return { who, api, shelf, asked };
}
/** The same server, with some answers of one company's changed or lost. */
export const between = (
  side: Side,
  who: Who,
  change: (wire: PrivateWire) => Partial<PrivateWire>,
): Side => ({
  ...side,
  wire(other) {
    const wire = side.wire(other);
    return other === who ? { ...wire, ...change(wire) } : wire;
  },
});
/** The shipper's browser with all that a press on Lock needs. */
export function deskOf(browser: Browser, ledger: ReturnType<typeof deskChain>): Office {
  const { shelf, api } = browser;
  const runs: ReturnType<Notebook["runs"]> = {};
  return {
    me: seatOf(browser.who),
    seats: [],
    spare: null,
    secrets() {
      throw Error("A private order's secrets are made with it");
    },
    api,
    chain: ledger.chain,
    held: shelf.held,
    signed: notesOf({
      runs: () => runs,
      saveRun(id, run) {
        runs[id] = run;
      },
    }),
    sealed: sealedOf({ shipment: shelf.held, saveShipment: shelf.hold }),
    // No test asks Stellar or its faucet. Here every address has its test money, and every passkey is its company's.
    ready: (trips, shipment) =>
      readyToLock(trips, shipment, undefined, {
        vouch: (ref, places) => vouch(ref, places, async () => "yes"),
        short: async () => [],
      }),
  };
}
/** most: how many trips the person says yes to, one after another. Left out: all in one press. */
export async function press(desk: Office, shown: Shipment, most?: number): Promise<Lock> {
  let left = most ?? 0;
  const ask = most === undefined ? undefined : async () => left-- > 0;
  const lock = await lockTrips(desk, shown.id, shown, ask, async () => {});
  if (!lock) throw Error("Another press is still going");
  return lock;
}

/** The sample order, with every company in its place, each in a browser of its own and with its name. */
export async function written(side: Side, draft: Draft = DRAFT, shipper = browserOf(side, "shipper")) {
  await shipper.api.nameCompany(nameOf("shipper"));
  const { id } = await shipper.api.create(draft, "one");
  return { shipper, id };
}
export async function filled(side: Side, given: { shipper?: Browser } = {}) {
  const { shipper, id } = await written(side, DRAFT, given.shipper);
  const links = await shipper.api.invite(
    id,
    EVERYBODY.map(([slot, who]) => ({ slot, label: `for ${who}` })),
  );
  const people = new Map<Who, Browser>([["shipper", shipper]]);
  const tokens = new Map(links.map(({ slot, token }) => [slot, token]));
  for (const [slot, who] of EVERYBODY) {
    const browser = browserOf(side, who);
    people.set(who, browser);
    await browser.api.nameCompany(nameOf(who));
    await browser.api.accept(tokens.get(slot) as string);
  }
  const of = (who: Who) => people.get(who) as Browser;
  return { shipper, id, tokens, people, of };
}
/** The same, and every trip locked. */
export async function locked(side: Side, given: { shipper?: Browser } = {}) {
  const order = await filled(side, given);
  const ledger = deskChain(side);
  const desk = deskOf(order.shipper, ledger);
  const lock = await press(desk, await order.shipper.api.get(order.id));
  if (lock.answer.kind !== "ok") throw Error(JSON.stringify(lock));
  return { ...order, ledger, desk, lock };
}
/** A stop's count of a delivered box, signed with its own key. */
export async function count(
  side: Side,
  who: Who,
  waybill: string,
  { note = "", ...change }: Partial<ReportFields> = {},
) {
  const none = "0".repeat(64);
  const text = reportText({
    waybill,
    stop: address(who),
    role: "receiver",
    expected: 400,
    counted: 380,
    condition: "opened",
    note: note ? hashParts("", new TextEncoder().encode(note)) : none,
    time: side.now(),
    ...change,
  });
  return { text, signature: await seatOf(who).signer.message(text), note };
}

/** The two signatures under an address that a company made for this order. */
export async function vouched(
  who: Who,
  { ref, slot, round }: Pick<Reply, "ref" | "slot" | "round">,
  made: Keypair,
  { name = nameOf(who), ...change }: Partial<Statement> = {},
): Promise<Statement> {
  const words = { round, company: address(who), name, address: made.publicKey() };
  const text = stopAddressText({ ref, slot }, words);
  return {
    ...words,
    byCompany: await seatOf(who).signer.message(text),
    byAddress: Buffer.from(made.signMessage(text)).toString("base64"),
    ...change,
  };
}
type Change = { made?: Keypair | null; statement?: Partial<Statement>; change?: Partial<Reply> };
/** What a company answers to an invitation, written by hand: also what its own browser would never write. */
export async function replyOf(
  who: Who,
  link: string,
  at: Pick<Reply, "ref" | "slot" | "round">,
  { made = null, statement, change }: Change = {},
): Promise<string> {
  const { ref, slot, round } = at;
  const reply: Reply = {
    ...{ v: 1, ref, slot, round },
    company: { address: address(who), name: nameOf(who) },
    address: made?.publicKey() ?? address(who),
    statement: made && (await vouched(who, at, made, statement)),
    ...change,
  };
  const secret = readPart("i2", link) as string;
  return sealBox(replyKey(secret), `reply|${ref}|${slot}|${round}`, reply);
}
/** A made address's key as it travels: locked, and in the shape that the server wants. */
export async function keptOf(who: Who, ref: string): Promise<Kept> {
  const mark = "00".repeat(8);
  const box = await sealBox("ab".repeat(32), `kept|${ref}|${address(who)}|${mark}`, { v: 1 });
  return { credentialId: null, mark, box };
}
/** A company whose browser makes this address for an order. */
export const making = (who: Who, made: Keypair): Partial<Ground> => ({
  makeStop: async ({ name, ...at }) => ({
    address: made.publicKey(),
    statement: await vouched(who, at, made, { name }),
    kept: await keptOf(who, at.ref),
    held: heldBy(made, { ...at, company: address(who) }),
  }),
  signAgain: async (_seat, at, { round, name }) => vouched(who, { ...at, round }, made, { name }),
});
/** Takes a place by hand, or answers for it once more. */
export async function answer(
  side: Side,
  who: Who,
  link: string,
  at: Pick<Reply, "ref" | "slot"> & { round?: number },
  given: Change = {},
) {
  const whole = { round: 1, ...at };
  const reply = await replyOf(who, link, whole, given);
  const kept = JSON.stringify(await keptOf(who, at.ref));
  const token = tokenOf(readPart("i2", link) as string);
  const made = given.made && {
    signs: given.made.publicKey(),
    held: heldBy(given.made, { ...whole, company: address(who) }),
  };
  return side.wire(who).accept({ token, reply, ...(made && { ...made, kept }) });
}
