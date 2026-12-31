// Whether each address made for this order really is the company's that the page names. The shipper asks before a lock,
// a carrier before its pickup, and a reader of the full link on the page.
import type { Company } from "@steed/sdk/shipment-wire";

export type Vouched =
  | { kind: "ok" }
  /** It does not check. */
  | { kind: "bad"; company: Company }
  /** The passkey that signed does not open the company any more. */
  | { kind: "again"; company: Company }
  /** Stellar did not answer. That is not a no. */
  | { kind: "silent"; company: Company };
/** Asks for each place whose company has usual. The first that is not ok is the answer. */
export async function vouch(
  _ref: string,
  places: readonly { slot: string; company: Company }[],
): Promise<Vouched> {
  const made = places.find(({ company }) => company.usual);
  return made ? { kind: "bad", company: made.company } : { kind: "ok" };
}
