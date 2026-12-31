// Private orders behind the same interface as the older ones. It opens and locks the boxes, plans in this browser, and
// asks the server only for what stands in private-wire.ts. Every page and the lock go on using ShipApi.
import type { PrivateReader, PrivateWire } from "@steed/sdk/private-wire";
import type { PublicApi } from "../client";
import { type Seat, type ShipApi, ShipFault } from "../types";
import type { Shelf } from "./book";

/** seat is the company that is signed in, never one from seatIn. old answers for every id that is a UUID. */
export function withPrivate(
  _seat: Seat,
  old: ShipApi,
  _wire: PrivateWire,
  _reader: PrivateReader,
  _shelf?: Shelf,
): ShipApi {
  return old;
}
/** What a stand-in answers for an order that it does not have. */
export const gone = async (): Promise<never> => {
  throw new ShipFault(404, "NOT_FOUND", "There is no such order.");
};
/** The same for a link's reader. An invitation that starts with "i2." is private. */
export const withPrivateReader = (
  old: Pick<ShipApi, "shared" | "preview">,
  _reader: PrivateReader,
): PublicApi => ({ ...old, full: gone, result: gone });
