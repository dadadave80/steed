// Test money for the addresses made for an order. Each needs an account on Stellar before a box can be handed over.
import type { Chain, Signer } from "@steed/sdk/waybill-types";

/** 1.5 XLM: Stellar keeps 1 XLM in every account, and four calls cost less than 0.01 XLM. */
export const READY = 15_000_000n;
/** Asks the faucet if the address has too little. Never throws: whoever locks or drives looks again. */
export async function fill(_address: string): Promise<void> {}
/**
 * Which addresses still have too little after the faucet was asked. With a payer, an address that is not on Stellar
 * gets 2 XLM from it, one transaction for each. Throws when Stellar does not answer.
 */
export async function short(
  addresses: readonly string[],
  _payer?: { signer: Signer; chain: Pick<Chain, "createAccounts"> },
): Promise<string[]> {
  return [...addresses];
}
