// What is looked at before a key signs for an order with made addresses: whether each of them is the company's that the
// page names, and whether it has the test money to sign with. The shipper asks before a lock, a carrier before a pickup.
import type { Company, Shipment, Trip } from "@steed/sdk/shipment-wire";
import type { Chain, Signer } from "@steed/sdk/waybill-types";
import { shortAddress } from "../board";
import { short } from "./fund";
import { vouch } from "./vouch";
import { beforeLock, beforePickup } from "./words";

export type Ready = { kind: "ok" } | { kind: "unready"; words: readonly [string, string] };
/** Both looks. A test brings its own. */
export type Looks = { vouch: typeof vouch; short: typeof short };
const looks: Looks = { vouch, short };

export const calledOn = ({ name, usual, address }: Company) => name ?? shortAddress(usual ?? address);
/**
 * The places of these trips whose company signs with an address made for the order. Only a stop may have one. A carrier
 * that is said to have one is among them, and does not check: it is paid, so its address has to be its company's own.
 */
export function madeAt({ stops }: Pick<Shipment, "stops">, trips: readonly Trip[]) {
  const places = new Map<string, { slot: string; company: Company }>();
  for (const { position, carrier, giver, receiver } of trips) {
    if (carrier?.usual !== undefined)
      places.set(`carrier ${position}`, { slot: `carrier:${position}`, company: carrier });
    for (const [at, company] of [
      [position - 1, giver],
      [position, receiver],
    ] as const) {
      if (!company) continue;
      const stop = stops.find((s) => s.position === at)?.company;
      const both = stop?.address === company.address ? [company, stop] : [company];
      const made = both.find(({ usual }) => usual !== undefined);
      if (!made) continue;
      // A page can show the name from either of the two, so each is held to what the company signed.
      for (const one of both) {
        const said = one.usual === undefined ? { ...made, name: one.name ?? made.name } : one;
        places.set(`${at} ${JSON.stringify(said)}`, { slot: `stop:${at}`, company: said });
      }
    }
  }
  return [...places.values()];
}

async function look(
  ref: string,
  places: ReturnType<typeof madeAt>,
  words: typeof beforeLock | typeof beforePickup,
  { vouch, short }: Looks,
  payer?: Parameters<typeof short>[1],
): Promise<Ready> {
  const [first] = places;
  if (!first) return { kind: "ok" };
  const unready = (kind: "bad" | "again" | "silent" | "money", company: Company): Ready => ({
    kind: "unready",
    words: words[kind](calledOn(company)),
  });
  let left: string[];
  try {
    const vouched = await vouch(ref, places);
    if (vouched.kind !== "ok") return unready(vouched.kind, vouched.company);
    left = await short(
      places.map(({ company }) => company.address),
      payer,
    );
  } catch {
    return unready("silent", first.company);
  }
  const poor = places.find(({ company }) => left.includes(company.address));
  return poor ? unready("money", poor.company) : { kind: "ok" };
}
/** Before the shipper locks these trips. payer gives an address that nobody else has paid for what it needs. */
export const readyToLock = (
  trips: readonly Trip[],
  shipment: Pick<Shipment, "id" | "stops">,
  payer?: { signer: Signer; chain: Pick<Chain, "createAccounts"> },
  by = looks,
) => look(shipment.id, madeAt(shipment, trips), beforeLock, by, payer);
/** Before a carrier signs for a box. trip has the two companies as the ledger's waybill has them. */
export const readyToPickUp = (trip: Trip, shipment: Pick<Shipment, "id" | "stops">, by = looks) =>
  look(shipment.id, madeAt(shipment, [trip]), beforePickup, by);
