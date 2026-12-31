// What Stellar itself has of a transaction or an account, read back byte by byte, to search it for an address or a key.
import assert from "node:assert/strict";
import { StrKey } from "@stellar/stellar-sdk";
import { TESTNET } from "../../../packages/accounts/src/protocol";

/** Everything that Stellar keeps of a transaction: its envelope with every signature and authorization, and its effects. */
export async function onStellar(hash: string): Promise<Buffer> {
  for (let left = 30; ; left--) {
    const response = await fetch(TESTNET.rpcUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getTransaction", params: { hash } }),
    });
    const { result } = (await response.json()) as { result?: { [part: string]: unknown } };
    const { envelopeXdr, resultXdr, resultMetaXdr } = result ?? {};
    if (typeof envelopeXdr === "string" && typeof resultMetaXdr === "string")
      return Buffer.concat(
        [envelopeXdr, String(resultXdr ?? ""), resultMetaXdr].map((part) => Buffer.from(part, "base64")),
      );
    assert(left, `Stellar does not show ${hash}`);
    await Bun.sleep(1000);
  }
}
/** Every transaction that names this account, from Stellar's own list. Null when there is no such account. */
export async function listOf(
  address: string,
): Promise<{ hash: string; by: string; envelope: Buffer }[] | null> {
  const url = `https://horizon-testnet.stellar.org/accounts/${address}/transactions?limit=200&include_failed=true`;
  const response = await fetch(url);
  if (response.status === 404) return null;
  assert(response.ok, `The list of transactions answered ${response.status}`);
  const said = (await response.json()) as {
    _embedded: { records: { hash: string; source_account: string; envelope_xdr: string }[] };
  };
  return said._embedded.records.map(({ hash, source_account: by, envelope_xdr }) => {
    return { hash, by, envelope: Buffer.from(envelope_xdr, "base64") };
  });
}
/** The bytes that an address is on the ledger. */
export const raw = (address: string) =>
  Buffer.from(
    address.startsWith("C") ? StrKey.decodeContract(address) : StrKey.decodeEd25519PublicKey(address),
  );
