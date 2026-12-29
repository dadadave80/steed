/** Where a waybill sits in a shipment, for its receipt. */
export type Place = { trip: number; of: number; order: string; href: string };

// Filled by the shipment page once it has checked a trip. Kept in this page's memory only, because href holds the
// shipment's key. A receipt opened on its own knows nothing of a shipment.
const places = new Map<string, Place>();
export const putPlace = (waybillId: string, place: Place) => void places.set(waybillId, place);
export const placeOf = (waybillId: string) => places.get(waybillId) ?? null;
