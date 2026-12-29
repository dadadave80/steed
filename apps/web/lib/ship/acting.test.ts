import { beforeEach, expect, test } from "bun:test";
import { actingNow, heldSeats, isDemo, keepActing, screenOf, whoActs } from "./acting";
import { SEATS } from "./sample";
import { forget, stored } from "./store";

const kept = new Map<string, string>();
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
    ["the demo alone, an address nobody holds", demo, 9, 2, name(2) as string],
    ["a wallet alone", [wallet], 0, null, wallet.name],
    ["a wallet alone, a demo seat remembered from before", [wallet], 0, 1, wallet.name],
    ["both, the wallet just signed in", both, 0, 9, wallet.name],
    ["both, back in the demo", both, 0, 1, name(1) as string],
    ["both, the address wins over the wallet", both, 5, 9, name(5) as string],
    ["both, forgotten: a person's own company comes first", both, 0, null, wallet.name],
    ["both, the wallet's sign-in ended", demo, 0, 9, name(1) as string],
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

test("a seat in the address is remembered, and another tab reads the same one", () => {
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
  expect(actingNow(demo, 9)?.name).toBe(name(1) as string);
  expect(stored().acting).toBe(9);
  forget();
  expect(stored().acting).toBeNull();
  expect(actingNow(demo, 0)?.name).toBe(name(1) as string);
});

test("a refused sign-in clears the remembered company and the wallet", () => {
  keepActing(9, { address: `G${"A".repeat(55)}`, name: null });
  expect(stored().wallet?.address).toBe(`G${"A".repeat(55)}`);
  keepActing(null, null);
  expect(stored().acting).toBeNull();
  expect(stored().wallet).toBeNull();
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
