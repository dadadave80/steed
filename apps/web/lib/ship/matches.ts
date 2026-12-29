// What must hold before the shipper's key signs. The Steed server is an index: its answers are compared here with the
// page and with the ledger, and they never decide who is paid, how much, or for which trip.
import { rawDigest } from "@steed/schema";
import { loggerSeed, orderHash, shipmentId, tripNonce } from "@steed/sdk/shipment";
import type { Shipment, Trip } from "@steed/sdk/shipment-wire";
import { waybillId } from "@steed/sdk/waybill";
import type { Waybill, WaybillTerms } from "@steed/sdk/waybill-types";
import { Keypair } from "@stellar/stellar-sdk";
import { liveTrips } from "./board";

/** A simulated logger's public key, from its seed. */
export const loggerKey = (seed: string) =>
  Array.from(Keypair.fromRawEd25519Seed(rawDigest(seed)).rawPublicKey(), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");

/** Everything a lock's signature depends on, as one text. positions: the trips that matter. */
function planText(shipment: Shipment, positions?: readonly number[]) {
  const trips = liveTrips(shipment.trips)
    .filter((t) => !positions || positions.includes(t.position))
    .sort((a, b) => a.position - b.position);
  return JSON.stringify([
    shipment.id,
    shipment.orderFile,
    shipment.shipper.address,
    shipment.stops.map((s) => [s.position, s.name, s.place, s.company?.address]),
    trips.map(({ position, attempt, mode, carrier, giver, receiver, terms }) => [
      position,
      attempt,
      mode,
      carrier?.address,
      giver?.address,
      receiver?.address,
      terms.pickupFee,
      terms.deliveryFee,
      terms.bonus,
      terms.pickupBy,
      terms.deliverBy,
      terms.proveSecs,
    ]),
  ]);
}
/** Whether two answers hold the same order, companies, stops, prices and time limits. */
export const samePlan = (a: Shipment, b: Shipment, positions?: readonly number[]) =>
  planText(a, positions) === planText(b, positions);

/** The shipment's id, worked out here from what the shipper sees. Null while the order or an end stop is missing. */
export function sealedId(shipment: Shipment, key: string): string | null {
  const [origin, destination] = [shipment.stops[0]?.company, shipment.stops.at(-1)?.company];
  if (!shipment.orderFile || !origin || !destination) return null;
  return shipmentId({
    key,
    sponsor: shipment.shipper.address,
    origin: origin.address,
    destination: destination.address,
    orderHash: orderHash(new TextEncoder().encode(shipment.orderFile)),
  });
}

/** Whether these waybill terms pay the same companies the same amounts as this trip. */
export const sameDeal = (
  terms: WaybillTerms,
  shipper: string,
  { carrier, giver, receiver, terms: t }: Trip,
) =>
  terms.sponsor === shipper &&
  terms.carrier === carrier?.address &&
  terms.giver === giver?.address &&
  terms.receiver === receiver?.address &&
  terms.pickup_fee === BigInt(t.pickupFee) &&
  terms.delivery_fee === BigInt(t.deliveryFee) &&
  terms.bonus === BigInt(t.bonus) &&
  terms.prove_secs === t.proveSecs;

/**
 * Whether a waybill read from the ledger is the trip on the page. signer is who is about to sign. held is what this
 * browser keeps for the shipment, if anything: then the nonce and the logger must be this trip's too.
 */
export function isThisTrip(
  w: Waybill,
  shipment: Shipment,
  trip: Trip,
  signer: string,
  held?: { key: string; box: string },
): boolean {
  try {
    const { terms } = w;
    const shipper = shipment.role === "shipper";
    const nonce = () => {
      if (!held) return true;
      // A member's view lacks the order and most stops, so only the shipper can work the id out again.
      const id = shipper ? sealedId(shipment, held.key) : shipment.shipmentId;
      return (
        !!id &&
        id === shipment.shipmentId &&
        terms.nonce === tripNonce(held.key, id, trip.position, trip.attempt) &&
        terms.logger === loggerKey(loggerSeed(held.box, trip.position, trip.attempt))
      );
    };
    return (
      w.id === trip.waybillId &&
      waybillId(terms) === w.id &&
      // After a deadline anyone may send the money back, and the contract pays only the shipper.
      (!shipper || signer === terms.sponsor) &&
      sameDeal(terms, shipment.shipper.address, trip) &&
      Number(terms.pickup_by) === trip.terms.pickupBy &&
      Number(terms.deliver_by) === trip.terms.deliverBy &&
      nonce()
    );
  } catch {
    // A field that cannot be read does not match.
    return false;
  }
}
