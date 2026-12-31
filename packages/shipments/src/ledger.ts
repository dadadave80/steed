import type { Ledger, Terms } from "@steed/sdk/shipment-wire";
import { WAYBILL_PIN, type WaybillTerms } from "@steed/sdk/waybill-types";
import { Address, hash, rpc, scValToNative, xdr } from "@stellar/stellar-sdk";
import type { LedgerSource, LedgerState } from "./types.ts";

/** Stellar's public server takes 200 keys in one read and refuses 201. */
const GROUP = 200;
const WAIT_MS = 4_000;
/** Reads this close together share one answer. */
const FRESH_SECS = 3;

/** One waybill as the contract stored it. */
export type Entry = {
  /** Worked out here from the stored terms, the contract and the network. */
  id: string;
  /** The ledger this answer describes. */
  ledger: number;
  terms: WaybillTerms;
  state: LedgerState;
  pickedAt: number | null;
  deliveredAt: number | null;
  closedAt: number | null;
  root: string | null;
};
export type Reading = Ledger & { entries: Map<string, Entry> };

const STATES = ["open", "moving", "delivered", "cold", "warm", "refunded"] as const;
/** Nothing changes a waybill after these. */
export const isFinal = (state: LedgerState | null) =>
  state === "cold" || state === "warm" || state === "refunded";
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");

export function waybillKey(contract: string, id: string) {
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(contract).toScAddress(),
      key: xdr.ScVal.scvVec([
        xdr.ScVal.scvSymbol("Waybill"),
        xdr.ScVal.scvBytes(Buffer.from(id, "hex")),
      ]),
      durability: xdr.ContractDataDurability.persistent,
    }),
  );
}
/** The contract's own formula for a waybill's id. */
export function waybillId(contract: string, terms: xdr.ScVal): string {
  return hex(
    hash(
      Buffer.concat([
        Buffer.from("steed/waybill/1"),
        hash(Buffer.from(WAYBILL_PIN.passphrase)),
        new Address(contract).toScVal().toXdr(),
        terms.toXdr(),
      ]),
    ),
  );
}
type Stored = {
  terms: Omit<WaybillTerms, "nonce" | "logger"> & { nonce: Uint8Array; logger: Uint8Array };
  state: number;
  picked_at: bigint;
  delivered_at: bigint;
  closed_at: bigint;
  root?: Uint8Array;
};
function decode(contract: string, value: xdr.ScVal, ledger: number): Entry {
  const terms =
    value.type === "scvMap" &&
    value.map?.find((e) => e.key.type === "scvSymbol" && String(e.key.sym) === "terms")?.val;
  const stored = scValToNative(value) as Stored;
  const state = STATES[stored.state];
  if (!terms || !state) throw Error("Not a waybill");
  const at = (seconds: bigint) => Number(seconds) || null;
  return {
    id: waybillId(contract, terms),
    ledger,
    terms: { ...stored.terms, nonce: hex(stored.terms.nonce), logger: hex(stored.terms.logger) },
    state,
    pickedAt: at(stored.picked_at),
    deliveredAt: at(stored.delivered_at),
    closedAt: at(stored.closed_at),
    root: stored.root ? hex(stored.root) : null,
  };
}
export const lockedTerms = (t: WaybillTerms): Terms => ({
  pickupFee: String(t.pickup_fee),
  deliveryFee: String(t.delivery_fee),
  bonus: String(t.bonus),
  pickupBy: Number(t.pickup_by),
  deliverBy: Number(t.deliver_by),
  proveSecs: t.prove_secs,
});

type Answer =
  | { ok: true; ledger: number; at: number | null; entries: Map<string, Entry> }
  | { ok: false; reason: "busy" | "down" };

/** Reads waybills from the contract's storage. It only ever reads. */
export function ledgerReader(options: {
  source: string | LedgerSource;
  contract: string;
  now: () => number;
}) {
  const { contract, now } = options;
  const source =
    typeof options.source === "string"
      ? new rpc.Server(options.source, { timeout: WAIT_MS })
      : options.source;
  const recent = new Map<string, { at: number; answer: Promise<Answer> }>();
  let last: Pick<Ledger, "ledger" | "at"> = { ledger: null, at: null };

  async function health() {
    // The server also sends the ledger's close time, as text. The SDK's type leaves it out.
    const h = (await source.getHealth()) as { latestLedger: number; latestLedgerCloseTime?: string };
    return { ledger: h.latestLedger, at: Number(h.latestLedgerCloseTime) || null };
  }
  async function ask(ids: string[], clock: ReturnType<typeof health>): Promise<Answer> {
    const silent = Symbol();
    const { promise: late, resolve } = Promise.withResolvers<typeof silent>();
    const timer = setTimeout(resolve, WAIT_MS, silent);
    try {
      const read = Promise.all([
        clock,
        source.getLedgerEntries(...ids.map((id) => waybillKey(contract, id))),
      ]);
      const got = await Promise.race([read, late]);
      if (got === silent) return { ok: false, reason: "down" };
      const [time, found] = got;
      const entries = new Map<string, Entry>();
      for (const { key, val } of found.entries) {
        if (key.type !== "contractData" || val.type !== "contractData") throw Error("Not a waybill");
        const [, id] = scValToNative(key.contractData.key) as [string, Uint8Array];
        entries.set(hex(id), decode(contract, val.contractData.val, found.latestLedger));
      }
      return { ok: true, ...time, entries };
    } catch (error) {
      // An RPC error carries a code number and an HTTP error carries its response. Anything else is silence.
      const e = error as { code?: unknown; response?: unknown };
      return { ok: false, reason: typeof e.code === "number" || e.response ? "busy" : "down" };
    } finally {
      clearTimeout(timer);
    }
  }

  /** fresh never uses an earlier answer. Every change that depends on a waybill's state asks for it. */
  return async function read(wanted: Iterable<string>, fresh = false): Promise<Reading> {
    const time = now();
    for (const [id, r] of recent) if (time - r.at >= FRESH_SECS) recent.delete(id);
    // Stellar refuses a read that names one key twice.
    const ids = [...new Set(wanted)];
    const missing = ids.filter((id) => fresh || !recent.has(id));
    if (missing.length) {
      const clock = health();
      // Every group handles this failure itself. This keeps it from being reported twice.
      clock.catch(() => {});
      for (let n = 0; n < missing.length; n += GROUP) {
        const group = missing.slice(n, n + GROUP);
        const answer = ask(group, clock);
        for (const id of group) recent.set(id, { at: time, answer });
      }
    }
    if (!ids.length) return { stale: false, reason: null, ledger: null, at: null, entries: new Map() };
    const answers = await Promise.all(
      ids.map(async (id) => ({ id, answer: await recent.get(id)?.answer })),
    );
    const entries = new Map<string, Entry>();
    let reason: Ledger["reason"] = null;
    for (const { id, answer } of answers) {
      if (!answer?.ok) {
        reason = reason === "down" || !answer ? "down" : answer.reason;
        continue;
      }
      if (answer.ledger >= (last.ledger ?? 0)) last = { ledger: answer.ledger, at: answer.at };
      const entry = answer.entries.get(id);
      if (entry) entries.set(id, entry);
    }
    return { stale: reason !== null, reason, ...last, entries };
  };
}
export type LedgerReader = ReturnType<typeof ledgerReader>;
