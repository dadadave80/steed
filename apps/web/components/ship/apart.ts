// What the screens say of signatures before anybody is asked for one, in the same words everywhere.
import type { Trip } from "@steed/sdk/shipment-wire";
import type { Asking } from "../../lib/ship/asking";
import { carrierName, lockedNow } from "../../lib/ship/board";
import type { Seat } from "../../lib/ship/types";
import { xlm } from "../../lib/ship/words";

/** A pickup between two companies. */
export const SIGN_APART =
  "Both companies sign the pickup. On two devices, one signs and sends the other a link.";
/** How often a lock asks. A company with a passkey has a C address, and its device asks for each trip by itself. */
export function promptsFor(me: Partial<Pick<Seat, "signer">>, trips: number): string | null {
  if (!me.signer?.address.startsWith("C")) return null;
  return trips === 1 ? "Your device asks once." : `Your device asks once for each trip: ${trips} times.`;
}
/**
 * What a passkey's own prompt leaves out, said on the page before it opens: how much goes to whom. signers are the
 * addresses that sign on this device. A key that this browser made asks nothing, so it needs no such line.
 */
export function amountsFor(
  signers: readonly (string | undefined)[],
  pays: readonly { stroops: bigint; to: string }[],
): string {
  if (!pays.length || !signers.some((address) => address?.startsWith("C"))) return "";
  const each = pays.map(({ stroops, to }) => `${xlm(stroops)} XLM for ${to}`);
  const all =
    each.length < 3 ? each.join(" and ") : `${each.slice(0, -1).join(", ")} and ${each.at(-1)}`;
  return `Your device does not show the amount. It is here: ${all}.`;
}

/** The call that the person is asked to sign, with the carrier and the money. trips: the ones the page shows. */
function signs(act: NonNullable<Asking["act"]>, trips: readonly Trip[]): string {
  const trip = trips.find((t) =>
    act.kind === "open"
      ? t.live && t.carrier?.address === act.terms.carrier && !["moving", "delivered"].includes(t.status)
      : t.waybillId === act.id,
  );
  if (act.kind === "open") {
    const { pickup_fee, delivery_fee, bonus } = act.terms;
    const money = xlm(pickup_fee + delivery_fee + bonus);
    return `lock ${money} XLM for ${trip ? carrierName(trip) : "the carrier"}`;
  }
  if (!trip) return "sign this step";
  const pays = (stroops: string) => `${carrierName(trip)} gets ${xlm(BigInt(stroops))} XLM`;
  if (act.kind === "pickup") return `sign the pickup. ${pays(trip.terms.pickupFee)}`;
  if (act.kind === "deliver") return `sign for the box. ${pays(trip.terms.deliveryFee)}`;
  if (act.kind === "refund") return `send ${xlm(lockedNow(trip))} XLM back to the shipper`;
  return "file the proof";
}
/** What a press of the person's own company waits for. null: nobody has been asked yet. */
export function askedWords(asking: Asking | null, trips: readonly Trip[]): string {
  if (!asking) return "Reading the ledger. Nobody is asked yet.";
  const { step, act } = asking;
  // Anybody may file a proof or send money back, so nobody's key is asked for it.
  if (step === "fee")
    return act?.kind === "prove" || act?.kind === "refund"
      ? "Getting the network fee ready."
      : "Getting the network fee ready. You will be asked after it.";
  if (step === "signed") return "Checking what you signed.";
  if (step === "sent") return "Waiting for the next Stellar ledger. About 5 seconds.";
  const what = act ? signs(act, trips) : "sign your report";
  return `${step === "device" ? "Your device" : "Your wallet"} asks now: ${what}.`;
}
/** own: the person's own company signs. at: what it waits for now. */
export function waitWords(now: {
  own: boolean;
  at: Asking | null;
  slow: boolean;
  meanwhile?: string;
  trips: readonly Trip[];
}): string {
  const { own, at, slow, meanwhile, trips } = now;
  if (slow) return "This ledger is slow. You can close the tab. The shipment is saved.";
  if (!(own && at) && meanwhile !== undefined) return meanwhile;
  return askedWords(own ? at : { step: "sent", act: null }, trips);
}
