import { expect, test } from "bun:test";
import type { Answer, Chain, Landed, Signer } from "@steed/sdk/waybill-types";
import { fakeSigner } from "../fake";
import { type FundGround, fill, READY, short } from "./fund";

const XLM = 10_000_000n;
const [one, two, three] = ["1", "2", "3"].map((d) => fakeSigner(d.repeat(64)).address) as [
  string,
  string,
  string,
];
const payer = fakeSigner("4".repeat(64));
/** Stellar and its faucet in memory. off: the faucet pays nobody. slow: how many looks it takes until it has paid. */
function stellar(money: { [address: string]: bigint }, { off = false, slow = 0 } = {}) {
  const has = new Map(Object.entries(money));
  const own = { faucet: [] as string[], made: [] as string[][], waited: 0, silent: 0, looks: 0 };
  const ground: FundGround = {
    async balanceOf(address, ...more: unknown[]) {
      // The real one takes a node as well, and nothing else may land there.
      if (more.length) throw Error("One address at a time.");
      own.looks++;
      if (own.silent) throw Error("down");
      return has.get(address) ?? null;
    },
    async askFaucet(address) {
      own.faucet.push(address);
      if (off) throw Error("The faucet did not pay.");
      const paid = () => has.set(address, (has.get(address) ?? 0n) + 10_000n * XLM);
      if (slow) late.push(paid);
      else paid();
    },
    async wait() {
      own.waited++;
      if (slow && own.waited === slow) for (const paid of late.splice(0)) paid();
    },
  };
  const late: (() => void)[] = [];
  const chain: Pick<Chain, "createAccounts"> = {
    async createAccounts(by, addresses, each): Promise<Answer<Landed>> {
      own.made.push([by.address, ...addresses, String(each)]);
      // One address that is there already ends the whole transaction.
      if (addresses.some((address) => has.has(address))) return { kind: "failed", why: "other" };
      for (const address of addresses) has.set(address, each);
      return { kind: "ok", value: { hash: "", ledger: 1, at: 1 } };
    },
  };
  return { has, own, ground, chain };
}

test("an address with enough for four calls is asked about once, and nobody pays", async () => {
  const s = stellar({ [one]: READY, [two]: 2n * XLM });
  expect(await short([one, two], { signer: payer, chain: s.chain }, s.ground)).toEqual([]);
  expect(s.own).toMatchObject({ faucet: [], made: [], waited: 0, looks: 2 });
  expect(await short([], undefined, s.ground)).toEqual([]);
});

test("the faucet pays for each address that has too little, also one that a stranger made first", async () => {
  // Whoever sees the address in the acceptance could make it with 1 XLM, which Stellar keeps. It cannot pay a fee.
  const s = stellar({ [one]: 1n * XLM, [two]: 5n * XLM }, { slow: 4 });
  expect(await short([one, two, three], { signer: payer, chain: s.chain }, s.ground)).toEqual([]);
  expect(s.own).toMatchObject({ faucet: [one, three], made: [], waited: 4 });
  await fill(two, s.ground);
  expect(s.own.faucet).toHaveLength(2);
});

test("with the faucet off, the shipper makes each address that is missing, one transaction for each", async () => {
  const s = stellar({ [one]: 1n * XLM }, { off: true });
  // The first one stays short, and it does not stop the other two.
  expect(await short([one, two, three], { signer: payer, chain: s.chain }, s.ground)).toEqual([one]);
  expect(s.own.made).toEqual([
    [payer.address, two, "20000000"],
    [payer.address, three, "20000000"],
  ]);
  // Nobody waits for a faucet that has said no.
  expect(s.own.waited).toBeLessThan(3);
  // A carrier pays for nobody. It is told which one is short.
  const carrier = stellar({ [one]: 2n * XLM }, { off: true });
  expect(await short([one, two], undefined, carrier.ground)).toEqual([two]);
  expect(carrier.own.made).toEqual([]);
});

test("a shipper with a passkey lets its small account pay, because Stellar takes nothing else", async () => {
  const s = stellar({}, { off: true });
  const passkey: Signer = {
    address: `C${"A".repeat(55)}`,
    message: () => Promise.reject(Error("Nobody is asked.")),
    authorize: () => Promise.reject(Error("Nobody is asked.")),
    entry: () => Promise.reject(Error("Nobody is asked.")),
    feePayer: async () => payer.address,
    transaction: payer.transaction,
  };
  expect(await short([one], { signer: passkey, chain: s.chain }, s.ground)).toEqual([]);
  expect(s.own.made).toEqual([[payer.address, one, "20000000"]]);
  // That account is empty too, so the address stays short and the page says so.
  const poor = { ...passkey, feePayer: () => Promise.reject(Error("Empty.")) };
  expect(await short([two], { signer: poor, chain: s.chain }, s.ground)).toEqual([two]);
});

test("a faucet that never answers is waited for 20 seconds, and no longer", async () => {
  const s = stellar({});
  s.ground.askFaucet = () => new Promise(() => {});
  expect(await short([one], undefined, s.ground)).toEqual([one]);
  expect(s.own.waited).toBe(20);
});

test("when Stellar does not answer, nobody is called short and nobody is paid", async () => {
  const s = stellar({ [one]: 2n * XLM });
  s.own.silent = 1;
  expect(short([one, two], { signer: payer, chain: s.chain }, s.ground)).rejects.toThrow("down");
  expect(s.own.made).toEqual([]);
  // The browser that accepts goes on whatever happens: the shipper looks again before the lock.
  await fill(two, s.ground);
  s.own.silent = 0;
  const off = stellar({}, { off: true });
  await fill(two, off.ground);
  expect(off.own.faucet).toEqual([two]);
});
