// Typed samples of private orders, until the pretend world can make one. Only tests read them.
import type { Shipment, Trip } from "@steed/sdk/shipment-wire";
import { SHIPMENT, START, TRIPS } from "../../lib/ship/sample";

export const REF = `p${"4c".repeat(16)}`;
const hex = (byte: string) => byte.repeat(32);
export const PRIVATE_TEXT = JSON.stringify({
  v: 1,
  number: "204",
  goods: SHIPMENT.goods,
  deliverTo: "Harbor Street Clinic, North point",
  needBy: "2027-01-15T09:00:00Z",
  note: "Keep between 2 and 8 °C.",
  stops: SHIPMENT.stops.map(({ name, place }) => ({ name, place })),
});

/** A private order as its shipper's browser sees it, before anything is locked. */
export const PLANNED: Shipment = {
  ...SHIPMENT,
  id: REF,
  privacy: "open",
  orderFile: PRIVATE_TEXT,
  key: hex("4b"),
  ledger: { stale: false, reason: null, ledger: 100, at: START },
};
const lock = (trip: Trip, n: number): Trip => ({
  ...trip,
  status: "open",
  waybillId: TRIPS[n]?.waybillId ?? null,
  terms: {
    ...trip.terms,
    pickupBy: START + trip.terms.pickupBy,
    deliverBy: START + trip.terms.deliverBy,
  },
});
/** The same order with every trip locked and no box picked up. */
export const LOCKED: Shipment = {
  ...PLANNED,
  shipmentId: hex("5d"),
  trips: PLANNED.trips.map(lock),
};
/** The same order delivered and proven. */
export const ARRIVED: Shipment = {
  ...LOCKED,
  trips: LOCKED.trips.map((trip) => ({
    ...trip,
    status: "cold",
    pickedAt: START + trip.position * 100,
    deliveredAt: START + trip.position * 100 + 60,
    closedAt: START + trip.position * 100 + 90,
  })),
};
const unnamed = (company: Trip["carrier"]) => company && { address: company.address, name: null };
/** What a browser that cannot open the order is given: the trips of the ledger and nothing of the words. */
export function closed(shipment: Shipment, role: Shipment["role"] = shipment.role): Shipment {
  const { orderFile: _, key: __, invites: ___, log: ____, ...rest } = shipment;
  return {
    ...rest,
    privacy: "closed",
    role,
    shipmentId: null,
    number: "",
    goods: [],
    stops: [],
    reports: [],
    shipper: { address: shipment.shipper.address, name: null },
    trips: shipment.trips.map((trip) => ({
      ...trip,
      carrier: unnamed(trip.carrier),
      giver: unnamed(trip.giver),
      receiver: unnamed(trip.receiver),
    })),
  };
}
