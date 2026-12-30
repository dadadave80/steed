// SPDX-License-Identifier: Apache-2.0
// The JSON the Steed server and the web app exchange. Type only, so the app never imports the server.
// Money is stroops as a decimal string. Times are Unix seconds.

/** How a trip travels. */
export type Mode = "boat" | "truck" | "drone" | "other";
export type ShipError = { error: { code: string; message: string; retryable: boolean } };

export type Terms = {
  pickupFee: string;
  deliveryFee: string;
  bonus: string;
  // Until the lock these two are offsets from the moment of locking.
  pickupBy: number;
  deliverBy: number;
  proveSecs: number;
};
export type Draft = {
  orderFile: string;
  stops: { name: string; place: string }[];
  trips: (Terms & { mode: Mode })[];
};
export type Company = { address: string; name: string | null };

export type Trip = {
  position: number;
  attempt: number;
  live: boolean;
  mode: Mode;
  carrier: Company | null;
  giver: Company | null;
  receiver: Company | null;
  /** The locked terms once there are any. */
  terms: Terms;
  /** Only when the locked terms differ from the plan. */
  planned?: Terms;
  logger: string | null;
  waybillId: string | null;
  // The contract's own words. On screen cold and warm read as the seal brief says.
  status: "planned" | "waiting" | "open" | "moving" | "delivered" | "cold" | "warm" | "refunded";
  pickedAt: number | null;
  deliveredAt: number | null;
  closedAt: number | null;
  root: string | null;
  hashes: { opened?: string; pickup?: string; delivery?: string; proof?: string; refund?: string };
  seenLedger: number | null;
  seenAt: number | null;
};
export type Report = {
  id: string;
  waybillId: string;
  signer: Company;
  text: string;
  signature: string;
  note: string;
  createdAt: number;
};
/** at: close time of that ledger. */
export type Ledger = {
  stale: boolean;
  reason: "busy" | "down" | null;
  ledger: number | null;
  at: number | null;
};

export type Shipment = {
  id: string;
  shipmentId: string | null;
  /** The company this answer was made for. */
  me: string;
  role: "shipper" | "member";
  revision: number;
  number: string;
  goods: { name: string; quantity: number; unit: string }[];
  shipper: Company;
  tripCount: number;
  /** A member gets its own trips' stops. */
  stops: { position: number; name: string; place: string; company: Company | null }[];
  trips: Trip[];
  reports: Report[];
  ledger: Ledger;
  // The next four are for the shipper only.
  orderFile?: string;
  key?: string;
  invites?: { slot: string; label: string; expiresAt: number; acceptedBy: Company | null }[];
  log?: { sequence: number; at: number; actor: string; kind: string; position: number | null }[];
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
};
export type Summary = Pick<
  Shipment,
  "id" | "number" | "role" | "shipper" | "tripCount" | "trips" | "updatedAt"
>;
export type SharedShipment = Pick<
  Shipment,
  "shipmentId" | "number" | "goods" | "shipper" | "stops" | "trips" | "reports" | "ledger"
> & { orderFile: string };
export type InvitePreview = {
  shipper: Company;
  label: string;
  role: "carrier" | "stop";
  position: number;
  tripCount: number;
  from: { name: string; place: string } | null;
  to: { name: string; place: string } | null;
  /** Carriers only. */
  terms: Terms | null;
  /** Carriers only. Whether the shipper itself signs at the end of the trip. Null while nobody has that stop. */
  shipperSigns?: boolean | null;
  expiresAt: number;
};
