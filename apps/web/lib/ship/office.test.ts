import { beforeEach, expect, test } from "bun:test";
import { keepActing } from "./acting";
import { noOffice, officeSeat, sorryWords } from "./office";
import { SEATS } from "./sample";
import { stored } from "./store";
import { type Seat, ShipFault } from "./types";

const kept = new Map<string, string>();
Object.assign(globalThis, {
  localStorage: {
    getItem: (key: string) => kept.get(key) ?? null,
    setItem: (key: string, text: string) => void kept.set(key, text),
    removeItem: (key: string) => void kept.delete(key),
  },
});
beforeEach(() => kept.clear());

const never = async (): Promise<never> => {
  throw new Error("nothing is signed here");
};
const signer = (address: string) => ({ address, message: never, authorize: never, transaction: never });
const demo: Seat[] = SEATS.slice(0, 8).map(({ n, name, short, what }) => ({
  n,
  name,
  short,
  what,
  signer: signer(`G${String(n).repeat(55)}`),
}));
const address = `G${"A".repeat(55)}`;
const silent = new ShipFault(0, "NO_ANSWER", "Steed is not answering.");
/** What the board says when nobody is in its office: the reason the office kept, or that nobody is signed in. */
const said = () => sorryWords(noOffice() ?? new ShipFault(401, "NO_SESSION", ""), "");

test("the board says why nobody is in its office", () => {
  // Nobody ever signed in here.
  expect(officeSeat([], 0)).toBeNull();
  expect(said()).toEqual({ head: "Sign in to see this.", line: "", go: ["Sign in", "#sign-in"] });

  // The wallet acted last, and its sign-in has ended. The demo's companies are still here. None of them is shown.
  keepActing(9, { address, name: "North Pier Foods" });
  expect(officeSeat(demo, 0)).toBeNull();
  expect(said()).toEqual({
    head: "Your sign-in ran out after an hour.",
    line: "",
    go: ["Sign in", "#sign-in"],
  });

  // Steed did not say who is signed in. That is not a missing sign-in, so the page offers to try again.
  expect(officeSeat(demo, 0, silent)).toBeNull();
  expect(said().head).toBe("Steed is not answering.");
  expect(said().go).toBeUndefined();

  // A company of the demo is chosen. The reason of the load before does not stay.
  expect(officeSeat(demo, 2)?.name).toBe("Brine Line Marine");
  expect(noOffice()).toBeUndefined();
  // Steed did not say who holds the wallet's seat, and a company acts all the same.
  expect(officeSeat(demo, 0, silent)?.name).toBe("Brine Line Marine");
  expect(noOffice()).toBeUndefined();

  // A tab still asks for the wallet's board. It is not Brine Line Marine's, and the page says so.
  expect(officeSeat(demo, 9)).toBeNull();
  expect(said()).toEqual({
    head: "Your wallet is not signed in.",
    line: "",
    go: ["Sign in", "#sign-in"],
  });
  expect(stored().acting).toBe(2);
  expect(officeSeat(demo, 9, silent)).toBeNull();
  expect(said().head).toBe("Steed is not answering.");
});
