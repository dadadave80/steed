import type { Shipment } from "@steed/sdk/shipment-wire";
import { ShipFault } from "./types";

const OTHER_SHIPMENT = "This answer was about another shipment. Nothing is shown.";

/**
 * The answer, if it is about the shipment that was asked for. This browser's own keys are found by a shipment's id, so
 * an answer never gets to choose that id.
 */
export function about<T extends { id: string }>(id: string, shipment: T): T {
  if (shipment.id !== id) throw new ShipFault(409, "OTHER_SHIPMENT", OTHER_SHIPMENT, true);
  return shipment;
}
/**
 * The shipment as the ledger that the server has just read has it. The server notes a trip's own time only when the
 * trip changed, so a page that counts seconds from it would stand still.
 */
export function asOf(shipment: Shipment): Shipment {
  const { at, stale } = shipment.ledger;
  if (stale || at === null) return shipment;
  const trips = shipment.trips.map((t) =>
    t.seenAt !== null && t.seenAt < at ? { ...t, seenAt: at } : t,
  );
  return { ...shipment, trips };
}
