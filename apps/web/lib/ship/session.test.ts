import { afterEach, beforeEach, expect, test } from "bun:test";
import { carrierSeed, loggerSeed, tripNonce } from "@steed/sdk/shipment";
import type { Trip } from "@steed/sdk/shipment-wire";
import { loggerKey } from "./agreed";
import { fakeSigner, fakeWorld } from "./fake";
import { JoinFault } from "./join";
import { ORDER_FILE, SHIPMENT } from "./sample";
import { type Ground, openSession, ownOf } from "./session";
import { StoreFault, stored } from "./store";
import { type Seat, ShipFault } from "./types";
import { browserSeats } from "./wallet";

const kept = new Map<string, string>();
const before = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
let full = false;
beforeEach(() => {
  kept.clear();
  full = false;
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => kept.get(key) ?? null,
      setItem(key: string, value: string) {
        if (full) throw Error("full");
        kept.set(key, value);
      },
      removeItem: (key: string) => void kept.delete(key),
    },
  });
});
afterEach(() => {
  if (before) Object.defineProperty(globalThis, "localStorage", before);
  else Reflect.deleteProperty(globalThis, "localStorage");
});
const hold = (...seats: number[]) =>
  kept.set(
    "steed.ship.1",
    JSON.stringify({ companies: seats.map((seat) => ({ seat, secret: `${seat}${seat}`.repeat(32) })) }),
  );
const wallet = fakeSigner("e1".repeat(32)).address;

/** The page's ground with the fake server and ledger, and a list of what was asked. */
async function ground(over: Partial<Ground> = {}): Promise<Ground & { asked: string[] }> {
  const { api, chain } = await fakeWorld(() => 1800000000);
  const asked: string[] = [];
  const there = new Set([wallet]);
  return {
    asked,
    made: async () => browserSeats(fakeSigner),
    api: (seat) => api.as(seat.signer.address),
    preview: (token) => api.as("").preview(token),
    chain,
    waybillId: chain.waybillId,
    signIn: async (seat) => void asked.push(`sign in ${seat.n}`),
    close: () => void asked.push("close"),
    signOut: async (n) => void asked.push(`sign out ${n}`),
    ninth: async () => null,
    onTestnet: async (address) => there.has(address),
    async faucet(address) {
      asked.push("faucet");
      there.add(address);
    },
    wait: async () => {},
    ...over,
  };
}
const open = async (over: Partial<Ground> = {}, kind: "carrier" | "stop" = "stop", asked = 0) =>
  openSession(await ground(over), kind, asked);
const numbers = (seats: Seat[]) => seats.map((s) => s.n);

test("a browser with no company has a session with nobody in the seat, and can still read an invitation", async () => {
  const session = await open();
  expect(session.seats).toEqual([]);
  expect(session.me).toBeNull();
  expect(session.fault).toBeUndefined();
});

test("every list opens as the one acting company, and a seat in the address becomes that company", async () => {
  hold(1, 2, 3, 4, 5, 6, 7, 8);
  // Work and Arrivals no longer pick a company of their own kind: the shipper who opens them is still the shipper.
  expect((await open({}, "carrier")).me?.name).toBe("Alder Vale Medical");
  expect((await open({}, "stop")).me?.n).toBe(1);
  expect((await open({}, "carrier", 4)).me?.n).toBe(4);
  // The next page has no seat in its address, on any list.
  expect((await open({}, "stop")).me?.n).toBe(4);
  expect((await open({}, "carrier")).me?.n).toBe(4);
  hold(1, 5);
  expect((await open({}, "carrier")).me?.n).toBe(1);
});

test("a wallet that is signed in holds seat 9 and the seat", async () => {
  hold(2, 9);
  const session = await open({ ninth: async () => wallet }, "carrier");
  expect(numbers(session.seats)).toEqual([2, 9]);
  expect(session.me?.signer.address).toBe(wallet);
});

test("a server that does not say who is signed in is not a missing sign-in", async () => {
  const fault = new ShipFault(0, "NO_ANSWER", "");
  const session = await open({ ninth: () => Promise.reject(fault) });
  expect(session.me).toBeNull();
  expect(session.fault).toBe(fault);
});

test("a wallet whose sign-in ran out leaves nobody, and never a company of the demo", async () => {
  const both = () =>
    kept.set(
      "steed.ship.1",
      JSON.stringify({
        companies: [1, 2, 5].map((seat) => ({ seat, secret: `${seat}${seat}`.repeat(32) })),
        acting: 9,
        wallet: { address: wallet, name: "North Pier Foods" },
      }),
    );
  both();
  // Signed in: the wallet's own company.
  expect((await open({ ninth: async () => wallet })).me?.signer.address).toBe(wallet);
  // The hour is over. Steed answers that nobody holds the wallet's seat.
  const ended = await open();
  expect(numbers(ended.seats)).toEqual([1, 2, 5]);
  expect(ended.me).toBeNull();
  expect(ended.fault).toMatchObject({ status: 401, code: "SIGN_IN_ENDED" });
  expect(stored().wallet).toBeNull();
  // The next page and a reload say the same. Nothing turned into Alder Vale Medical on the way.
  expect((await open({}, "carrier")).me).toBeNull();
  // The demo is one press away: its links carry the seat.
  expect((await open({}, "stop", 1)).me?.name).toBe("Alder Vale Medical");
  expect((await open()).fault).toBeUndefined();

  // A carrier of the demo acts now. A tab that still asks for the wallet's own list gets nobody, and is told why.
  expect((await open({}, "carrier", 2)).me?.name).toBe("Brine Line Marine");
  const asked = await open({}, "carrier", 9);
  expect(asked.me).toBeNull();
  expect(asked.fault).toMatchObject({ status: 401, code: "SIGN_IN_ENDED" });
  expect((await open({}, "carrier")).me?.name).toBe("Brine Line Marine");

  // Steed did not answer. That is not a sign-in that ran out, and not the demo either.
  both();
  const silent = new ShipFault(0, "NO_ANSWER", "Steed is not answering.");
  const unknown = await open({ ninth: () => Promise.reject(silent) });
  expect(unknown.me).toBeNull();
  expect(unknown.fault).toBe(silent);
  // What the browser knew of the wallet stays for the next try.
  expect(stored().wallet?.address).toBe(wallet);
  expect(stored().acting).toBe(9);
});

test("a key made for an invitation is kept, paid by the faucet, signed in, and found again by the next page", async () => {
  hold(2);
  const g = await ground();
  const seat = await (await openSession(g, "carrier", 0)).join("key");
  expect(seat.n).toBe(9);
  expect(g.asked).toEqual(["faucet", "sign in 9"]);
  // A second invitation finds the same company.
  expect((await (await openSession(g, "carrier", 0)).join("key")).signer.address).toBe(
    seat.signer.address,
  );
  expect(g.asked).toEqual(["faucet", "sign in 9", "sign in 9"]);
  const next = await openSession(g, "carrier", 0);
  expect(next.me?.signer.address).toBe(seat.signer.address);
  // It is not the sample's ninth company, so it does not take its name.
  expect(next.me?.name).toStartWith("G");
  // The company that accepted is the one that acts, until another is chosen.
  await g.api(seat).nameCompany("Marlow Haulage");
  expect((await openSession(g, "carrier", 0)).me?.n).toBe(9);
  expect((await openSession(g, "carrier", 2)).me?.n).toBe(2);
  expect((await openSession(g, "carrier", 0)).me?.n).toBe(2);
});

test("nobody joins, and no key is made, once the session is closed", async () => {
  const g = await ground();
  const session = await openSession(g, "carrier", 0);
  session.close();
  for (const how of ["key", "own"] as const) await expect(session.join(how)).rejects.toThrow();
  expect(g.asked).toEqual(["close"]);
  expect(kept.size).toBe(0);
});

test("an invitation is accepted as the company that is signed in, and never as a made-up one", async () => {
  let ninth: Ground["ninth"] = async () => null;
  const g = await ground({ ninth: () => ninth() });
  const session = await openSession(g, "carrier", 0);
  const words = () =>
    session.join("own").then(
      () => null,
      (e: unknown) => (e as JoinFault).words,
    );
  expect(await words()).toEqual(["Nobody is signed in.", "Nothing was accepted. Sign in, then accept."]);
  // Somebody signs in while the page is open. The same session finds the company.
  ninth = async () => wallet;
  const seat = await session.join("own");
  expect([seat.n, seat.signer.address]).toEqual([9, wallet]);
  ninth = () => Promise.reject(new ShipFault(0, "NO_ANSWER", ""));
  expect((await words())?.[0]).toBe("Steed is not answering.");
  expect(g.asked).toEqual([]);
  expect(stored().companies).toEqual([]);
});

test("what stops a company says so, and nobody is signed in", async () => {
  const stopped = async (over: Partial<Ground>) => {
    const g = await ground(over);
    const error = await (await openSession(g, "carrier", 0)).join("key").catch((e: unknown) => e);
    expect(g.asked.filter((a) => a.startsWith("sign in"))).toEqual([]);
    return error instanceof JoinFault ? error.words[0] : error;
  };
  const no = (error: unknown) => () => Promise.reject(error);
  expect(await stopped({ signIn: no(new ShipFault(0, "NO_ANSWER", "")) })).toBe(
    "Steed is not answering.",
  );
  expect(await stopped({ faucet: no(Error("x")) })).toBe("The Testnet faucet is not answering.");
  expect(await stopped({ onTestnet: no(Error("x")) })).toBe(
    "Stellar did not answer. That is not a refusal.",
  );
  // The faucet said yes, and the account is still not on the ledger.
  expect(await stopped({ faucet: async () => {} })).toBe(
    "Stellar did not answer. That is not a refusal.",
  );
  kept.clear();
  full = true;
  expect(await stopped({})).toBeInstanceOf(StoreFault);
});

test("this browser's own key and logger are asked of a trip only where it holds them", () => {
  const shipment = { ...SHIPMENT, shipmentId: "5a".repeat(32) };
  const { id } = shipment;
  const { carrier } = SHIPMENT.trips[1] as Trip;
  const trip = { position: 2, attempt: 1, waybillId: null, carrier };
  const [key, box] = ["4b".repeat(32), "b0".repeat(32)];
  const none = { shipments: {}, runs: {}, made: [] };
  const sealed = shipment.shipmentId;
  const held = { ...none, shipments: { [id]: { key, box, order: ORDER_FILE, sealed } } };
  expect(ownOf(none, id, shipment, trip)).toEqual({});
  const own = ownOf(held, id, shipment, trip);
  expect(own.nonce).toBe(tripNonce(key, shipment.shipmentId, 2, 1));
  // The carrier's own logger, and the one from before seeds named a carrier.
  expect(own.loggers).toEqual([
    loggerKey(carrierSeed(box, 2, 1, carrier?.address as string)),
    loggerKey(loggerSeed(box, 2, 1)),
  ]);
  // Nobody carries it, so no waybill is this trip's.
  expect(ownOf(held, id, shipment, { ...trip, carrier: null }).loggers).toEqual([]);
  // The id asked for finds the key, whatever the answer calls itself.
  expect(ownOf(held, id, { ...shipment, id: "another" } as typeof shipment, trip)).toEqual(own);
  // A shipment with no id, or with another order, agrees with no waybill.
  expect(ownOf(held, id, { ...shipment, shipmentId: null }, trip).nonce).toBe("");
  expect(ownOf(held, id, { ...shipment, goods: [] }, trip).nonce).toBe("");
  // Another id than the one this browser sealed is not this shipment, whatever nonce the server can make from it.
  expect(ownOf(held, id, { ...shipment, shipmentId: "6b".repeat(32) }, trip).nonce).toBe("");
  // A browser that kept no sealed id takes nobody's word for it.
  const older = { ...none, shipments: { [id]: { key, box, order: ORDER_FILE } } };
  expect(ownOf(older, id, shipment, trip).nonce).toBe("");
  // A key with no order beside it cannot tell this shipment from another, so it agrees with no waybill either.
  const orphan = { ...none, shipments: { [id]: { key, box, order: "", sealed } } };
  expect(ownOf(orphan, id, shipment, trip).nonce).toBe("");
});

test("a shipment of this browser's own shipper with no key here agrees with no waybill", async () => {
  hold(1);
  const session = await open();
  const shipment = { ...SHIPMENT, shipmentId: "5a".repeat(32) };
  const mine = { ...shipment, shipper: { address: session.me!.signer.address, name: null } };
  const trip = { position: 1, attempt: 0, waybillId: null, carrier: null };
  expect(session.own(shipment.id, mine, trip)).toEqual({ nonce: "" });
  expect(session.own(shipment.id, shipment, trip)).toEqual({});
});

test("a company keeps its name in this browser when Steed does not say it, as when a page is left", async () => {
  const signedIn = (address: string) =>
    kept.set(
      "steed.ship.1",
      JSON.stringify({ acting: 9, wallet: { address, name: "North Pier Foods" } }),
    );
  const silent = (async () => {
    throw new ShipFault(0, "NO_ANSWER", "");
  }) as () => Promise<never>;
  const over = {
    ninth: async () => wallet,
    api: () => ({ company: silent }) as unknown as ReturnType<Ground["api"]>,
  };
  signedIn(wallet);
  expect((await open(over)).me?.name).toBe("North Pier Foods");
  expect(stored().wallet?.name).toBe("North Pier Foods");
  // Another company never gets it.
  signedIn(fakeSigner("e2".repeat(32)).address);
  expect((await open(over)).me?.name).not.toBe("North Pier Foods");
  expect(stored().wallet).toMatchObject({ address: wallet, name: null });
  // What Steed says counts, also that the company has no name.
  signedIn(wallet);
  await open({ ninth: async () => wallet });
  expect(stored().wallet?.name).toBeNull();
});
