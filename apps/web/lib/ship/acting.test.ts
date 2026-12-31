import { beforeEach, expect, test } from "bun:test";
import {
  actingNow,
  afterSignIn,
  askedAtPickup,
  heldSeats,
  isDemo,
  keepActing,
  keepWallet,
  namedOnce,
  pageSignedIn,
  screenOf,
  seatedNow,
  seatInAddress,
  seatShown,
  signInTo,
  signInTurn,
  whoActs,
  whyNobody,
} from "./acting";
import { invitation } from "./invitation";
import { SEATS } from "./sample";
import { stored } from "./store";
import { ShipFault } from "./types";

const kept = new Map<string, string>();
/** Another page of this browser. The page that deletes the keys writes nothing any more, so it is never this one. */
const page = async (): Promise<typeof import("./store")> =>
  import(`${"./store"}.ts?page=${crypto.randomUUID()}`);
Object.assign(globalThis, {
  localStorage: {
    getItem: (key: string) => kept.get(key) ?? null,
    setItem: (key: string, text: string) => void kept.set(key, text),
    removeItem: (key: string) => void kept.delete(key),
  },
});
beforeEach(() => kept.clear());

const demo = SEATS.slice(0, 8).map((s) => ({ n: s.n, name: s.name }));
const wallet = { n: 9 as const, name: "GABC…WXYZ" };
const both = [...demo, wallet];
const name = (n: number) => SEATS[n - 1]?.name;

test("one table says who acts", () => {
  const table: [string, { n: number; name: string }[], number, number | null, string | null][] = [
    // what, the companies, ?seat=, remembered, who acts
    ["nobody is here", [], 0, null, null],
    ["nobody is here, whatever is remembered", [], 2, 5, null],
    ["the demo alone starts as its shipper", demo, 0, null, name(1) as string],
    ["the demo alone, a carrier remembered", demo, 0, 2, name(2) as string],
    ["the demo alone, the address wins", demo, 6, 2, name(6) as string],
    ["the demo alone, an address nobody holds", demo.slice(0, 2), 7, 2, name(2) as string],
    ["a wallet alone", [wallet], 0, null, wallet.name],
    ["a wallet alone, a demo seat remembered from before", [wallet], 0, 1, wallet.name],
    ["both, the wallet just signed in", both, 0, 9, wallet.name],
    ["both, back in the demo", both, 0, 1, name(1) as string],
    ["both, the address wins over the wallet", both, 5, 9, name(5) as string],
    ["both, forgotten: a person's own company comes first", both, 0, null, wallet.name],
    // The owner's complaint: a wallet never turns into a company of the demo by itself.
    ["both, the wallet's sign-in ended", demo, 0, 9, null],
    ["both, Steed did not say whether the wallet is signed in", demo, 0, 9, null],
    ["both, the wallet's sign-in ended, the demo's shipper is asked for", demo, 1, 9, name(1) as string],
    ["both, the wallet's sign-in ended, an address nobody holds", demo, 9, 9, null],
    ["a wallet alone whose sign-in ended", [], 0, 9, null],
    // Another page cleared the wallet and a carrier of the demo acts. A tab still asks for the wallet's own list.
    ["the demo, the wallet's seat is asked for and nobody holds it", demo, 9, 2, null],
    ["the demo, the wallet's seat is asked for, nothing remembered", demo, 9, null, null],
    ["a wallet that is signed in is asked for", both, 9, 2, wallet.name],
    [
      "a company of the demo that was replaced",
      [...demo, { n: 9, name: name(9) as string }],
      0,
      9,
      name(9) as string,
    ],
  ];
  for (const [what, seats, asked, remembered, who] of table)
    expect([what, whoActs(seats, asked, remembered)?.name ?? null]).toEqual([what, who]);
});

test("a seat in the address is remembered, and another tab reads the same one", async () => {
  expect(actingNow(both, 0)?.name).toBe(wallet.name);
  expect(stored().acting).toBeNull();
  expect(actingNow(both, 2)?.name).toBe(name(2) as string);
  expect(stored().acting).toBe(2);
  // A plain link, a reload and a new tab carry no seat.
  expect(actingNow(both, 0)?.name).toBe(name(2) as string);
  // Another tab chose a company. This one follows on its next load.
  kept.set("steed.ship.1", JSON.stringify({ ...stored(), acting: 9 }));
  expect(actingNow(both, 0)?.name).toBe(wallet.name);
  // An address that names nobody here changes nothing.
  expect(actingNow([...demo.slice(0, 2), wallet], 7)?.name).toBe(wallet.name);
  expect(stored().acting).toBe(9);
  // The wallet's sign-in ended. Nobody acts, and the demo comes back only when it is asked for.
  expect(actingNow(demo, 0)).toBeNull();
  expect(stored().acting).toBe(9);
  expect(actingNow(demo, 1)?.name).toBe(name(1) as string);
  expect(stored().acting).toBe(1);
  // A tab that still asks for the wallet's seat shows nobody, and the demo's company stays the remembered one.
  expect(actingNow(demo, 9)).toBeNull();
  expect(stored().acting).toBe(1);
  expect(actingNow(demo, 0)?.name).toBe(name(1) as string);
  (await page()).forget();
  expect(stored().acting).toBeNull();
  expect(actingNow(demo, 0)?.name).toBe(name(1) as string);
});

test("deleting the keys drops the invitation that this tab has open", async () => {
  let left = 0;
  const stop = invitation.watch(() => left++);
  invitation.keep("#token.seed", "GAAA");
  (await page()).forget();
  stop();
  expect([invitation.link(), left]).toEqual([null, 1]);
});

const address = `G${"A".repeat(55)}`;
test("a refused sign-in clears the remembered company and the wallet, and silence clears nothing", () => {
  const refused = (status: number, code: string) => {
    kept.clear();
    keepActing(9, { address, name: "North Pier Foods" });
    afterSignIn(new ShipFault(status, code, ""));
    return [stored().acting, stored().wallet?.address ?? null];
  };
  expect(refused(401, "SIGN_IN")).toEqual([null, null]);
  expect(refused(403, "ORIGIN")).toEqual([null, null]);
  // No answer and a busy server refuse nobody. A wallet that was closed is no ShipFault at all.
  expect(refused(0, "NO_ANSWER")).toEqual([9, address]);
  expect(refused(503, "BUSY")).toEqual([9, address]);
  keepActing(9, { address, name: null });
  afterSignIn(new Error("closed"));
  expect(stored().acting).toBe(9);
  // A company of the demo that was remembered is forgotten too.
  keepActing(2);
  afterSignIn(new ShipFault(403, "NOT_AUTHORIZED", ""));
  expect(stored().acting).toBeNull();
});

test("the name a wallet's company has just saved is kept", () => {
  keepActing(9, { address, name: null });
  keepActing(9, { address, name: "North Pier Foods" });
  expect(stored().wallet).toEqual({ address, name: "North Pier Foods" });
  expect(heldSeats(stored())).toEqual([{ n: 9, name: "North Pier Foods" }]);
  // The same wallet signs in again, and its name is not known yet: the name it had stays.
  keepActing(9, { address, name: null });
  expect(stored().wallet?.name).toBe("North Pier Foods");
  // Another wallet starts with no name.
  const other = `G${"B".repeat(55)}`;
  keepActing(9, { address: other, name: null });
  expect(stored().wallet).toEqual({ address: other, name: null });
});

test("a wallet that acted and is signed out is told so, and a failed request is not a sign-in that ran out", () => {
  // Nobody ever signed in here.
  expect(whyNobody()).toBeUndefined();
  keepActing(2);
  expect(whyNobody()).toBeUndefined();
  keepActing(9, { address, name: null });
  const ended = whyNobody() as ShipFault;
  expect([ended.status, ended.code, ended.message]).toEqual([
    401,
    "SIGN_IN_ENDED",
    "Your sign-in ran out after an hour.",
  ]);
  const silent = new ShipFault(0, "NO_ANSWER", "Steed is not answering.");
  expect(whyNobody(silent)).toBe(silent);
  // A company of the demo acts, and the address asks for the wallet's seat. Nobody can say that an hour ran out.
  keepActing(2);
  const asked = whyNobody(undefined, 9) as ShipFault;
  expect([asked.status, asked.code, asked.message]).toEqual([
    401,
    "SIGN_IN_ENDED",
    "Your wallet is not signed in.",
  ]);
  expect(whyNobody(undefined, 2)).toBeUndefined();
  expect(whyNobody(silent, 9)).toBe(silent);
});

test("a page that has just loaded gets its company, or the reason why it has none", () => {
  const silent = new ShipFault(0, "NO_ANSWER", "Steed is not answering.");
  const code = (fault: unknown) => (fault instanceof ShipFault ? fault.code : fault);
  // A company acts. What Steed did not say about the wallet's seat stays with it, for the screen to tell.
  expect(seatedNow(demo, 0)).toEqual({ me: demo[0] as (typeof demo)[number], fault: undefined });
  expect(seatedNow(demo, 0, silent)).toEqual({ me: demo[0] as (typeof demo)[number], fault: silent });
  // Nobody ever signed in here.
  expect(seatedNow([], 0)).toEqual({ me: null, fault: undefined });
  // The wallet acted last. Its sign-in ended, or Steed did not say.
  keepActing(9, { address, name: null });
  expect(code(seatedNow(demo, 0).fault)).toBe("SIGN_IN_ENDED");
  expect(seatedNow(demo, 0, silent)).toEqual({ me: null, fault: silent });
  // The demo's shipper is asked for and becomes the company.
  expect(seatedNow(demo, 1).me?.name).toBe(name(1) as string);
  // The wallet's seat is asked for after that. Nobody acts, with a reason.
  const lost = seatedNow(demo, 9);
  expect([lost.me, code(lost.fault)]).toEqual([null, "SIGN_IN_ENDED"]);
  expect(seatedNow(demo, 9, silent)).toEqual({ me: null, fault: silent });
  expect(stored().acting).toBe(1);
});

test("a seat in an address is kept only for a company this browser holds, and never on a page for anyone", () => {
  const companies = [1, 2].map((seat) => ({ seat: seat as 1, secret: "" }));
  const store = { companies, wallet: null };
  expect(seatInAddress("/", "?seat=2", store)?.name).toBe(name(2) as string);
  expect(seatInAddress("/shipments/a/trips/1", "?seat=2", store)?.n).toBe(2);
  // A seat nobody holds would wipe the remembered one.
  expect(seatInAddress("/", "?seat=7", store)).toBeNull();
  expect(seatInAddress("/", "?seat=9", store)).toBeNull();
  expect(seatInAddress("/", "?seat=9", { companies, wallet: { address, name: null } })?.n).toBe(9);
  expect(seatInAddress("/", "", store)).toBeNull();
  expect(seatInAddress("/", "?seat=x", store)).toBeNull();
  // A shared link shows nobody signed in, and it changes nobody on the other pages either.
  expect(seatInAddress("/shipment/ab", "?seat=2", store)).toBeNull();
  expect(seatInAddress("/waybill", "?seat=2", store)).toBeNull();
  expect(seatInAddress("/result", "?seat=2", store)).toBeNull();
});

test("the company a screen names is remembered once, and not again on every render", () => {
  const writes: number[] = [];
  const named = namedOnce((n) => {
    writes.push(n);
    keepActing(n);
  });
  for (let render = 0; render < 3; render++) named(2);
  expect(writes).toEqual([2]);
  // Another tab chose the wallet. This tab renders again and does not take the seat back.
  keepActing(9);
  named(2);
  expect(stored().acting).toBe(9);
  // The guided play moves on to the next company, and that one is remembered.
  named(5);
  expect(stored().acting).toBe(5);
  // A screen that names nobody forgets nothing, and the same company is kept again after it.
  named(null);
  expect(stored().acting).toBe(5);
  named(5);
  expect(writes).toEqual([2, 5, 5]);
});

test("at a pickup the seat in the address wins over the company the trip screen names", async () => {
  const [carrier, giver] = [
    { address: "GCARRIER", name: name(2) as string },
    { address: "GGIVER", name: name(5) as string },
  ];
  const trip = { live: true, position: 1, status: "open", carrier, giver };
  const brine = { n: 2, name: name(2) as string };
  // "Go on as Brine Line Marine": the screen names the stop that hands over, the address asks for the carrier.
  const shown = askedAtPickup(brine, giver.address, trip);
  expect(shown).toMatchObject({ n: 2, name: name(2) as string, signer: { address: "GCARRIER" } });
  // It is a company to show. Nothing can be signed with it.
  expect(await shown?.signer.message("x").catch((e: Error) => e.message)).toContain("signs nothing");
  // The other way round too.
  expect(askedAtPickup({ n: 5, name: name(5) as string }, carrier.address, trip)?.n).toBe(5);
  // A stop that signs this order with an address made for it is named by its usual one, as the header does.
  const made = { ...trip, giver: { address: "GMADE", usual: giver.address, name: giver.name } };
  expect(askedAtPickup(brine, giver.address, made)?.signer.address).toBe("GCARRIER");
  const stop = askedAtPickup({ n: 5, name: name(5) as string }, carrier.address, made);
  expect(stop?.signer.address).toBe("GGIVER");
  // The screen names the asked company already.
  expect(askedAtPickup(brine, carrier.address, trip)).toBeNull();
  // No seat in the address, or one this browser does not hold.
  expect(askedAtPickup(null, giver.address, trip)).toBeNull();
  // A company that signs nothing here: the shipper, or another carrier.
  expect(askedAtPickup({ n: 1, name: name(1) as string }, giver.address, trip)).toBeNull();
  expect(askedAtPickup({ n: 3, name: name(3) as string }, giver.address, trip)).toBeNull();
  // The screen is at another step: its company signs nothing on this trip.
  expect(askedAtPickup(brine, "GSHIPPER", trip)).toBeNull();
  // After the pickup only one company signs each step, and the screen names it.
  for (const status of ["planned", "waiting", "moving", "delivered", "cold", "warm", "refunded"])
    expect(askedAtPickup(brine, giver.address, { ...trip, status })).toBeNull();
  expect(askedAtPickup(brine, giver.address, { ...trip, live: false })).toBeNull();
  expect(askedAtPickup(brine, giver.address, undefined)).toBeNull();
  // A person's own company is never matched by its name.
  expect(askedAtPickup({ n: 9, name: name(2) as string }, giver.address, trip)).toBeNull();

  // The header: only the trip screen, only the trip in its address, only a seat this browser holds.
  const companies = [1, 2, 5].map((seat) => ({ seat: seat as 1, secret: "" }));
  const store = { companies, wallet: null };
  const sorrel = { ...(shown as NonNullable<typeof shown>), n: 5 as const, name: name(5) as string };
  sorrel.signer = { ...sorrel.signer, address: giver.address };
  const shipment = { trips: [trip, { ...trip, position: 2, status: "planned" }] };
  const at = (path: string, search: string, held = store) =>
    seatShown(sorrel, shipment, path, search, held).n;
  expect(at("/shipments/a/trips/1", "?seat=2")).toBe(2);
  expect(at("/shipments/a/trips/1", "")).toBe(5);
  expect(at("/shipments/a/trips/1", "?seat=3")).toBe(5);
  expect(at("/shipments/a/trips/2", "?seat=2")).toBe(5);
  expect(at("/shipments/a/trips/1/sign", "?seat=2")).toBe(5);
  expect(at("/shipments/a", "?seat=2")).toBe(5);
  expect(at("/shipments/a/trips/1", "?seat=2", { companies: [], wallet: null })).toBe(5);
  expect(seatShown(sorrel, null, "/shipments/a/trips/1", "?seat=2", store).n).toBe(5);
  expect(seatShown(null, shipment, "/shipments/a/trips/1", "?seat=2", store)).toBeNull();
  expect(seatShown("anyone", shipment, "/shipments/a/trips/1", "?seat=2", store)).toBe("anyone");
});

test("a broken remembered seat is no seat", () => {
  for (const acting of [0, 10, 2.5, "2", {}, null]) {
    kept.set("steed.ship.1", JSON.stringify({ acting }));
    expect(stored().acting).toBeNull();
  }
});

test("each company starts on the list that is its own", () => {
  expect(isDemo(demo[0] as (typeof demo)[number])).toBe(true);
  expect(isDemo(wallet)).toBe(false);
  expect(demo.map(screenOf)).toEqual([
    "/board",
    "/work",
    "/work",
    "/work",
    "/arrivals",
    "/arrivals",
    "/arrivals",
    "/arrivals",
  ]);
  expect(screenOf({ n: 9, name: name(9) as string })).toBe("/work");
  expect(screenOf(wallet)).toBe("/board");
});

test("the store names the companies without the server", () => {
  const companies = [1, 2, 9].map((seat) => ({ seat: seat as 1, secret: "" }));
  expect(heldSeats({ companies, wallet: null }).map((s) => s.name)).toEqual([
    name(1) as string,
    name(2) as string,
    name(9) as string,
  ]);
  const address = `G${"B".repeat(51)}WXYZ`;
  // Seat 9 has one session on the server, so a wallet in it stands in place of the company made here.
  expect(heldSeats({ companies, wallet: { address, name: null } }).at(-1)).toEqual({
    n: 9,
    name: "GBBB…WXYZ",
  });
  expect(heldSeats({ companies: [], wallet: { address, name: "Delta Pharma" } })).toEqual([
    { n: 9, name: "Delta Pharma" },
  ]);
});

test("the pages hear that somebody signed in, until they stop listening", () => {
  const before = signInTurn.now();
  const heard: string[] = [];
  const stop = signInTurn.watch(() => heard.push("office"));
  const last = signInTurn.watch(() => {
    heard.push("play");
    last();
  });
  pageSignedIn();
  expect(signInTurn.now()).toBe(before + 1);
  pageSignedIn();
  stop();
  pageSignedIn();
  expect(heard).toEqual(["office", "play", "office"]);
  expect(signInTurn.now()).toBe(before + 3);
});

test("the passkey of the company in the seat stays when only its name is told, and goes with the company", () => {
  const passkey = { credentialId: "Y3JlZA", publicKey: `B${"a".repeat(86)}`, ruleId: 0 };
  const address = `C${"A".repeat(55)}`;
  keepActing(9, { address, name: null, passkey });
  expect(stored().wallet).toEqual({ address, name: null, passkey });
  // The server says a name, or a page keeps what it knows. Neither knows the passkey.
  keepWallet({ address, name: "Delta Pharma" });
  expect(stored().wallet).toEqual({ address, name: "Delta Pharma", passkey });
  keepActing(9, { address, name: null });
  expect(stored().wallet).toEqual({ address, name: "Delta Pharma", passkey });
  // The company's backup passkey signs in: it takes the first one's place.
  keepActing(9, { address, name: null, passkey: { ...passkey, ruleId: 1 } });
  expect(stored().wallet).toEqual({ address, name: "Delta Pharma", passkey: { ...passkey, ruleId: 1 } });
  const other = `C${"B".repeat(55)}`;
  keepWallet({ address: other, name: null });
  expect(stored().wallet).toEqual({ address: other, name: null });
  keepWallet(null);
  expect(stored().wallet).toBeNull();
});

test("a page with nobody signed in says what signing in is for", () => {
  const said = ["/board", "/orders/new", "/work", "/arrivals", "/shipments/a/plan", "/", ""].map(
    (path) => signInTo(path),
  );
  expect(said).toEqual([
    "Sign in to see your shipments.",
    "Sign in to write an order.",
    "Sign in to see the trips you carry.",
    "Sign in to see what is on its way to you.",
    "Sign in to see this shipment.",
    "Sign in to see this.",
    "Sign in to see this.",
  ]);
});
