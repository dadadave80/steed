import { ShipFault } from "./types";

export const OTHER_SHIPMENT = "This answer was about another shipment. Nothing is shown.";

/**
 * The answer, if it is about the shipment that was asked for. This browser's own keys are found by a shipment's id, so
 * an answer never gets to choose that id.
 */
export function about<T extends { id: string }>(id: string, shipment: T): T {
  if (shipment.id !== id) throw new ShipFault(409, "OTHER_SHIPMENT", OTHER_SHIPMENT, true);
  return shipment;
}
