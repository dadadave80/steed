// What a page asks of Stellar Testnet about one address: its XLM, and more of it from the faucet.
import { TESTNET } from "@steed/accounts/protocol";
import { Asset, Keypair, rpc, xdr } from "@stellar/stellar-sdk";

/** An address's XLM in stroops. null: Stellar knows nothing of the address yet. Throws when Stellar does not answer. */
export async function balanceOf(
  address: string,
  server = new rpc.Server(TESTNET.rpcUrl),
): Promise<bigint | null> {
  if (address.startsWith("C")) {
    const { balanceEntry } = await server.getSACBalance(
      address,
      Asset.native(),
      TESTNET.networkPassphrase,
    );
    return balanceEntry ? BigInt(balanceEntry.amount) : null;
  }
  const accountId = Keypair.fromPublicKey(address).xdrAccountId();
  const { entries } = await server.getLedgerEntries(
    xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId })),
  );
  const found = entries[0]?.val;
  return found?.type === "account" ? found.account.balance : null;
}

/** Asks the faucet to fill an address up, of either kind. Throws when it does not. An address that is full is no fault. */
export async function askFaucet(
  address: string,
  ask: (url: string, init: RequestInit) => Promise<Response> = fetch,
): Promise<void> {
  const response = await ask(`https://friendbot.stellar.org/?addr=${address}`, {
    credentials: "omit",
    referrerPolicy: "no-referrer",
    signal: AbortSignal.timeout(20_000),
  });
  if (response.ok) return;
  const said = await response.text().catch(() => "");
  if (response.status !== 400 || !/already funded/i.test(said)) throw Error("The faucet did not pay.");
}
