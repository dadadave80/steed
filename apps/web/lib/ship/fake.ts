// Stand-ins for Stellar and for the Steed server, kept in memory. For tests and for the fake build (STEED_SHIP_FAKE=1).
// The chain follows the frozen Waybill contract's rules. The server follows the server plan's rules. Nothing leaves the page.

import { hashParts, rawDigest, unsigned } from "@steed/schema";
import { orderHash, parseReport, readToken, shipmentId, tripNonce } from "@steed/sdk/shipment";
import type {
  Company,
  Draft,
  InvitePreview,
  Ledger,
  Mode,
  Report,
  SharedShipment,
  Shipment,
  Terms,
  Trip,
} from "@steed/sdk/shipment-wire";
import { reportSigner } from "@steed/sdk/statement";
import { heldHalf, readHalf } from "@steed/sdk/waybill";
import {
  type Act,
  type Answer,
  type Chain,
  type Filing,
  type Landed,
  type Signer,
  WAYBILL_PIN,
  type Waybill,
  type WaybillState,
  type WaybillTerms,
} from "@steed/sdk/waybill-types";
import { Account, Address, Keypair, Memo, StrKey, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import type { LinkedProof, Seen } from "../../components/ship/receipt-link";
import { seedFor, wholeId } from "./agreed";
import { asSeat, type PublicApi } from "./client";
import {
  alone,
  type Kept,
  type Logger,
  makePlay,
  type PlayWorld,
  type Run,
  type Secrets,
  storeKept,
} from "./play";
import { withPrivate, withPrivateReader } from "./private/adapter";
import { type Book, browserShelf, type Shelf } from "./private/book";
import { emptyBook, fakeWire, memoryShelf, type WireState } from "./private/fake-wire";
import { ON } from "./private/on";
import { makeStop, signAgain } from "./private/stop";
import { readings } from "./prove";
import { DRAFT, SEATS, STOPS, TRIPS } from "./sample";
import { canStore, runsFrom, StoreFault, stored } from "./store";
import { type Seat, type ShipApi, ShipFault } from "./types";
import { browserSeats } from "./wallet";

export type Clock = () => number;
type Code = Extract<Answer<never>, { kind: "refused" }>["code"];
type Quiet = { n: number; why: "busy" | "down" | "timeout"; lands: boolean };

let quiet: Quiet = { n: 0, why: "down", lands: false };
/** The next n calls to any fake chain answer silent. With lands, a send still reaches the ledger and only its answer is lost. */
export function silence(n: number, how: { why?: Quiet["why"]; lands?: boolean } = {}) {
  quiet = { n, why: how.why ?? "down", lands: how.lands ?? false };
}
function hush() {
  if (quiet.n <= 0) return null;
  quiet.n--;
  return quiet;
}

const hex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
const text = (words: string) => new TextEncoder().encode(words);
function cat(...parts: Uint8Array[]) {
  const out = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/** A company's signer from 32 bytes of seed, in hex. It signs messages for real. Its other two calls sign nothing. */
export function fakeSigner(seed: string): Signer {
  const pair = Keypair.fromRawEd25519Seed(rawDigest(seed));
  return {
    address: pair.publicKey(),
    message: async (words) => btoa(String.fromCharCode(...pair.signMessage(words))),
    authorize: async (preimage) => preimage,
    transaction: async (envelope) => envelope,
  };
}

// The contract hashes its terms as Soroban writes them: a map with its twelve names in order.
const u32 = (n: number) => unsigned(n, 4);
const name = (word: string) =>
  cat(u32(15), u32(word.length), text(word), new Uint8Array((4 - (word.length % 4)) % 4));
const place = (address: string) => cat(u32(18), u32(1), StrKey.decodeContract(address));
const account = (address: string) =>
  address.startsWith("C")
    ? place(address)
    : cat(u32(18), u32(0), u32(0), StrKey.decodeEd25519PublicKey(address));
const digest = (value: string) => cat(u32(13), u32(32), rawDigest(value));
const u64 = (n: bigint) => cat(u32(5), unsigned(n, 8));
function termsBytes(t: WaybillTerms) {
  const fields: [string, Uint8Array][] = [
    ["bonus", u64(t.bonus)],
    ["carrier", account(t.carrier)],
    ["deliver_by", u64(t.deliver_by)],
    ["delivery_fee", u64(t.delivery_fee)],
    ["giver", account(t.giver)],
    ["logger", digest(t.logger)],
    ["nonce", digest(t.nonce)],
    ["pickup_by", u64(t.pickup_by)],
    ["pickup_fee", u64(t.pickup_fee)],
    ["prove_secs", cat(u32(3), u32(t.prove_secs))],
    ["receiver", account(t.receiver)],
    ["sponsor", account(t.sponsor)],
  ];
  return cat(
    u32(17),
    u32(1),
    u32(fields.length),
    ...fields.flatMap(([word, value]) => [name(word), value]),
  );
}
function held(t: WaybillTerms, state: WaybillState) {
  if (state === "Open") return t.pickup_fee + t.delivery_fee + t.bonus;
  if (state === "Moving") return t.delivery_fee + t.bonus;
  return state === "Delivered" ? t.bonus : 0n;
}
const refused = (code: Code) => ({ kind: "refused", code }) as const;
const failed = (why: Extract<Answer<never>, { kind: "failed" }>["why"]) =>
  ({ kind: "failed", why }) as const;
const ok = <T>(value: T) => ({ kind: "ok", value }) as const;

/** Everything a fake chain remembers. */
export type ChainState = {
  rows: Map<string, Waybill>;
  truths: Map<string, Filing>;
  balances: Map<string, bigint>;
  sent: Act[];
  count: number;
  /** The transactions on the ledger, refused lies among them. */
  log: (Landed & { act: Act; landed: boolean })[];
};
/** state: what an earlier chain remembered. changed: called after anything it remembers changes. */
type Keep<State> = { state?: State; changed?: () => void };

export type FakeChain = Chain & {
  /** Every act given to send or recordRefusal, in order, whether it landed or not. */
  sent: Act[];
  /** What this chain remembers, to start another one from. */
  dump(): ChainState;
  now(): number;
  /** Stroops the contract holds. */
  held(): bigint;
  balance(address: string): bigint;
  /** The faucet's stand-in. */
  fund(address: string, stroops: bigint): void;
  /** What the logger really recorded for a waybill. The fake cannot check a proof, so any other filing is turned away. */
  truth(id: string, filing: Filing): void;
  waybillId(terms: WaybillTerms): string;
};

/** The contract's state table in memory, with its codes 301 to 307 and its 15 second rule. One ledger closes every 5 seconds. */
export function fakeChain(
  clock: Clock,
  contract: string = WAYBILL_PIN.contract,
  keep: Keep<ChainState> = {},
): FakeChain {
  const { rows, truths, balances, sent } = keep.state ?? {
    rows: new Map<string, Waybill>(),
    truths: new Map<string, Filing>(),
    balances: new Map<string, bigint>(),
    sent: [] as Act[],
  };
  const changed = keep.changed ?? (() => {});
  const network = rawDigest(hashParts(WAYBILL_PIN.passphrase));
  const waybillId = (t: WaybillTerms) =>
    hashParts("steed/waybill/1", network, place(contract), termsBytes(t));
  const balance = (address: string) => balances.get(address) ?? 0n;
  const move = (from: string, to: string, stroops: bigint) => {
    balances.set(from, balance(from) - stroops);
    balances.set(to, balance(to) + stroops);
  };
  let count = keep.state?.count ?? 0;
  const log = keep.state?.log ?? [];
  /**
   * A call as a transaction that does nothing, so that a real key can sign it too: an address made for an order has one.
   * Its hash is the one that the call lands with.
   */
  const written = () => {
    const mark = hashParts("steed/fakeChain/transaction", u32(++count), unsigned(clock(), 8));
    const nobody = new Account(StrKey.encodeEd25519PublicKey(new Uint8Array(32)), "0");
    const tx = new TransactionBuilder(nobody, {
      fee: "100",
      memo: Memo.hash(mark),
      networkPassphrase: WAYBILL_PIN.passphrase,
    })
      .setTimeout(0)
      .build();
    return { envelope: tx.toXDR(), hash: hex(tx.hash()) };
  };
  const stamp = (hash: string): Landed => {
    const at = clock();
    return { hash, ledger: Math.floor(at / 5), at };
  };
  const lost = (q: Quiet, hash?: string) =>
    ({ kind: "silent", why: q.why, ...(hash ? { hash } : {}) }) as const;

  const ledgerNow = () => Math.floor(clock() / 5);
  /** The permission a company signs for a call, as Stellar would ask for it. signature: null while nobody has signed. */
  const permission = (act: Act, address: string, until: number, signature: Uint8Array | null) =>
    new xdr.SorobanAuthorizationEntry({
      rootInvocation: new xdr.SorobanAuthorizedInvocation({
        function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
          new xdr.InvokeContractArgs({
            contractAddress: new Address(contract).toScAddress(),
            functionName: act.kind,
            args: [xdr.ScVal.scvBytes(rawDigest(act.kind === "open" ? waybillId(act.terms) : act.id))],
          }),
        ),
        subInvocations: [],
      }),
      credentials: xdr.SorobanCredentials.sorobanCredentialsAddressV2(
        new xdr.SorobanAddressCredentials({
          address: new Address(address).toScAddress(),
          nonce: BigInt(++count),
          signatureExpirationLedger: until,
          signature: signature ? xdr.ScVal.scvBytes(signature) : xdr.ScVal.scvVoid(),
        }),
      ),
    });
  /** Whether what a company gave back is its own permission for this call and has not run out. */
  const permits = (given: string, act: Act, address: string) => {
    const [is, asked] = [
      xdr.SorobanAuthorizationEntry.fromXdr(given, "base64"),
      permission(act, address, 0, null),
    ];
    const c = is.credentials;
    return (
      c.type === "sorobanCredentialsAddressV2" &&
      c.addressV2.signature.type !== "scvVoid" &&
      c.addressV2.signatureExpirationLedger > ledgerNow() &&
      Address.fromScAddress(c.addressV2.address).toString() === address &&
      is.rootInvocation.toXdr("base64") === asked.rootInvocation.toXdr("base64")
    );
  };

  /** The contract's answer to one call: a refusal, a failure before the contract, or the change to make. */
  function judge(act: Act, signed: (address: string) => boolean) {
    const now = clock();
    if (act.kind === "open") {
      const t = act.terms;
      if (!signed(t.sponsor)) return failed("signature");
      const valid =
        t.pickup_fee >= 0n &&
        t.delivery_fee > 0n &&
        t.bonus > 0n &&
        ![t.sponsor, t.giver, t.receiver].includes(t.carrier) &&
        BigInt(now) < t.pickup_by &&
        t.pickup_by < t.deliver_by &&
        t.deliver_by - BigInt(now) <= 14n * 86_400n &&
        t.deliver_by - t.pickup_by >= 60n &&
        t.prove_secs >= 60 &&
        t.prove_secs <= 86_400;
      if (!valid) return refused(301);
      const id = waybillId(t);
      if (rows.has(id)) return refused(302);
      if (balance(t.sponsor) < held(t, "Open")) return failed("funds");
      return () => {
        rows.set(id, {
          id,
          terms: t,
          state: "Open",
          picked_at: 0,
          delivered_at: 0,
          closed_at: 0,
          root: null,
        });
        move(t.sponsor, contract, held(t, "Open"));
      };
    }
    const w = rows.get(act.id);
    if (!w) return refused(303);
    const t = w.terms;
    const advance =
      (next: WaybillState, to: string, change: Partial<Waybill> = {}) =>
      () => {
        rows.set(w.id, {
          ...w,
          ...change,
          state: next,
          closed_at: held(t, next) === 0n ? now : w.closed_at,
        });
        move(contract, to, held(t, w.state) - held(t, next));
      };
    if (act.kind === "pickup") {
      if (w.state !== "Open") return refused(304);
      if (!signed(t.giver) || !signed(t.carrier)) return failed("signature");
      return BigInt(now) >= t.pickup_by
        ? refused(305)
        : advance("Moving", t.carrier, { picked_at: now });
    }
    if (act.kind === "deliver") {
      if (w.state !== "Moving") return refused(304);
      if (!signed(t.receiver)) return failed("signature");
      if (BigInt(now) >= t.deliver_by) return refused(305);
      return now < w.picked_at + 15
        ? refused(306)
        : advance("Delivered", t.carrier, { delivered_at: now });
    }
    if (act.kind === "prove") {
      if (w.state !== "Delivered") return refused(304);
      if (now >= w.delivered_at + t.prove_secs) return refused(305);
      const truth = truths.get(w.id);
      // The contract checks the logger's signature before the proof, and the host stops the call there with no code.
      if (truth && (act.root !== truth.root || act.signature !== truth.signature))
        return failed("signature");
      if (
        !truth ||
        act.cold !== truth.cold ||
        act.binding !== truth.binding ||
        act.proof !== truth.proof
      )
        return refused(307);
      return advance(act.cold ? "Cold" : "Warm", act.cold ? t.carrier : t.sponsor, { root: act.root });
    }
    const due =
      w.state === "Open"
        ? t.pickup_by
        : w.state === "Moving"
          ? t.deliver_by
          : w.state === "Delivered"
            ? BigInt(w.delivered_at + t.prove_secs)
            : null;
    if (due === null) return refused(304);
    if (BigInt(now) < due) {
      if (w.state !== "Open") return refused(306);
      if (!signed(t.sponsor)) return failed("signature");
    }
    return advance("Refunded", t.sponsor);
  }

  /** record: put the call on the ledger even when the contract refuses it, as a failed transaction. */
  async function land(act: Act, signers: Signer[], record: boolean): Promise<Answer<Landed>> {
    try {
      return await judged(act, signers, record);
    } finally {
      changed();
    }
  }
  async function judged(act: Act, signers: Signer[], record: boolean): Promise<Answer<Landed>> {
    sent.push(act);
    const q = hush();
    if (q && !q.lands) return lost(q);
    const names = signers.map((s) => s.address);
    const needed = new Set<string>();
    const signed = (address: string) => names.includes(needed.add(address) && address);
    const stops = (verdict: ReturnType<typeof judge>) =>
      typeof verdict !== "function" && (verdict.kind === "failed" || !record) ? verdict : null;
    const early = stops(judge(act, signed));
    if (early) return q ? lost(q) : early;
    const call = written();
    try {
      await signers[0]?.feePayer?.();
    } catch {
      return failed("fee");
    }
    try {
      for (const signer of signers) {
        if (signer.entry && needed.has(signer.address)) {
          const until = ledgerNow() + 100;
          const asked = permission(act, signer.address, until, null).toXdr("base64");
          if (!permits(await signer.entry(asked, until), act, signer.address))
            return failed("signature");
        } else if (!signer.entry && signer !== signers[0]) await signer.authorize("");
      }
      // A fee account signs without asking anybody, and there is no envelope here for it to sign.
      if (!signers[0]?.feePayer) await signers[0]?.transaction(call.envelope);
    } catch {
      return failed("wallet");
    }
    // The ledger judges the call when it lands, not when it was built. Another call may have landed while the wallets signed.
    const verdict = judge(act, signed);
    const late = stops(verdict);
    if (late) return q ? lost(q) : late;
    if (typeof verdict === "function") verdict();
    const landed = stamp(call.hash);
    log.push({ ...landed, act, landed: typeof verdict === "function" });
    return q ? lost(q, landed.hash) : ok(landed);
  }

  return {
    sent,
    dump: () => ({ rows, truths, balances, sent, count, log }),
    now: clock,
    held: () => balance(contract),
    balance,
    fund(address, stroops) {
      balances.set(address, balance(address) + stroops);
      changed();
    },
    truth(id, filing) {
      truths.set(id, filing);
      changed();
    },
    waybillId,
    async time() {
      const q = hush();
      return q ? lost(q) : ok({ ledger: Math.floor(clock() / 5), at: clock() });
    },
    async read(ids) {
      const q = hush();
      return q ? lost(q) : ok(ids.map((id) => rows.get(id) ?? null));
    },
    async ask(act) {
      const q = hush();
      if (q) return lost(q);
      const verdict = judge(act, () => true);
      return typeof verdict === "function" ? ok({ limits: "fake limits" }) : verdict;
    },
    send: (act, by) => land(act, [by.payer, ...by.signers], false),
    recordRefusal: (act, by) => land(act, [by.payer], true),
    async half(act, signer) {
      const q = hush();
      if (q) return lost(q);
      if (act.kind !== "pickup") return failed("other");
      const needed = new Set<string>();
      const verdict = judge(act, (address) => !!needed.add(address));
      if (typeof verdict !== "function") return verdict;
      if (!needed.has(signer.address)) return failed("signature");
      const until = ledgerNow() + 100;
      try {
        const entry = signer.entry
          ? await signer.entry(permission(act, signer.address, until, null).toXdr("base64"), until)
          : (await signer.authorize(""),
            permission(act, signer.address, until, new Uint8Array(64).fill(1)).toXdr("base64"));
        return permits(entry, act, signer.address) ? ok({ entry, until }) : failed("signature");
      } catch {
        return failed("wallet");
      }
    },
    async opened(sponsor) {
      const q = hush();
      if (q) return lost(q);
      return ok({
        ids: [...rows.values()].filter((w) => w.terms.sponsor === sponsor).map((w) => w.id),
        complete: true,
      });
    },
    async createAccounts(payer, addresses, each) {
      const q = hush();
      if (q && !q.lands) return lost(q);
      if (balance(payer.address) < each * BigInt(addresses.length)) return q ? lost(q) : failed("funds");
      const call = written();
      try {
        await payer.transaction(call.envelope);
      } catch {
        return failed("wallet");
      }
      if (balance(payer.address) < each * BigInt(addresses.length)) return q ? lost(q) : failed("funds");
      for (const address of addresses) move(payer.address, address, each);
      const landed = stamp(call.hash);
      changed();
      return q ? lost(q, landed.hash) : ok(landed);
    },
  };
}

type Try = {
  position: number;
  attempt: number;
  live: boolean;
  mode: Mode;
  carrier: string | null;
  /** Who hands the box over when it is not the stop before: the last carrier, or the shipper. */
  from: string | null;
  plan: Terms;
  waybillId: string | null;
};
type Invite = {
  slot: string;
  token: string;
  label: string;
  expiresAt: number;
  acceptedBy: string | null;
};
type Row = {
  id: string;
  shipper: string;
  request: string;
  orderFile: string;
  stops: { name: string; place: string; company: string | null }[];
  tries: Try[];
  invites: Invite[];
  key: string | null;
  shipmentId: string | null;
  reports: Report[];
  log: NonNullable<Shipment["log"]>;
  revision: number;
  createdAt: number;
  updatedAt: number;
};
const fault = (status: number, code: string, message: string, retryable = false) =>
  new ShipFault(status, code, message, retryable);
const notFound = () => fault(404, "NOT_FOUND", "There is no shipment here for this company.");
const bad = (message: string) => fault(400, "BAD_REQUEST", message);
const applied = (message: string) => fault(409, "ALREADY_APPLIED", message);
const amount = (stroops: string) => /^(0|[1-9]\d{0,17})$/.test(stroops);

function checked(draft: Draft) {
  const order = (() => {
    try {
      return JSON.parse(draft.orderFile) as { v?: unknown; number?: unknown; goods?: unknown };
    } catch {
      return null;
    }
  })();
  if (order?.v !== 1 || typeof order.number !== "string" || !Array.isArray(order.goods))
    throw bad("The order file is not an order.");
  if (draft.trips.length < 1 || draft.trips.length > 6) throw bad("A shipment has 1 to 6 trips.");
  if (draft.stops.length !== draft.trips.length + 1)
    throw bad("There must be one more stop than trips.");
  for (const t of draft.trips)
    if (![t.pickupFee, t.deliveryFee, t.bonus].every(amount))
      throw bad("An amount is not a whole number of stroops.");
  return order as { number: string; goods: Shipment["goods"] };
}

/** Everything a fake server remembers. */
export type ApiState = {
  rows: Row[];
  names: Map<string, string>;
  seen: Map<string, Waybill>;
  last: { ledger: number | null; at: number | null };
  made: number;
  /** Its private orders. */
  wire?: WireState;
};
export type FakeApi = {
  /** seat: the company itself, when more than its address is needed. */
  as(address: string, seat?: Seat): ShipApi;
  /** What a link's reader may ask. */
  reader: PublicApi;
  dump(): ApiState;
};

/** A company of which only the address is known. It asks, and signs nothing. */
function nameless(address: string): Seat {
  const no = async (): Promise<never> => {
    throw Error("Only the company itself signs.");
  };
  const signer: Signer = { address, message: no, authorize: no, transaction: no };
  return { n: 9, name: "", short: "", what: "", signer };
}
/**
 * Shipments in memory, with the server's membership rule: a company sees a shipment it made, and the trips it is on.
 * With a shelf its companies write new orders privately, as the pages of a release do, and older ones stay as they are.
 */
export function fakeApi(chain: FakeChain, keep: Keep<ApiState> = {}, shelf?: Shelf): FakeApi {
  const { rows, names, seen } = keep.state ?? {
    rows: [] as Row[],
    names: new Map<string, string>(),
    seen: new Map<string, Waybill>(),
  };
  const changed = keep.changed ?? (() => {});
  let last = keep.state?.last ?? { ledger: null as number | null, at: null as number | null };
  let made = keep.state?.made ?? 0;

  const company = (address: string | null): Company | null =>
    address ? { address, name: names.get(address) ?? null } : null;
  const giver = (row: Row, t: Try) => t.from ?? row.stops[t.position - 1]?.company ?? null;
  const receiver = (row: Row, t: Try) => row.stops[t.position]?.company ?? null;
  const live = (row: Row, position: number) => row.tries.find((t) => t.live && t.position === position);
  const note = (row: Row, actor: string, kind: string, position: number | null = null) => {
    row.log.push({ sequence: row.log.length + 1, at: chain.now(), actor, kind, position });
    row.revision++;
    row.updatedAt = chain.now();
  };

  /** One read of the ledger for these shipments. A waybill that is not this trip's is dropped, as the server plan says. */
  async function look(some: Row[]): Promise<Ledger> {
    const ids = [...new Set(some.flatMap((row) => row.tries.flatMap((t) => t.waybillId ?? [])))];
    const [time, read] = await Promise.all([chain.time(), ids.length ? chain.read(ids) : ok([])]);
    if (time.kind !== "ok" || read.kind !== "ok") {
      const quiet = time.kind === "silent" ? time : read.kind === "silent" ? read : null;
      return { stale: true, reason: quiet?.why === "busy" ? "busy" : "down", ...last };
    }
    for (const w of read.value) if (w) seen.set(w.id, w);
    for (const row of some)
      for (const t of row.tries) {
        const w = t.waybillId ? seen.get(t.waybillId) : undefined;
        if (!w || !row.key || !row.shipmentId) continue;
        const fits =
          w.terms.sponsor === row.shipper &&
          w.terms.carrier === t.carrier &&
          w.terms.giver === giver(row, t) &&
          w.terms.receiver === receiver(row, t) &&
          chain.waybillId(w.terms) === w.id &&
          w.terms.nonce === tripNonce(row.key, row.shipmentId, t.position, t.attempt);
        if (fits) continue;
        t.waybillId = null;
        note(row, row.shipper, "waybill.refused", t.position);
      }
    last = time.value;
    return { stale: false, reason: null, ...last };
  }

  function trip(row: Row, t: Try, ledger: Ledger): Trip {
    const w = t.waybillId ? seen.get(t.waybillId) : undefined;
    const locked: Terms | null = w
      ? {
          pickupFee: String(w.terms.pickup_fee),
          deliveryFee: String(w.terms.delivery_fee),
          bonus: String(w.terms.bonus),
          pickupBy: Number(w.terms.pickup_by),
          deliverBy: Number(w.terms.deliver_by),
          proveSecs: w.terms.prove_secs,
        }
      : null;
    const changed =
      locked &&
      (["pickupFee", "deliveryFee", "bonus", "proveSecs"] as const).some(
        (field) => locked[field] !== t.plan[field],
      );
    return {
      position: t.position,
      attempt: t.attempt,
      live: t.live,
      mode: t.mode,
      carrier: company(t.carrier),
      giver: company(giver(row, t)),
      receiver: company(receiver(row, t)),
      terms: locked ?? t.plan,
      ...(changed ? { planned: t.plan } : {}),
      logger: w?.terms.logger ?? null,
      waybillId: t.waybillId,
      status: !t.waybillId ? "planned" : w ? (w.state.toLowerCase() as Trip["status"]) : "waiting",
      pickedAt: w?.picked_at || null,
      deliveredAt: w?.delivered_at || null,
      closedAt: w?.closed_at || null,
      root: w?.root ?? null,
      hashes: {},
      seenLedger: w ? ledger.ledger : null,
      seenAt: w ? ledger.at : null,
    };
  }
  const order = (row: Row) => JSON.parse(row.orderFile) as { number: string; goods: Shipment["goods"] };
  const sorted = (tries: Try[]) =>
    [...tries].sort((a, b) => a.position - b.position || a.attempt - b.attempt);

  /** The membership rule. Not yours and not there are the same answer. */
  function view(row: Row | undefined, me: string, ledger: Ledger): Shipment {
    if (!row) throw notFound();
    const shipper = me === row.shipper;
    const tries = sorted(row.tries).filter(
      (t) => shipper || [t.carrier, giver(row, t), receiver(row, t)].includes(me),
    );
    if (!shipper && !tries.length) throw notFound();
    const near = new Set(tries.flatMap((t) => [t.position - 1, t.position]));
    const mine = new Set(tries.flatMap((t) => t.waybillId ?? []));
    return {
      id: row.id,
      shipmentId: row.shipmentId,
      me,
      role: shipper ? "shipper" : "member",
      revision: row.revision,
      ...order(row),
      shipper: company(row.shipper) as Company,
      tripCount: row.stops.length - 1,
      stops: row.stops
        .map((s, position) => ({ position, name: s.name, place: s.place, company: company(s.company) }))
        .filter((s) => shipper || near.has(s.position)),
      trips: tries.map((t) => trip(row, t, ledger)),
      reports: row.reports.filter((r) => shipper || mine.has(r.waybillId)),
      ledger,
      ...(shipper
        ? {
            orderFile: row.orderFile,
            ...(row.key ? { key: row.key } : {}),
            invites: row.invites.map((i) => ({
              slot: i.slot,
              label: i.label,
              expiresAt: i.expiresAt,
              acceptedBy: company(i.acceptedBy),
            })),
            log: row.log,
          }
        : {}),
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      expiresAt: row.updatedAt + 30 * 86_400,
    };
  }
  /** Where a slot points: a trip's carrier place or a stop. */
  function slot(row: Row, name: string) {
    const [kind, n] = [name.split(":")[0], Number(name.split(":")[1])];
    if (!/^(carrier:[1-6]|stop:[0-6])$/.test(name))
      throw bad("A place is carrier:1 to carrier:6 or stop:0 to stop:6.");
    const [t, stop] = [
      kind === "carrier" ? live(row, n) : undefined,
      kind === "stop" ? row.stops[n] : undefined,
    ];
    if (!t && !stop) throw bad("This shipment has no such place.");
    return {
      n,
      t,
      stop,
      holder: t ? t.carrier : (stop?.company ?? null),
      put: (address: string | null) => {
        if (t) t.carrier = address;
        else if (stop) stop.company = address;
      },
    };
  }
  /** Whether a waybill that is locked, or on its way to the ledger, names this company. */
  const onLedger = (row: Row, address: string) =>
    row.tries.some(
      (t) =>
        t.live &&
        t.waybillId &&
        seen.get(t.waybillId)?.state !== "Refunded" &&
        [t.carrier, giver(row, t), receiver(row, t)].includes(address),
    );

  const wire = fakeWire(chain, {
    state: keep.state?.wire,
    changed,
    made: ON.stops,
    older: {
      names,
      uses: (address) =>
        rows.some(({ shipper, stops, tries }) =>
          [
            shipper,
            ...stops.map((s) => s.company),
            ...tries.flatMap((t) => [t.carrier, t.from]),
          ].includes(address),
        ),
    },
  });
  function as(me: string, seat = nameless(me)): ShipApi {
    if (!shelf) return older(me);
    // No passkey of this world is on the real ledger. The signature itself is still checked.
    const ground = { owns: async () => "yes" as const, makeStop, signAgain, fill: async () => {} };
    return withPrivate(seat, older(me), wire.as(me), wire.reader, shelf, ground);
  }
  /** Every route tells the keeper afterwards, whether it changed anything or not. */
  function older(me: string): ShipApi {
    const routes = Object.entries(routesOf(me)).map(([route, call]) => [
      route,
      async (...given: unknown[]) => {
        try {
          return await (call as (...given: unknown[]) => Promise<unknown>)(...given);
        } finally {
          changed();
        }
      },
    ]);
    return Object.fromEntries(routes) as ShipApi;
  }
  function routesOf(me: string): ShipApi {
    const isCompany = () => {
      if (!StrKey.isValidEd25519PublicKey(me) && !StrKey.isValidContract(me))
        throw fault(403, "NOT_AUTHORIZED", "This account cannot act as a company.");
    };
    /** Shipper routes look for the shipper alone, so a member gets the same answer as a stranger. */
    const own = (id: string) => {
      isCompany();
      const row = rows.find((r) => r.id === id && r.shipper === me);
      if (!row) throw notFound();
      return row;
    };
    const fresh = async (row: Row) => {
      const ledger = await look([row]);
      if (ledger.stale)
        throw fault(503, "PENDING_CHAIN", "Stellar did not answer, so nothing was changed.", true);
      return ledger;
    };
    return {
      async company() {
        isCompany();
        return company(me) as Company;
      },
      async nameCompany(words) {
        isCompany();
        if (!words.trim() || words.length > 80) throw bad("A company name has 1 to 80 characters.");
        names.set(me, words.trim());
        return company(me) as Company;
      },
      async list(before) {
        isCompany();
        const all = [...rows].reverse();
        const from = before ? all.findIndex((r) => r.id === before) + 1 : 0;
        const ledger = await look(all);
        const shipments = all.slice(from).flatMap((row) => {
          try {
            const { id, number, role, shipper, tripCount, trips, updatedAt } = view(row, me, ledger);
            return [{ id, number, role, shipper, tripCount, trips, updatedAt }];
          } catch {
            return [];
          }
        });
        return {
          shipments: shipments.slice(0, 50),
          next: shipments[50] ? (shipments[49]?.id ?? null) : null,
          ledger,
        };
      },
      async create(draft, key) {
        isCompany();
        checked(draft);
        const body = JSON.stringify(draft);
        const again = rows.find((r) => r.shipper === me && r.request.startsWith(`${key}\n`));
        if (again) {
          if (again.request !== `${key}\n${body}`)
            throw fault(409, "IDEMPOTENCY_CONFLICT", "This request key was used for another shipment.");
          return view(again, me, await look([again]));
        }
        const now = chain.now();
        const row: Row = {
          id: `fake-${++made}`,
          shipper: me,
          request: `${key}\n${body}`,
          orderFile: draft.orderFile,
          stops: draft.stops.map((s) => ({ ...s, company: null })),
          tries: draft.trips.map(({ mode, ...plan }, n) => ({
            position: n + 1,
            attempt: 0,
            live: true,
            mode,
            carrier: null,
            from: null,
            plan,
            waybillId: null,
          })),
          invites: [],
          key: null,
          shipmentId: null,
          reports: [],
          log: [],
          revision: 0,
          createdAt: now,
          updatedAt: now,
        };
        rows.push(row);
        note(row, me, "order.written");
        return view(row, me, await look([row]));
      },
      async get(id) {
        isCompany();
        const row = rows.find((r) => r.id === id);
        return view(row, me, row ? await look([row]) : { stale: false, reason: null, ...last });
      },
      async savePlan(id, revision, draft) {
        const row = own(id);
        checked(draft);
        if (row.tries.some((t) => t.waybillId)) throw applied("A trip already has a waybill.");
        if (
          row.shipmentId &&
          (draft.orderFile !== row.orderFile || draft.stops.length !== row.stops.length)
        )
          throw applied("The order and its stops are fixed once the shipment is sealed.");
        if (revision !== row.revision)
          throw fault(409, "STALE_REVISION", "This plan changed somewhere else. Load it again.");
        row.orderFile = draft.orderFile;
        row.stops = draft.stops.map((s, n) => ({ ...s, company: row.stops[n]?.company ?? null }));
        row.tries = draft.trips.map(({ mode, ...plan }, n) => ({
          position: n + 1,
          attempt: 0,
          live: true,
          mode,
          carrier: live(row, n + 1)?.carrier ?? null,
          from: null,
          plan,
          waybillId: null,
        }));
        row.invites = row.invites.filter((i) => Number(i.slot.split(":")[1]) < row.stops.length);
        note(row, me, "plan.changed");
        return view(row, me, await look([row]));
      },
      async remove(id) {
        const row = own(id);
        if (row.shipmentId) throw applied("A sealed shipment is kept. Only a draft can be deleted.");
        rows.splice(rows.indexOf(row), 1);
      },
      async invite(id, invites) {
        const row = own(id);
        const places = invites.map((i) => ({ ...i, at: slot(row, i.slot) }));
        if (places.some((p) => p.at.holder))
          throw applied("A company already holds this place. Remove it, then invite again.");
        const expiresAt = chain.now() + 72 * 3600;
        const out = places.map((p) => {
          const token = hex(crypto.getRandomValues(new Uint8Array(32)));
          row.invites = row.invites.filter((i) => i.slot !== p.slot);
          row.invites.push({ slot: p.slot, token, label: p.label, expiresAt, acceptedBy: null });
          return { slot: p.slot, token, expiresAt };
        });
        note(row, me, "invites.sent");
        return out;
      },
      async removeInvite(id, name) {
        const row = own(id);
        const at = slot(row, name);
        await fresh(row);
        if (at.holder && onLedger(row, at.holder))
          throw applied("A waybill on the ledger names this company.");
        if (row.shipmentId && at.stop && (at.n === 0 || at.n === row.stops.length - 1))
          throw applied("The origin and the destination are part of the shipment id.");
        at.put(null);
        row.invites = row.invites.filter((i) => i.slot !== name);
        note(row, me, "invite.removed", at.n);
        return view(row, me, await look([row]));
      },
      async accept(token) {
        isCompany();
        const row = rows.find((r) => r.invites.some((i) => i.token === token));
        const invite = row?.invites.find((i) => i.token === token);
        if (!row || !invite || (invite.acceptedBy && invite.acceptedBy !== me)) throw notFound();
        if (invite.acceptedBy === me) return { id: row.id };
        if (invite.expiresAt <= chain.now()) throw fault(409, "EXPIRED", "This invitation ran out.");
        const at = slot(row, invite.slot);
        // The contract refuses a carrier that is also the shipper, the giver or the receiver of its own trip.
        const clash = at.t
          ? [row.shipper, giver(row, at.t), receiver(row, at.t)].includes(me)
          : [live(row, at.n), live(row, at.n + 1)].some((t) => t?.carrier === me);
        if (clash) throw bad("A carrier cannot also be the shipper or a stop of its own trip.");
        at.put(me);
        invite.acceptedBy = me;
        note(row, me, "invite.accepted", at.n);
        return { id: row.id };
      },
      async seal(id, key, claimed) {
        const row = own(id);
        if (row.shipmentId) {
          if (row.key !== key || row.shipmentId !== claimed)
            throw applied("This shipment is already sealed.");
          return view(row, me, await look([row]));
        }
        const [origin, destination] = [row.stops[0]?.company, row.stops[row.stops.length - 1]?.company];
        if (!origin || !destination)
          throw bad("The origin and the destination must accept before the shipment is sealed.");
        const real = shipmentId({
          key,
          sponsor: me,
          origin,
          destination,
          orderHash: orderHash(text(row.orderFile)),
        });
        if (real !== claimed)
          throw fault(409, "SOURCE_MISMATCH", "The shipment id does not come from this order.");
        row.key = key;
        row.shipmentId = real;
        note(row, me, "shipment.sealed");
        return view(row, me, await look([row]));
      },
      async link(id, position, attempt, waybillId) {
        const row = own(id);
        const t = live(row, position);
        if (!row.shipmentId || !t || t.attempt !== attempt || !/^[a-f0-9]{64}$/.test(waybillId))
          throw bad("There is no such try of this trip to link a waybill to.");
        if (t.waybillId !== waybillId) {
          if (t.waybillId && seen.has(t.waybillId))
            throw applied("This try already has a waybill on the ledger.");
          t.waybillId = waybillId;
          note(row, me, "waybill.registered", position);
        }
        return view(row, me, await look([row]));
      },
      async saveTrip(id, position, plan) {
        const row = own(id);
        const t = live(row, position);
        if (
          !row.shipmentId ||
          !t ||
          ![plan.terms.pickupFee, plan.terms.deliveryFee, plan.terms.bonus].every(amount)
        )
          throw bad("There is no such trip to plan again.");
        await fresh(row);
        const w = t.waybillId ? seen.get(t.waybillId) : undefined;
        // As the server has it: the carrier of the last earlier try of this trip that was picked up.
        const taken = (o: Try) => !!o.waybillId && (seen.get(o.waybillId)?.picked_at ?? 0) > 0;
        const before = row.tries
          .filter((o) => o.position === position && o.attempt < plan.attempt && taken(o))
          .sort((a, b) => a.attempt - b.attempt)
          .at(-1);
        if (plan.giver === "carrier" && !before?.carrier)
          throw bad("No carrier has picked this trip up before.");
        const from =
          plan.giver === "shipper" ? me : plan.giver === "carrier" ? (before?.carrier ?? null) : null;
        if (!w && plan.attempt === t.attempt)
          Object.assign(t, { plan: plan.terms, from, waybillId: null });
        else if (w?.state === "Refunded" && plan.attempt === t.attempt + 1 && plan.attempt <= 4) {
          t.live = false;
          row.tries.push({
            ...t,
            attempt: plan.attempt,
            live: true,
            plan: plan.terms,
            from,
            waybillId: null,
          });
        } else throw applied("This trip is on the ledger and has not been refunded.");
        if (plan.newCarrier) {
          (live(row, position) as Try).carrier = null;
          row.invites = row.invites.filter((i) => i.slot !== `carrier:${position}`);
        }
        note(row, me, w ? "trip.replaced" : "plan.changed", position);
        return view(row, me, await look([row]));
      },
      async report(id, report) {
        isCompany();
        const row = rows.find((r) => r.id === id);
        view(row, me, { stale: false, reason: null, ...last });
        const invalid = (why: string) => fault(422, "INVALID_PROOF", why);
        const fields = parseReport(report.text);
        if (!fields) throw invalid("This is not a stop report.");
        if (!(await reportSigner(report.text, report.signature)))
          throw invalid("The signature does not fit the report.");
        if (fields.stop !== me)
          throw fault(403, "NOT_AUTHORIZED", "Only the stop that signed a report may send it.");
        const t = row?.tries.find((x) => x.waybillId === fields.waybill);
        if (!row || !t) throw fault(409, "SOURCE_MISMATCH", "That waybill is not in this shipment.");
        const role = giver(row, t) === me ? "giver" : receiver(row, t) === me ? "receiver" : null;
        if (fields.role !== role) throw invalid("That is not this company's role on the trip.");
        if (fields.note !== (report.note ? orderHash(text(report.note)) : "0".repeat(64)))
          throw invalid("The note is not the one that was signed.");
        if (Math.abs(fields.time - chain.now()) > 600)
          throw invalid("The report's time is more than 10 minutes off.");
        const filed: Report = {
          id: orderHash(text(report.text)),
          waybillId: fields.waybill,
          signer: company(me) as Company,
          ...report,
          createdAt: chain.now(),
        };
        const first = row.reports.find((r) => r.id === filed.id);
        if (first) return first;
        row.reports.push(filed);
        note(row, me, "report.filed", t.position);
        return filed;
      },
      async shared(claimed, token): Promise<SharedShipment> {
        const row = rows.find((r) => r.shipmentId === claimed && r.key && readToken(r.key) === token);
        if (!row) throw notFound();
        const {
          shipmentId: id,
          number,
          goods,
          shipper,
          stops,
          trips,
          reports,
          ledger,
        } = view(row, row.shipper, await look([row]));
        return {
          shipmentId: id,
          number,
          goods,
          shipper,
          stops,
          trips,
          reports,
          ledger,
          orderFile: row.orderFile,
        };
      },
      async preview(token): Promise<InvitePreview> {
        const row = rows.find((r) => r.invites.some((i) => i.token === token));
        const invite = row?.invites.find((i) => i.token === token);
        if (!row || !invite) throw notFound();
        const at = slot(row, invite.slot);
        const stop = (n: number) =>
          row.stops[n] ? { name: row.stops[n].name, place: row.stops[n].place } : null;
        return {
          shipper: company(row.shipper) as Company,
          label: invite.label,
          role: at.t ? "carrier" : "stop",
          position: at.n,
          tripCount: row.stops.length - 1,
          from: stop(at.n - 1),
          to: stop(at.t ? at.n : at.n + 1),
          terms: at.t ? at.t.plan : null,
          shipperSigns: at.t && receiver(row, at.t) ? receiver(row, at.t) === row.shipper : null,
          expiresAt: invite.expiresAt,
        };
      },
    };
  }
  return {
    as,
    reader: withPrivateReader(older(""), wire.reader),
    dump: () => ({ rows, names, seen, last, made, wire: wire.dump() }),
  };
}

const XLM = 10_000_000n;
const seedOf: Record<string, string> = {
  shipper: "01",
  carrier1: "02",
  factory: "03",
  hub: "04",
  depot: "05",
  clinic: "06",
  carrier2: "12",
  carrier3: "22",
  carrier2b: "32",
};
/** The keys of the sample companies, by address. A world without a browser is where they were made. */
const sampleSecrets = () =>
  Object.fromEntries(
    Object.values(seedOf).map((pair) => {
      const seed = pair.repeat(32);
      return [fakeSigner(seed).address, seed];
    }),
  );
/** The nine sample companies, with the protocol vectors' throwaway keys. */
export function fakeSeats(): Seat[] {
  return SEATS.map(({ n, name: full, short, what, key }) => ({
    n,
    name: full,
    short,
    what,
    signer: fakeSigner((seedOf[key] as string).repeat(32)),
  }));
}

const mark = (root: string, cold: boolean): Filing => ({
  root,
  signature: root + root,
  cold,
  binding: hashParts("steed/fake/binding", rawDigest(root)),
  proof: hashParts("steed/fake/proof", rawDigest(root)).repeat(8),
});
/** A logger with no prover. Its proof is a mark that only fits its own record and answer. */
export const fakeLogger: Logger = {
  ...readings,
  async file(trace) {
    const sixteen = readings.slots(trace);
    const root = hashParts(
      "steed/fake/record",
      rawDigest(trace.id),
      rawDigest(trace.salt),
      text(JSON.stringify(sixteen)),
    );
    return mark(root, !sixteen.some(readings.fails));
  },
  forge: async (trace, cold) =>
    mark(hashParts("steed/fake/invented", rawDigest(trace.id), u32(cold ? 0 : 100)), cold),
};

/** What a browser keeps about its shipments and its waybills. */
export type KeptState = {
  shipments: { [id: string]: Secrets };
  runs: { [waybillId: string]: Run };
  loggers?: { [place: string]: string };
};
export function fakeKept(state: KeptState, changed: () => void): Kept {
  return {
    shipment: (id) => state.shipments[id],
    saveShipment(id, secrets) {
      state.shipments[id] = secrets;
      changed();
    },
    seed(id, place) {
      const held = state.shipments[id];
      return held?.order
        ? seedFor(held.box, place, place.carrier, place.logger)
        : state.loggers?.[`${id}/${place.position}`];
    },
    saveSeed(id, position, seed) {
      state.loggers = { ...state.loggers, [`${id}/${position}`]: seed };
      changed();
    },
    run: (id) => state.runs[id],
    runs: () => state.runs,
    saveRun(id, run) {
      state.runs[id] = run;
      changed();
    },
  };
}

export type World = {
  chain: FakeChain;
  api: FakeApi;
  seats: Seat[];
  /** The sample shipment: every company has accepted, it is sealed, and nothing is locked. */
  id: string;
  key: string;
  box: string;
  /** The text of its order. */
  order: string;
  /** What the play keeps in this browser: each shipment's secrets, and each waybill's readings and lies. */
  kept: Kept;
  /** A logger that tells the chain the truth, because the fake chain cannot check a proof. */
  logger: Logger;
  /** The work going on in any tab of this browser. */
  locks: Set<string>;
  dump(): WorldState;
};
type WorldState = Pick<World, "id" | "key" | "box"> & {
  chain: ChainState;
  api: ApiState;
  kept: KeptState;
  /** For a private sample. */
  order?: string;
  book?: Book;
};
/**
 * older: the sample is an order that the server can read, as all were before private ones. private: only its companies
 * can read it. shelf: where they keep it. Without one the world has its own, and an older world writes older orders.
 */
type Sample = { sample?: "older" | "private"; shelf?: Shelf };

/** A new world with the sample shipment ready to lock. The shipper holds 10,000 XLM, as from the faucet. */
export async function fakeWorld(
  clock: Clock = () => Math.floor(Date.now() / 1000),
  keep: Keep<WorldState> = {},
  seats: Seat[] = fakeSeats(),
  { sample = "older", shelf }: Sample = {},
): Promise<World> {
  const changed = keep.changed ?? (() => {});
  const chain = fakeChain(clock, undefined, { state: keep.state?.chain, changed });
  const state: KeptState = keep.state?.kept ?? { shipments: {}, runs: {} };
  let book = keep.state?.book ?? emptyBook();
  const hidden = sample === "private";
  const own = shelf ?? (hidden ? memoryShelf(sampleSecrets(), { state, book, changed }) : undefined);
  const server = (state?: ApiState, own?: Shelf) => fakeApi(chain, { state, changed }, own);
  function whole(api: FakeApi, id: string, { key, box, order }: Secrets): World {
    /** The sample's part of the shelf, so that a browser that lost it has the sample again after a reload. */
    function copy() {
      if (!hidden || !own) return {};
      const now = own.book();
      const plan = now.written[id];
      if (shelf && plan) {
        const ours = seats.map((s) => s.signer.address);
        const names = Object.entries(now.names).filter(([address]) => ours.includes(address));
        const taken = now.taken[id] ?? [];
        book = {
          ...{ names: Object.fromEntries(names), named: [] },
          ...{ written: { [id]: plan }, taken: { [id]: taken } },
        };
      }
      const held = own.held(id) ?? state.shipments[id];
      state.shipments[id] = { ...held, key, box, order };
      return { book };
    }
    copy();
    return {
      ...{ chain, api, seats, id, key, box, order },
      kept: fakeKept(state, changed),
      logger: {
        ...fakeLogger,
        async file(trace) {
          const filing = await fakeLogger.file(trace);
          chain.truth(trace.id, filing);
          return filing;
        },
      },
      locks: new Set(),
      dump: () => ({
        ...{ id, key, box, order, chain: chain.dump(), api: api.dump(), kept: state },
        ...copy(),
      }),
    };
  }
  if (keep.state) {
    const { id, key, box, order = DRAFT.orderFile } = keep.state;
    return whole(server(keep.state.api, own), id, { key, box, order });
  }
  // An older sample is written as it was then, by pages that knew no other orders.
  const api = server(undefined, hidden ? own : undefined);
  const of = (key: string) => seats[SEATS.findIndex((s) => s.key === key)] as Seat;
  const by = (key: string) => api.as(of(key).signer.address, of(key));
  const shipper = of("shipper").signer.address;
  chain.fund(shipper, 10_000n * XLM);
  for (const { signer, name } of seats) await api.as(signer.address).nameCompany(name);
  // Another tab of this browser has another world, and an order of its own in it.
  const request = hidden ? `order-204:${crypto.randomUUID()}` : "order-204";
  const { id } = await by("shipper").create(DRAFT, request);
  const places = [
    ...STOPS.map((s) => [`stop:${s.position}`, s.company] as const),
    ...TRIPS.map((t) => [`carrier:${t.position}`, t.carrier] as const),
  ];
  const invites = await by("shipper").invite(
    id,
    places.map(([place, key]) => ({ slot: place, label: of(key).name })),
  );
  for (const [n, [, key]] of places.entries())
    await by(key).accept((invites[n] as { token: string }).token);
  const plan = await by("shipper").get(id);
  const kept = own?.held(id);
  const [key, box] = [kept?.key ?? "4b".repeat(32), kept?.box ?? "b0".repeat(32)];
  const held = { key, box, order: kept?.order ?? DRAFT.orderFile };
  const sealed = wholeId({ ...plan, orderFile: held.order }, key, shipper);
  if (!sealed) throw Error("Not every company has accepted the sample.");
  // As a lock does it: the id is kept before the server hears of it.
  if (hidden) own?.hold(id, { ...held, sealed, stops: STOPS.length });
  else state.shipments[id] = held;
  await by("shipper").seal(id, key, sealed);
  return whole(hidden || !own ? api : server(api.dump(), own), id, held);
}
/** Session storage has this one key, and only a fake build writes it. */
export const FAKE_KEY = "steed.ship.fake.1";
// JSON has no bigint and no Map, so each is written as an object with one marked name.
const pack = (value: unknown) =>
  JSON.stringify(value, (_, part) =>
    typeof part === "bigint" ? { $big: String(part) } : part instanceof Map ? { $map: [...part] } : part,
  );
const unpack = (words: string): unknown =>
  JSON.parse(words, (_, part) =>
    typeof part?.$big === "string"
      ? BigInt(part.$big)
      : Array.isArray(part?.$map)
        ? new Map(part.$map)
        : part,
  );
/**
 * A world that writes itself to storage after every change and starts again from what is there.
 * Storage that is empty, blocked or unreadable gives a new world.
 */
export async function storedWorld(
  storage: Pick<Storage, "getItem" | "setItem">,
  clock?: Clock,
  sample?: Sample,
): Promise<World> {
  let world: World | undefined;
  const changed = () => {
    try {
      if (world) storage.setItem(FAKE_KEY, pack(world.dump()));
    } catch {
      // A full or blocked storage only costs the reload.
    }
  };
  const state = (() => {
    try {
      const words = storage.getItem(FAKE_KEY);
      return words ? (unpack(words) as WorldState) : undefined;
    } catch {
      return undefined;
    }
  })();
  if (state?.book && sample?.shelf) giveBack(sample.shelf, state, state.book);
  world = await fakeWorld(clock, { state, changed }, undefined, sample);
  changed();
  return world;
}
/** Puts the sample back where a browser keeps its orders, when the browser has lost it. The tab has the rest of it. */
function giveBack(shelf: Shelf, { id, kept }: WorldState, book: Book) {
  const [held, plan] = [kept.shipments[id], book.written[id]];
  if (!held || !plan || (shelf.held(id) && shelf.book().written[id])) return;
  shelf.hold(id, held);
  shelf.change((now) => {
    now.names = { ...book.names, ...now.names };
    now.written[id] = plan;
    now.taken[id] = book.taken[id] ?? [];
  });
}
/**
 * The same world, played by the companies this browser made. One that this world's ledger has never seen stays the
 * sample's, so a page opened without Home still has all nine.
 */
export function withCompanies(world: World): World {
  let made: { of: string; seats: Seat[] } | undefined;
  // Read twice, a seat is the same one, as in a real build.
  let called: Seat | undefined;
  const call = (seat: Seat, name: string) => {
    if (called?.signer !== seat.signer || called.name !== name)
      called = { ...seat, name, short: name, what: "" };
    return called;
  };
  return {
    ...world,
    get seats() {
      const of = stored()
        .companies.map((company) => `${company.seat}${company.secret}`)
        .join();
      if (made?.of !== of) made = { of, seats: browserSeats(fakeSigner) };
      const own = made.seats.filter((seat) => world.chain.balance(seat.signer.address) > 0n);
      const { wallet } = stored();
      return world.seats.map((seat) => {
        // A company that was signed in to has the name it was given there.
        const name = wallet?.address === seat.signer.address && wallet.name;
        return own.find((mine) => mine.n === seat.n) ?? (name ? call(seat, name) : seat);
      });
    },
  };
}
let page: Promise<World> | undefined;
/**
 * The fake build's one world. Every screen plays the same shipment, and it lasts as long as the tab, reloads included.
 * The order's secrets and its plan are where a real build keeps them. A browser that keeps nothing can still look at it.
 */
export function pageWorld() {
  runsFrom(tabRuns);
  page ??= storedWorld(sessionStorage, undefined, {
    sample: "private",
    shelf: canStore() ? browserShelf : undefined,
  })
    .then(withCompanies)
    .catch((error: unknown) => {
      // The next screen tries again.
      page = undefined;
      throw error;
    });
  return page;
}
/**
 * What a receipt looks up and checks, on the fake ledger. A proof here is only a mark, so it holds when it is the one
 * that the ledger took from the logger.
 */
export async function pageReceipt() {
  const { chain } = await pageWorld();
  const { log, truths } = chain.dump();
  return {
    async find(id: string, hashes: readonly string[]): Promise<Seen[]> {
      return log.flatMap(({ act, ...one }) =>
        hashes.includes(one.hash) && (act.kind === "open" ? chain.waybillId(act.terms) : act.id) === id
          ? {
              ...one,
              act: act.kind,
              ...(act.kind === "prove" ? { claim: { cold: act.cold, binding: act.binding } } : {}),
            }
          : [],
      );
    },
    async check({ id, root }: Waybill, given: LinkedProof): Promise<"holds" | "fails"> {
      const truth = truths.get(id);
      const same = (["proof", "binding", "signature"] as const).every(
        (one) => truth?.[one] === given[one],
      );
      return same && truth?.root === root ? "holds" : "fails";
    },
  };
}
/** Session storage has this second key, and only a fake build writes it. */
export const FAKE_RUNS = "steed.ship.fake.runs.1";
function tabRuns(): ReturnType<Kept["runs"]> {
  try {
    return JSON.parse(sessionStorage.getItem(FAKE_RUNS) ?? "{}") ?? {};
  } catch {
    return {};
  }
}
/**
 * The fake build's store, for the plan and for the trip screen. Readings and the notes of locks are about the fake
 * ledger's waybills, so they last as long as that ledger does: the tab. A new tab has a new ledger, and no notes of
 * locks it never held.
 */
export const pageKept: Kept = {
  ...storeKept,
  run: (id) => tabRuns()[id],
  runs: tabRuns,
  saveRun(id, run) {
    try {
      sessionStorage.setItem(FAKE_RUNS, JSON.stringify({ ...tabRuns(), [id]: run }));
    } catch {
      throw new StoreFault();
    }
  },
};

/** A fake world as the play takes it. Its clock is the chain's, and waiting takes no time. */
export function playWorld(world: World): PlayWorld {
  const { chain, kept, logger, locks } = world;
  return {
    chain,
    half: { read: readHalf, held: heldHalf },
    get seats() {
      return world.seats;
    },
    api: (seat) => asSeat(world.api, seat),
    kept,
    logger,
    waybillId: chain.waybillId,
    clock: () => chain.now() * 1000,
    wait: async () => {},
    async alone(name, work) {
      if (locks.has(name)) return null;
      locks.add(name);
      try {
        return await work();
      } finally {
        locks.delete(name);
      }
    },
  };
}
const known = (world: World, id: string) => {
  const { rows, wire } = world.api.dump();
  const there = rows.some((row) => row.id === id) || wire?.orders.some((o) => o.ref === id);
  return there ? id : world.id;
};
/**
 * Plays a shipment in a fake world. solo plays the sample's trip 1 alone and calls no server.
 * An id the world does not know plays the world's own shipment.
 */
export const fakePlay = (world: World, id: string, solo = false) =>
  makePlay(playWorld(world), known(world, id), solo);
/** The fake build's play. It uses the browser's own clock, timers and locks. */
export async function pagePlay(id: string, solo = false) {
  const world = await pageWorld();
  return makePlay(
    Object.assign(playWorld(world), {
      kept: pageKept,
      clock: Date.now,
      wait: (ms: number) => new Promise<void>((done) => setTimeout(done, ms)),
      alone,
    }),
    known(world, id),
    solo,
  );
}
