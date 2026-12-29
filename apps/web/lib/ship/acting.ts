// Which company acts now. One browser can hold the demo's companies and a wallet's own company, and every screen,
// link, reload and tab must show the same one. This is the one place that decides it.
import { SEATS } from "./sample";
import { change, type Store, stored } from "./store";
import type { Seat } from "./types";

type Named = { n: number; name: string };
/** A company of the demo: this browser made it, and it has its name from the sample. Any other is a person's own. */
export const isDemo = (seat: Named) => SEATS.some((s) => s.n === seat.n && s.name === seat.name);

/**
 * The company that acts, among the ones this browser can act as. asked: the seat in the address, which wins. kept: the
 * remembered seat. With neither, a person's own company comes before the demo's shipper. It chooses who is shown and
 * nothing else: every press still checks the role of the key that signs it.
 */
export function whoActs<S extends Named>(
  seats: readonly S[],
  asked: number,
  kept: number | null,
): S | null {
  const at = (n: number | null) => seats.find((s) => s.n === n);
  return at(asked) ?? at(kept) ?? seats.find((s) => !isDemo(s)) ?? at(1) ?? seats[0] ?? null;
}

/** Remembers the acting seat for every screen and tab. null forgets it. A browser that keeps nothing is left alone. */
export function keepActing(n: Seat["n"] | null, wallet?: Store["wallet"]) {
  const now = stored();
  if (now.acting === n && (wallet === undefined || now.wallet?.address === wallet?.address)) return;
  try {
    change((store) => {
      store.acting = n;
      if (wallet !== undefined) store.wallet = wallet;
    });
  } catch {}
}
/** Keeps what the server said of the wallet in seat 9: its address and name, or that none is signed in. */
export function keepWallet(wallet: Store["wallet"]) {
  const now = stored().wallet;
  if (now?.address === wallet?.address && now?.name === wallet?.name) return;
  try {
    change((store) => {
      store.wallet = wallet;
    });
  } catch {}
}

/** The seat the address asks for, or 0. */
export const askedSeat = (search: string) => Number(new URLSearchParams(search).get("seat")) || 0;
/** The acting company of a page that has just loaded. A seat in the address becomes the remembered one. */
export function actingNow<S extends Named>(seats: readonly S[], asked: number): S | null {
  const me = whoActs(seats, asked, stored().acting);
  if (me && me.n === asked) keepActing(me.n as Seat["n"]);
  return me;
}

/** The screen a company starts on: the demo's shipper and any own company on the board, a carrier on its work, a stop on its arrivals. */
export const screenOf = (seat: Named) =>
  !isDemo(seat) || seat.n === 1 ? "/board" : seat.n >= 5 && seat.n <= 8 ? "/arrivals" : "/work";

/** The companies a page can name from this browser's store alone, with nothing asked of the server. */
export function heldSeats({ companies, wallet }: Pick<Store, "companies" | "wallet">): Named[] {
  const made = companies
    .map((c) => ({ n: c.seat, name: SEATS[c.seat - 1]?.name ?? "" }))
    .filter((s) => !(wallet && s.n === 9))
    .sort((a, b) => a.n - b.n);
  const short = wallet && `${wallet.address.slice(0, 4)}…${wallet.address.slice(-4)}`;
  return wallet ? [...made, { n: 9, name: wallet.name ?? (short as string) }] : made;
}

/**
 * The way back from a page that has nothing to show: the acting company's own list. With no company in this browser
 * it is the carrier's list, which says how a trip gets there.
 */
export function wayBack(): [string, string] {
  const me = whoActs(heldSeats(stored()), 0, stored().acting);
  const to = me ? screenOf(me) : "/work";
  return [`Go to your ${to.slice(1)}`, to];
}
