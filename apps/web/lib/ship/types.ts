// The names every shipment screen shares.
import type { Money } from "@steed/sdk/shipment";
import type {
  Company,
  Draft,
  InvitePreview,
  Ledger,
  Report,
  SharedShipment,
  Shipment,
  Summary,
  Terms,
  Trip,
} from "@steed/sdk/shipment-wire";
import type { Answer, Signer } from "@steed/sdk/waybill-types";

/** One method for each route of the Steed server. Each one acts as one company. */
export interface ShipApi {
  company(): Promise<Company>;
  nameCompany(name: string): Promise<Company>;
  list(before?: string): Promise<{ shipments: Summary[]; next: string | null; ledger: Ledger }>;
  /** key is the request's Idempotency-Key: the same key and draft give the same shipment. */
  create(draft: Draft, key: string): Promise<Shipment>;
  get(id: string): Promise<Shipment>;
  savePlan(id: string, revision: number, draft: Draft): Promise<Shipment>;
  remove(id: string): Promise<void>;
  /** slot is carrier:1 to carrier:6 or stop:0 to stop:6. */
  invite(
    id: string,
    invites: { slot: string; label: string }[],
  ): Promise<{ slot: string; token: string; expiresAt: number }[]>;
  removeInvite(id: string, slot: string): Promise<Shipment>;
  /** as "made": the company makes an address for this one order and signs with it there. */
  accept(token: string, as?: "made" | "usual"): Promise<{ id: string }>;
  seal(id: string, key: string, shipmentId: string): Promise<Shipment>;
  link(id: string, position: number, attempt: number, waybillId: string): Promise<Shipment>;
  saveTrip(
    id: string,
    position: number,
    plan: { attempt: number; terms: Terms; newCarrier: boolean; giver: "stop" | "carrier" | "shipper" },
  ): Promise<Shipment>;
  report(id: string, report: { text: string; signature: string; note: string }): Promise<Report>;
  /** Private orders only. A stop signs again, with one prompt, that the address made for the order is its own. */
  vouchAgain?(id: string): Promise<void>;
  /** Private orders only. Writes the result page and gives the part of its link after the "#". */
  shareResult?(id: string): Promise<string>;
  shared(shipmentId: string, readToken: string): Promise<SharedShipment>;
  preview(token: string): Promise<InvitePreview>;
}
/** What a ShipApi throws when the server answers with an error. code is one of v1's error codes. */
export class ShipFault extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly retryable = false,
  ) {
    super(message);
  }
}

/** A company this browser can act as. Seats 1 to 8 are companies the browser made. Seat 9 is a connected wallet. */
export type Seat = {
  n: 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9;
  name: string;
  short: string;
  what: string;
  signer: Signer;
  /** The company as it is outside this order. Only where signer has an address made for the order. */
  usual?: Seat;
};
export type Press =
  | "lock"
  | "pickup"
  | "openBox"
  | "deliver"
  | "changeAnswer"
  | "swapReadings"
  | "prove"
  | "refund"
  | "withdraw";
export type Play = {
  shipment: Shipment;
  me: Seat;
  money: Money;
  next: { press: Press; position: number; seat: Seat["n"] } | null;
  busy: Press | null;
  /** What the last press did, in words. */
  done: string | null;
  press(p: Press, position: number): Promise<Answer<null>>;
};
export { usePlay } from "./play";

export type SlipProps = {
  who: string;
  action: string;
  small: string;
  done: string | null;
  /** done says why the press did not do it, so it gets no check mark. */
  wrong?: boolean;
  busy: boolean;
  onPress(): void;
};
export type StripMapProps = {
  stops: Shipment["stops"];
  trips: Trip[];
  box: { with: string; since: number } | null;
  /** The last closed ledger's time. */
  now: number;
  /** The shipment's own count, because a member gets only its own trips' stops. */
  tripCount?: number;
};

/** Local storage has this one key. Only store.ts reads or writes it. */
export const STORE_KEY = "steed.ship.1";
/** One raw reading of the simulated logger. opened: the box's seal was open. It never leaves the browser. */
export type Reading = { at: number; centi: number; opened: boolean };
export type Stored = {
  companies: { seat: Seat["n"]; secret: string }[];
  shipments: { [id: string]: { key: string; box: string; order: string } };
  runs: {
    [waybillId: string]: {
      readings: Reading[];
      salt: string;
      refusals: { press: "changeAnswer" | "swapReadings"; hash: string }[];
    };
  };
};
