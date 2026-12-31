import { tripNonce } from "@steed/sdk/shipment";
import type { Trip } from "@steed/sdk/shipment-wire";
import { Address, scValToNative, xdr } from "@stellar/stellar-sdk";
import { START } from "../../../apps/web/lib/ship/sample.ts";
import { waybillId } from "../src/ledger.ts";
import type { LedgerSource, LedgerState } from "../src/types.ts";

const { ScVal } = xdr;
const hex = (text: string) => ScVal.scvBytes(Buffer.from(text, "hex"));
const map = (fields: Record<string, xdr.ScVal>) =>
  ScVal.scvMap(
    Object.keys(fields)
      .sort()
      .map((k) => new xdr.ScMapEntry({ key: ScVal.scvSymbol(k), val: fields[k] as xdr.ScVal })),
  );
export type ChainTerms = {
  nonce: string;
  sponsor: string;
  carrier: string;
  giver: string;
  receiver: string;
  logger: string;
  pickup_fee: string;
  delivery_fee: string;
  bonus: string;
  pickup_by: number;
  deliver_by: number;
  prove_secs: number;
};
/** Terms as the contract stores them. */
export function termsValue(t: ChainTerms) {
  const who = (address: string) => new Address(address).toScVal();
  const long = (n: string | number) => ScVal.scvU64(BigInt(n));
  return map({
    nonce: hex(t.nonce),
    sponsor: who(t.sponsor),
    carrier: who(t.carrier),
    giver: who(t.giver),
    receiver: who(t.receiver),
    logger: hex(t.logger),
    pickup_fee: long(t.pickup_fee),
    delivery_fee: long(t.delivery_fee),
    bonus: long(t.bonus),
    pickup_by: long(t.pickup_by),
    deliver_by: long(t.deliver_by),
    prove_secs: ScVal.scvU32(t.prove_secs),
  });
}
const STATES = ["open", "moving", "delivered", "cold", "warm", "refunded"];
type Stored = {
  terms: ChainTerms;
  state: LedgerState;
  picked: number;
  delivered: number;
  closed: number;
  root?: string;
};

/** Stellar's RPC, as far as a reader of waybills can tell. */
export function fakeLedger(contract: string) {
  const waybills = new Map<string, Stored>();
  const calls: string[][] = [];
  let health = 0;
  let mode: "up" | "busy" | "down" | "slow" = "up";
  const at = { ledger: 1000, time: START };
  async function gate() {
    if (mode === "busy") throw { code: -32603, message: "preflight queue full" };
    if (mode === "down") throw new TypeError("fetch failed");
    if (mode === "slow") await new Promise(() => {});
  }
  const source = {
    async getHealth() {
      health++;
      await gate();
      return { status: "healthy", latestLedger: at.ledger, latestLedgerCloseTime: String(at.time) };
    },
    async getLedgerEntries(...keys: xdr.LedgerKey[]) {
      const ids = keys.map((k) => {
        if (k.type !== "contractData") throw Error("Only contract data");
        return Buffer.from((scValToNative(k.contractData.key) as [string, Uint8Array])[1]).toString(
          "hex",
        );
      });
      calls.push(ids);
      await gate();
      if (ids.length > 200)
        throw { code: -32602, message: "key count (201) exceeds maximum supported (200)" };
      if (new Set(ids).size !== ids.length)
        throw { code: -32603, message: "could not query captive core … 404" };
      const entries = ids.flatMap((id, n) => {
        const w = waybills.get(id);
        const key = keys[n];
        if (!w || key?.type !== "contractData") return [];
        const data = map({
          terms: termsValue(w.terms),
          state: ScVal.scvU32(STATES.indexOf(w.state)),
          picked_at: ScVal.scvU64(BigInt(w.picked)),
          delivered_at: ScVal.scvU64(BigInt(w.delivered)),
          closed_at: ScVal.scvU64(BigInt(w.closed)),
          ...(w.root ? { root: hex(w.root) } : {}),
        });
        const { key: name, durability, contract: where } = key.contractData;
        const val = xdr.LedgerEntryData.contractData(
          new xdr.ContractDataEntry({
            ext: xdr.ExtensionPoint.v0(),
            contract: where,
            key: name,
            durability,
            val: data,
          }),
        );
        return [{ key, val }];
      });
      return { latestLedger: at.ledger, entries };
    },
  };
  return {
    source: source as unknown as LedgerSource,
    calls,
    health: () => health,
    at,
    answer: (next: typeof mode) => {
      mode = next;
    },
    /** Puts a waybill on the ledger and returns its id. */
    open(terms: ChainTerms) {
      const id = waybillId(contract, termsValue(terms));
      waybills.set(id, { terms, state: "open", picked: 0, delivered: 0, closed: 0 });
      at.ledger++;
      return id;
    },
    idOf: (terms: ChainTerms) => waybillId(contract, termsValue(terms)),
    /** Moves a waybill on, as the contract would. */
    set(id: string, change: Partial<Stored>) {
      waybills.set(id, { ...(waybills.get(id) as Stored), ...change });
      at.ledger++;
    },
    stored: (id: string) => waybills.get(id) as Stored,
    forget: (id: string) => waybills.delete(id),
  };
}
export type FakeLedger = ReturnType<typeof fakeLedger>;

/** The terms a shipper signs for a trip as its shipment shows it. */
export function termsOf(
  s: { shipmentId: string | null; key?: string; shipper: { address: string } },
  t: Trip,
  change: Partial<ChainTerms> = {},
): ChainTerms {
  const at = (c: Trip["carrier"]) => c?.address ?? "";
  return {
    nonce: tripNonce(s.key ?? "", s.shipmentId ?? "", t.position, t.attempt),
    sponsor: s.shipper.address,
    carrier: at(t.carrier),
    giver: at(t.giver),
    receiver: at(t.receiver),
    logger: "a1".repeat(32),
    pickup_fee: t.terms.pickupFee,
    delivery_fee: t.terms.deliveryFee,
    bonus: t.terms.bonus,
    pickup_by: t.terms.pickupBy,
    deliver_by: t.terms.deliverBy,
    prove_secs: t.terms.proveSecs,
    ...change,
  };
}
