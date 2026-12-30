// What the screens say of signatures before anybody is asked for one, in the same words everywhere.
import type { Seat } from "../../lib/ship/types";

/** A pickup between two companies. */
export const SIGN_APART =
  "Both companies sign the pickup. On two devices, one signs and sends the other a link.";
/** How often a lock asks. A company with a passkey has a C address, and its device asks for each trip by itself. */
export function promptsFor(me: Partial<Pick<Seat, "signer">>, trips: number): string | null {
  if (!me.signer?.address.startsWith("C")) return null;
  return trips === 1 ? "Your device asks once." : `Your device asks once for each trip: ${trips} times.`;
}
