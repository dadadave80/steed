// Test money for the addresses made for an order. Each needs an account on Stellar before a box can be handed over.
import type { Chain, Signer } from "@steed/sdk/waybill-types";

/** 1.5 XLM: Stellar keeps 1 XLM in every account, and four calls cost less than 0.01 XLM. */
export const READY = 15_000_000n;
/** What the shipper gives an address that nobody else has paid for. */
export const START_WITH = 20_000_000n;
/** What this needs of Stellar and its faucet. A test brings its own. */
export type FundGround = {
  /** null: not on Stellar yet. Throws when Stellar does not answer. */
  balanceOf(address: string): Promise<bigint | null>;
  /** Throws when it does not pay. */
  askFaucet(address: string): Promise<void>;
  wait(ms: number): Promise<void>;
};
const wait = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
/** Testnet, or the fake build's own chain, which has no faucet. */
async function browser(): Promise<FundGround> {
  if (process.env.NEXT_PUBLIC_STEED_SHIP_FAKE === "1") {
    const { chain } = await (await import("../fake")).pageWorld();
    return {
      balanceOf: async (address) => chain.balance(address) || null,
      askFaucet: () => Promise.reject(Error("There is no faucet here.")),
      wait,
    };
  }
  return { ...(await import("../testnet")), wait };
}

/** Asks the faucet if the address has too little. Never throws: whoever locks or drives looks again. */
export async function fill(address: string, ground?: FundGround): Promise<void> {
  try {
    if (!ground && process.env.NEXT_PUBLIC_STEED_SHIP_FAKE === "1") return;
    const { balanceOf, askFaucet } = ground ?? (await browser());
    if (((await balanceOf(address)) ?? 0n) < READY) await askFaucet(address);
  } catch {}
}
/**
 * Which addresses still have too little after the faucet was asked. With a payer, an address that is not on Stellar
 * gets 2 XLM from it, one transaction for each. Throws when Stellar does not answer.
 */
export async function short(
  addresses: readonly string[],
  payer?: { signer: Signer; chain: Pick<Chain, "createAccounts"> },
  ground?: FundGround,
): Promise<string[]> {
  if (!addresses.length) return [];
  const { balanceOf, askFaucet, wait } = ground ?? (await browser());
  const look = async (these: readonly string[]) => {
    const money = await Promise.all(these.map((address) => balanceOf(address)));
    return these.flatMap((address, n) => {
      const has = money[n] ?? null;
      return (has ?? 0n) < READY ? [{ address, missing: has === null }] : [];
    });
  };
  let left = await look([...new Set(addresses)]);
  const no = new Set<string>();
  for (const { address } of left) askFaucet(address).catch(() => no.add(address));
  // The ledger says who was paid. The faucet's own answer only ends the wait when it is a no.
  for (let n = 0; n < 20 && left.some(({ address }) => !no.has(address)); n++) {
    await wait(1000);
    // One lost answer on the way is asked again.
    left = await look(left.map(({ address }) => address)).catch(() => left);
  }
  if (payer && left.some(({ missing }) => missing)) {
    const { signer, chain } = payer;
    // Only an ordinary account can open another one. For a company with a passkey its small account does.
    const from = signer.feePayer ? await signer.feePayer().catch(() => null) : signer.address;
    // An address that somebody opened in the meantime ends its own transaction and no other.
    for (const { address, missing } of from ? left : [])
      if (from && missing)
        await chain.createAccounts({ ...signer, address: from }, [address], START_WITH);
  }
  return left.length
    ? (await look(left.map(({ address }) => address))).map(({ address }) => address)
    : [];
}
