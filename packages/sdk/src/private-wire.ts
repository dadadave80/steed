// SPDX-License-Identifier: Apache-2.0
// What the browser and the Steed server exchange about private orders, and what the locked boxes hold. Type only.
// Money is stroops as a decimal string. Times are Unix seconds. Ids, digests and secrets are lower-case hex.
import type { Ledger, Terms, Trip } from "./shipment-wire";
import type { Statement } from "./stop-address";

/** "carrier:1" to "carrier:6", or "stop:0" to "stop:6". */
export type Slot = string;
export type From = "stop" | "carrier" | "shipper";

// What the server answers. None of it is a word that a person typed.

/** One registered try of one trip. The server fills in what follows registeredAt once it has seen the waybill. */
export type TripFacts = {
  position: number;
  attempt: number;
  waybillId: string;
  /** The addresses on the waybill. */
  carrier: string;
  giver: string;
  receiver: string;
  registeredAt: number;
  state: Exclude<Trip["status"], "planned" | "waiting"> | null;
  terms: Terms | null;
  logger: string | null;
} & Pick<Trip, "pickedAt" | "deliveredAt" | "closedAt" | "root" | "seenLedger" | "seenAt">;
export type ReportFacts = {
  /** The SHA-256 of box. */
  id: string;
  position: number;
  attempt: number;
  waybillId: string;
  /** The address on the waybill that filed it. */
  signer: string;
  box: string;
  createdAt: number;
};
/** One invitation. Only the shipper is shown these. */
export type SeatFacts = {
  slot: Slot;
  round: number;
  expiresAt: number;
  pageRevision: number;
  company: string | null;
  /** The address made for this order. Null where the company uses its usual one. */
  signs: string | null;
  /** Null also when it is older than the reader asked for. */
  reply: string | null;
  acceptedAt: number | null;
  removedAt: number | null;
};
/** A place that the asking company holds. */
export type MySeat = {
  slot: Slot;
  round: number;
  signs: string | null;
  /** Null in a list. */
  page: string | null;
  pageRevision: number;
  /** What the company answered, as it was sent. Its own statement stands in it. Null in a list. */
  reply: string | null;
  /** The browser's own locked key, as it was sent. */
  kept: string | null;
  acceptedAt: number;
};
export type OrderFacts = {
  /** The company this answer was made for: the one that is signed in, never an address made for an order. */
  me: string;
  ref: string;
  role: "shipper" | "member";
  shipper: string;
  revision: number;
  /** A member gets the tries that one of its addresses stands on. */
  trips: TripFacts[];
  ledger: Ledger;
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
  mine: MySeat[];
  /** Not in a list. */
  reports?: ReportFacts[];
  /** The next two are for the shipper only, and not in a list. */
  seats?: SeatFacts[];
  fullRevision?: number;
};
export type OrderPage = { me: string; orders: OrderFacts[]; next: string | null; ledger: Ledger };
export type InviteFacts =
  | { accepted: true }
  | {
      accepted: false;
      ref: string;
      slot: Slot;
      round: number;
      shipper: string;
      box: string;
      expiresAt: number;
    };
export type FullFacts = {
  ref: string;
  box: string;
  revision: number;
  trips: TripFacts[];
  reports: ReportFacts[];
  ledger: Ledger;
  updatedAt: number;
};
export type Outcome = "proven" | "not-proven" | "not-arrived" | "open";
export type ResultFacts = { box: string; outcome: Outcome };

/** One method for each route. Each one acts as one company. */
export interface PrivateWire {
  list(before?: string): Promise<OrderPage>;
  create(order: { ref: string; read: string }): Promise<OrderFacts>;
  /** since: the newest acceptance that the browser has read. Older replies stay out of the answer. */
  get(ref: string, since?: number): Promise<OrderFacts>;
  remove(ref: string): Promise<void>;
  invite(
    ref: string,
    invites: { slot: Slot; round: number; digest: string; revision: number; box: string }[],
  ): Promise<{ slot: Slot; expiresAt: number }[]>;
  uninvite(ref: string, slot: Slot, round: number): Promise<void>;
  pages(
    ref: string,
    pages: {
      full?: { revision: number; box: string };
      seats?: { slot: Slot; round: number; revision: number; box: string }[];
    },
  ): Promise<void>;
  /**
   * was: the waybill that this very browser registered for the try before. For ten minutes nobody else may put another
   * one in its place, because it may be on its way to the ledger. The refusal is OPERATION_PENDING.
   */
  waybill(
    ref: string,
    trip: Pick<TripFacts, "position" | "attempt" | "waybillId" | "carrier" | "giver" | "receiver"> & {
      was?: string;
    },
  ): Promise<OrderFacts>;
  forgetWaybill(
    ref: string,
    trip: Pick<TripFacts, "position" | "attempt"> & { was?: string },
  ): Promise<OrderFacts>;
  report(
    ref: string,
    report: Pick<ReportFacts, "position" | "attempt" | "waybillId" | "box">,
  ): Promise<ReportFacts>;
  /** held: what the address in signs says itself (heldText). An address that this place has already needs none. */
  accept(answer: {
    token: string;
    reply: string;
    signs?: string;
    kept?: string;
    held?: string;
  }): Promise<{ ref: string; seat: MySeat }>;
  /** Only for the company that accepted. It does not run out. */
  open(token: string): Promise<{ ref: string; seat: MySeat }>;
  /** kept: an older order still needs the name. */
  forgetName(): Promise<{ kept: boolean }>;
  /** trips: how many the order has. */
  result(ref: string, result: { digest: string; box: string; trips: number }): Promise<void>;
}
/** What a link's reader may ask, with no company and no cookie. */
export interface PrivateReader {
  invite(token: string): Promise<InviteFacts>;
  full(token: string): Promise<FullFacts>;
  result(token: string): Promise<ResultFacts>;
}

// What the boxes hold. The server never sees any of it open.

export type Named = { address: string; name: string | null };
export type Goods = { name: string; quantity: number; unit: string }[];
export type PagePlace = {
  position: number;
  name: string;
  place: string;
  /** address is the one on the waybills. */
  company: Named | null;
  /** Only for an address made for this order, and only in the full page and in a carrier's. */
  statement?: Statement;
};
export type PageTrip = Pick<Trip, "position" | "attempt" | "live" | "mode"> & {
  from: From;
  /** The plan. Until the lock its two deadlines are offsets from the moment of locking. */
  terms: Terms;
  /** Null until just before the lock. Then the three companies are the addresses in it. */
  waybillId: string | null;
  carrier: Named | null;
  giver: Named | null;
  receiver: Named | null;
};
/** What one invitation opens: this place's part of the order, and no other company's. */
export type SeatPage = {
  v: 1;
  ref: string;
  slot: Slot;
  round: number;
  revision: number;
  /** What the shipper calls whoever it invites. */
  label: string;
  number: string;
  goods: Goods;
  shipper: Named;
  tripCount: number;
  /** The place's own stop and those a trip away from it. */
  places: PagePlace[];
  /** Every try of its trips. */
  trips: PageTrip[];
  /** By "<position>/<attempt>", and only for a try with a waybill. Seeds stand in that carrier's page alone. */
  seeds: { [tried: string]: string };
  reportKeys: { [tried: string]: string };
};
export type FullPage = {
  v: 1;
  ref: string;
  revision: number;
  /** The order's text, byte for byte as its hash in the shipment's id wants it. */
  order: string;
  shipper: Named;
  places: PagePlace[];
  trips: PageTrip[];
};
/** What a company answers to an invitation. company is its usual address, address the one it signs with here. */
export type Reply = {
  v: 1;
  ref: string;
  slot: Slot;
  round: number;
  company: Named;
  address: string;
  /** Null exactly when both addresses are the same. */
  statement: Statement | null;
};
export type ReportBox = { v: 1; text: string; signature: string; note: string };
/** A stop's key for one order, locked with its passkey's answer. seat is the invitation's secret. */
export type KeptBox = { v: 1; seat: string; seed: string; address: string; slot: Slot; round: number };
/** How a kept box travels and stays: JSON of this. credentialId is null for a company made in the browser. */
export type Kept = { credentialId: string | null; mark: string; box: string };
/** What a result link opens. It has no number of the order, no price, no carrier, no address and no time. */
export type ResultPage = {
  v: 1;
  goods: Goods;
  to: { name: string; place: string };
  shipper: string | null;
};
