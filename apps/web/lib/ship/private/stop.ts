// The address that a company makes for one order. A passkey's own answer locks its key, so every signature of it needs a
// new prompt, and no page, server or shipper has the key in between.
import type { Kept } from "@steed/sdk/private-wire";
import type { InvitePreview } from "@steed/sdk/shipment-wire";
import type { Statement } from "@steed/sdk/stop-address";
import type { Signer } from "@steed/sdk/waybill-types";
import type { Seat } from "../types";
import type { Shelf } from "./book";

/**
 * Why a made address did not sign. unable: the device gave no secret answer. away: the passkey is not on this device.
 * other: the answer does not open this order's key. closed: the prompt was closed. words.ts says each of them.
 */
export class StopFault extends Error {
  constructor(readonly kind: "unable" | "away" | "other" | "closed") {
    super(kind);
  }
}
export type Made = { address: string; statement: Statement; kept: Kept };
/**
 * What a company may choose at the place it is invited to. made: an address made for this order, or its usual one. The
 * others say why only the usual one is left. barred: it is a stop of this order already, with an address made for it,
 * and is asked to carry too. plain: there is nothing to choose or to explain. invited.mine says what it has already.
 */
export type Choice = "made" | "wallet" | "shipper" | "carrier" | "barred" | "plain";
export const choiceOf = (_seat: Seat, _invited: InvitePreview, _shelf?: Shelf): Choice => "plain";
/**
 * One prompt. It makes the address, or opens the one this company has in the order already (had), and signs the
 * statement for this place. secret is the invitation's. Nothing is sent and nothing is kept here. Throws StopFault.
 */
export async function makeStop(_asked: {
  seat: Seat;
  ref: string;
  slot: string;
  round: number;
  name: string | null;
  secret: string;
  had: (Pick<Statement, "address"> & { kept: Kept }) | null;
  shelf?: Shelf;
}): Promise<Made> {
  throw new StopFault("unable");
}
/** One prompt: the company signs the same words again, with a passkey that opens it now. Throws StopFault. */
export async function signAgain(
  _seat: Seat,
  _at: { ref: string; slot: string },
  _statement: Statement,
): Promise<Statement> {
  throw new StopFault("unable");
}
/** Signs as the made address. Each method is one prompt. open is one prompt too, and what it gives asks no more. */
export type StopSigner = Signer & { open(): Promise<Signer> };
const opens = (signer: Signer): signer is StopSigner => "open" in signer;
/**
 * The seat as it acts in this order. The same object where the company uses its usual address there. It takes a seat
 * that went through it before, and gives the same object again as long as nothing changed.
 */
export const seatIn = (seat: Seat, _id: string, _shelf?: Shelf): Seat => seat;
/**
 * The signer of one press. However much the press signs, the device is asked once. Every press makes a new one, so no
 * key stays open after it.
 */
export function perPress(signer: Signer): Signer {
  if (!opens(signer)) return signer;
  let opened: Promise<Signer> | undefined;
  const once: StopSigner = {
    ...signer,
    open() {
      opened ??= signer.open();
      return opened;
    },
  };
  return once;
}
/** What signs now. Asked after every check and before the first signature. Throws StopFault. */
export const forPress = async (signer: Signer): Promise<Signer> =>
  opens(signer) ? signer.open() : signer;
