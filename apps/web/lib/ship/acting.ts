// Which company acts now. One browser can hold the demo's companies and a wallet's own company, and every screen,
// link, reload and tab must show the same one. This is the one place that decides it.
import { SEATS } from "./sample";
import { change, knowPasskeys, type Store, stored } from "./store";
import { type Seat, ShipFault, STORE_KEY } from "./types";

type Named = { n: number; name: string };
/** A company of the demo: this browser made it, and it has its name from the sample. Any other is a person's own. */
export const isDemo = (seat: Named) => SEATS.some((s) => s.n === seat.n && s.name === seat.name);

/** Seat 9 is the wallet's. A company this browser made for seat 9 is always among its seats, so only a wallet can be missing from it. */
const WALLET = 9;
/**
 * The company that acts, among the ones this browser can act as. asked: the seat in the address, which wins. kept: the
 * remembered seat. With neither, a person's own company comes before the demo's shipper. A wallet that acted last, or
 * that the address asks for, and that is not signed in now leaves nobody: it never turns into a company of the demo by
 * itself. It chooses who is shown and nothing else: every press still checks the role of the key that signs it.
 */
export function whoActs<S extends Named>(
  seats: readonly S[],
  asked: number,
  kept: number | null,
): S | null {
  const at = (n: number | null) => seats.find((s) => s.n === n);
  if ((asked === WALLET || kept === WALLET) && !at(WALLET)) return at(asked) ?? null;
  return at(asked) ?? at(kept) ?? seats.find((s) => !isDemo(s)) ?? at(1) ?? seats[0] ?? null;
}
/** What a screen is told when the wallet that acted last is not signed in any more. */
export const SIGN_IN_ENDED = "SIGN_IN_ENDED";
/**
 * Why nobody acts on a page that has just loaded. fault: why Steed could not say who is signed in. asked: the seat in
 * the address. With no fault, a wallet that acted last has lost its sign-in. A wallet's seat that only the address asks
 * for is not signed in, and this browser cannot say whether it ever was. undefined: nobody ever signed in here.
 */
export function whyNobody(fault?: unknown, asked = 0): unknown {
  if (fault !== undefined && fault !== null) return fault;
  if (stored().acting === WALLET)
    return new ShipFault(401, SIGN_IN_ENDED, "Your sign-in ran out after an hour.");
  if (asked === WALLET) return new ShipFault(401, SIGN_IN_ENDED, "Your wallet is not signed in.");
  return undefined;
}

/**
 * Whoever tells the company's name does not know its passkey, nor what has still to be read about it. So what this
 * browser has for the same company stays. unread: null takes it away.
 */
const withKnown = (now: Store["wallet"], given: Store["wallet"]): Store["wallet"] => {
  if (!given) return null;
  const known = now?.address === given.address ? now : null;
  const { address, name, passkey = known?.passkey, unread = known?.unread } = given;
  return { address, name, ...(passkey && { passkey }), ...(unread && { unread }) };
};
const sameWallet = (a: Store["wallet"], b: Store["wallet"]) =>
  a?.address === b?.address &&
  a?.name === b?.name &&
  a?.passkey?.credentialId === b?.passkey?.credentialId &&
  a?.passkey?.publicKey === b?.passkey?.publicKey &&
  a?.passkey?.ruleId === b?.passkey?.ruleId &&
  a?.unread?.shared === b?.unread?.shared &&
  a?.unread?.late === b?.unread?.late;
/**
 * Remembers the acting seat for every screen and tab. null forgets it. A browser that keeps nothing is left alone.
 * wallet: the wallet that signed in, or null when none is. A name of null is a name not known yet, so the name this
 * browser has for the same wallet stays until Steed says another.
 */
export function keepActing(n: Seat["n"] | null, given?: Store["wallet"]) {
  const now = stored();
  const known = given && given.name === null && now.wallet?.address === given.address;
  const wallet =
    given && withKnown(now.wallet, known ? { ...given, name: now.wallet?.name ?? null } : given);
  if (now.acting === n && (wallet === undefined || sameWallet(now.wallet, wallet))) return;
  try {
    change((store) => {
      store.acting = n;
      if (wallet !== undefined) store.wallet = wallet;
    });
  } catch {}
}
/** Keeps what the server said of the wallet in seat 9: its address and name, or that none is signed in. */
export function keepWallet(given: Store["wallet"]) {
  const now = stored().wallet;
  const wallet = withKnown(now, given);
  if (sameWallet(now, wallet)) return;
  try {
    change((store) => {
      store.wallet = wallet;
    });
  } catch {}
}

/** Continue was pressed under what the last sign-in said of the company. Nothing else marks it as read. */
export function keepRead() {
  const { wallet } = stored();
  if (wallet?.unread) keepWallet({ ...wallet, unread: null });
}

/**
 * The person called these passkeys of the company theirs, so the warning about them is read. Test money that is late has
 * still to be read.
 */
export function keepKnown(address: string, passkeys: string[]) {
  knowPasskeys(address, passkeys);
  const { wallet } = stored();
  if (wallet?.address !== address || !wallet.unread) return;
  keepWallet({ ...wallet, unread: wallet.unread.late ? { shared: false, late: true } : null });
}

/**
 * What a sign-in that did not work leaves. Only a refusal by Steed, a 401 or a 403, takes the wallet out of its seat
 * and forgets who acted. Silence, a busy server or a closed wallet refuse nothing, so they change nothing.
 */
export function afterSignIn(error: unknown) {
  if (error instanceof ShipFault && (error.status === 401 || error.status === 403))
    keepActing(null, null);
}

const hearers = new Set<() => void>();
let turn = 0;
/**
 * Goes up when the dialog closes signed in, and after a sign-out. The pages that show a company drop it at once and open
 * the one that is signed in now (turn.ts).
 */
export const signInTurn = {
  now: () => turn,
  /** Answers the way to stop. */
  watch(heard: () => void) {
    hearers.add(heard);
    return () => void hearers.delete(heard);
  },
};
export function pageSignedIn() {
  turn++;
  for (const heard of [...hearers]) heard();
}

type Elsewhere = Pick<StorageEvent, "key" | "oldValue" | "newValue">;
const storeOf = (text: string | null): Partial<Store> => {
  try {
    return JSON.parse(text ?? "null") ?? {};
  } catch {
    return {};
  }
};
const whoIn = (text: string | null) => storeOf(text).wallet?.address ?? null;
/** Whether another tab of this browser signed a company in or out. Its pages are no page's here, so they drop it too. */
export const signedElsewhere = ({ key, oldValue, newValue }: Elsewhere) =>
  key === null || (key === STORE_KEY && whoIn(oldValue) !== whoIn(newValue));
/**
 * Whether the person left in another tab: signed out, came back as another company, or deleted the keys. A company whose
 * sign-in only ran out has not left. It still is the one that acted last.
 */
export function leftElsewhere({ key, oldValue, newValue }: Elsewhere) {
  if (key !== null && key !== STORE_KEY) return false;
  if (newValue === null) return true;
  const [before, now] = [whoIn(oldValue), whoIn(newValue)];
  return before !== null && before !== now && (now !== null || storeOf(newValue).acting !== WALLET);
}

/**
 * The back button can show a page just as it was left, and nothing told it of a change since. If what it stands on is
 * another by then, it starts anew. Answers the way to stop.
 */
export function whenBack(
  standsOn: () => unknown,
  again: () => void,
  page: Pick<EventTarget, "addEventListener" | "removeEventListener"> = window,
) {
  let before: unknown;
  const left = () => {
    before = standsOn();
  };
  const back = (event: Event) => {
    if ((event as PageTransitionEvent).persisted && standsOn() !== before) again();
  };
  page.addEventListener("pagehide", left);
  page.addEventListener("pageshow", back);
  return () => {
    page.removeEventListener("pagehide", left);
    page.removeEventListener("pageshow", back);
  };
}

/** Answers, whenever it is asked later, whether nobody has signed in or out over the page since. */
export function sameTurn() {
  const at = turn;
  return () => at === turn;
}

/** The seat the address asks for, or 0. */
export const askedSeat = (search: string) => Number(new URLSearchParams(search).get("seat")) || 0;
/** The pages that say of themselves that no company is signed in on them. A seat in their address changes nothing. */
export const forAnyone = (path: string) =>
  ["shipment", "waybill", "result"].includes(path.split("/")[1] ?? "");
/**
 * The seat in an address that becomes the acting company on the screens that read no seat themselves. Only a company
 * this browser holds counts, so an address cannot wipe the remembered one, and never on a page for anyone.
 */
export function seatInAddress(
  path: string,
  search: string,
  store: Pick<Store, "companies" | "wallet">,
): Named | null {
  if (forAnyone(path)) return null;
  const asked = askedSeat(search);
  return heldSeats(store).find((s) => s.n === asked) ?? null;
}
/**
 * A screen tells the header which company it shows, on every render. That company is the one that acts from here on,
 * and it is remembered when it changes in this tab and not again on every render: a tab left open does not take the
 * seat back from a choice made in another one. Answers what to call with each company a screen names.
 */
export function namedOnce(keep: (n: Seat["n"]) => void = keepActing) {
  let last: number | null = null;
  return (n: Seat["n"] | null) => {
    if (n !== null && n !== last) keep(n);
    last = n;
  };
}
type Party = { address: string; usual?: string; name: string | null } | null;
type PickupTrip = { live: boolean; position: number; status: string; carrier: Party; giver: Party };
const shownOnly = async (): Promise<never> => {
  throw new Error("This company is only shown here. It signs nothing.");
};
/**
 * A pickup is signed by two companies: the stop that hands the box over, and the carrier. The trip screen names one of
 * them. When the address asks for the other one and this browser holds it, the seat in the address wins: that company
 * is shown and remembered. Answers it as a seat that can be shown and signs nothing, or null. named: the address of
 * the company the screen names. asked: a company this browser holds. Only a company of the demo is matched, by the name
 * the demo gave it: the store names its companies without the Stellar library, which a first download must not carry.
 * It chooses who is shown. What a key signs stays the play's.
 */
export function askedAtPickup(
  asked: Named | null,
  named: string,
  trip: Omit<PickupTrip, "position"> | undefined,
): Seat | null {
  if (!asked || !isDemo(asked) || !trip?.live || trip.status !== "open") return null;
  // The header names a company by its usual address, and a stop may sign this order with another one.
  const two = [trip.carrier, trip.giver].map((c) => c && { ...c, address: c.usual ?? c.address });
  if (!two.some((company) => company?.address === named)) return null;
  const found = two.find((c) => c && c.address !== named && c.name === asked.name);
  const sample = SEATS.find((s) => s.n === asked.n);
  if (!found || !sample) return null;
  const { n, name, short, what } = sample;
  const signer = {
    address: found.address,
    message: shownOnly,
    authorize: shownOnly,
    transaction: shownOnly,
  };
  return { n, name, short, what, signer };
}
/**
 * The company the header shows for what a screen names. It is the screen's own, but for the trip screen at a pickup,
 * where the seat in the address wins.
 */
export function seatShown<T extends Seat | "anyone" | null>(
  seat: T,
  shipment: { trips: readonly PickupTrip[] } | null | undefined,
  path: string,
  search: string,
  store: Pick<Store, "companies" | "wallet">,
): T | Seat {
  const at = /^\/shipments\/[^/]+\/trips\/(\d+)\/?$/.exec(path);
  if (seat === null || seat === "anyone" || !shipment || !at) return seat;
  const trip = shipment.trips.find((t) => t.live && t.position === Number(at[1]));
  return askedAtPickup(seatInAddress(path, search, store), seat.signer.address, trip) ?? seat;
}

/** The acting company of a page that has just loaded. A seat in the address becomes the remembered one. */
export function actingNow<S extends Named>(seats: readonly S[], asked: number): S | null {
  const me = whoActs(seats, asked, stored().acting);
  if (me && me.n === asked) keepActing(me.n as Seat["n"]);
  return me;
}
/**
 * The acting company of a page that has just loaded, and what the page is told with it. fault: why Steed could not say
 * who is signed in. With a company it stays as it is. With nobody it is the reason why nobody acts.
 */
export function seatedNow<S extends Named>(seats: readonly S[], asked: number, fault?: unknown) {
  const me = actingNow(seats, asked);
  return { me, fault: me ? fault : whyNobody(fault, asked) };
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

/** What a page with nobody signed in offers, by the page it is. */
export function signInTo(path = typeof location === "undefined" ? "" : location.pathname): string {
  const [, root] = path.split("/");
  const what: Record<string, string> = {
    board: "see your shipments",
    orders: "write an order",
    work: "see the trips you carry",
    arrivals: "see what is on its way to you",
    shipments: "see this shipment",
  };
  return `Sign in to ${what[root ?? ""] ?? "see this"}.`;
}
/** The way to a list, by the name that its menu gives it. A person's own company has three, and a company of the demo one. */
export const goTo = (own: boolean, list: "/board" | "/work" | "/arrivals"): string =>
  own
    ? `Go to ${{ "/board": "Shipping", "/work": "Carrying", "/arrivals": "Receiving" }[list]}`
    : `Go to your ${list.slice(1)}`;
/**
 * The way back from a page that has nothing to show: the acting company's own list. With no company in this browser
 * it is the carrier's list, which says how a trip gets there.
 */
export function wayBack(): [string, string] {
  const me = whoActs(heldSeats(stored()), 0, stored().acting);
  const to = me ? screenOf(me) : "/work";
  return [goTo(!!me && !isDemo(me), to as "/work"), to];
}
