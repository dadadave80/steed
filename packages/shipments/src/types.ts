import type { Actor } from "@steed/db";
import type { Connection } from "@steed/db/connection";
import type { vault } from "@steed/db/private";
import type { Mode, Terms, Trip } from "@steed/sdk/shipment-wire";
import type { rpc } from "@stellar/stellar-sdk";

/** Set by the API's session check, which runs before every private route. */
export type ActorEnv = { Variables: { actor: Actor } };

/** The two reads shipments make. A company's own wallet sends every transaction. */
export type LedgerSource = Pick<rpc.Server, "getHealth" | "getLedgerEntries">;
export type ShipmentOptions = {
  /** The same database as v1's store. */
  sqlitePath?: string;
  postgresUrl?: string;
  /** v1's master key. The scope goes into the working key, so it is not v1's working key. */
  encryptionKey: Uint8Array;
  epoch: string;
  /** Stellar's RPC address. */
  rpc: string | LedgerSource;
  contract?: string;
  clock?: () => number;
  /**
   * Whether a stop may answer with an address that was made for one order. Off as long as no page offers it. The server
   * takes such an address without a signature of its key, so with this on a stop can name anybody's: it learns who is in
   * the order, and it can keep a company out. Ask for that signature before this is turned on.
   */
  madeAddresses?: boolean;
};

export type LedgerState = Exclude<Trip["status"], "planned" | "waiting">;
/** Who hands the box over: the stop before, the last carrier that had it, or the shipper. */
export type GiverKind = "stop" | "carrier" | "shipper";
/** What a trip's sealed column holds. locked and logger are copied from the ledger. */
export type TripBox = { plan: Terms; mode: Mode; from: GiverKind; locked?: Terms; logger?: string };
export type OrderBox = { file: string; stops: { name: string; place: string }[] };
/** An order file's exact shape. */
export type Order = {
  v: 1;
  number: string;
  goods: { name: string; quantity: number; unit: string }[];
  deliverTo: string;
  needBy: string;
  note: string;
};

export type TripRow = {
  id: string;
  position: number;
  attempt: number;
  live: boolean;
  carrier: string | null;
  giver: string | null;
  receiver: string | null;
  box: TripBox;
  waybillId: string | null;
  state: LedgerState | null;
  pickedAt: number | null;
  deliveredAt: number | null;
  closedAt: number | null;
  root: string | null;
  seenLedger: number | null;
  seenAt: number | null;
};
/** A shipment with the trips the asking company may see. */
export type ShipmentRow = {
  id: string;
  shipper: string;
  shipmentId: string | null;
  readDigest: string | null;
  key: string | null;
  order: OrderBox;
  revision: number;
  sequence: number;
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
  trips: TripRow[];
};
export type InviteRow = {
  shipmentId: string;
  slot: string;
  label: string;
  expiresAt: number;
  acceptedBy: string | null;
};

/** What every query here needs. scope keeps two deployments in one database apart. */
export type Context = {
  db: Connection;
  scope: string;
  vault: ReturnType<typeof vault>;
  now: () => number;
};
