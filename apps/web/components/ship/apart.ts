// What the screens say of signatures before anybody is asked for one, in the same words everywhere.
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
