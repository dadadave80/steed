import { expect, test } from "bun:test";
import { createSteedAccounts, PROBLEMS } from "@steed/accounts";
import { rpc as sdk, type Transaction, xdr } from "@stellar/stellar-sdk";
import { SyntheticAuthenticator } from "./authenticator";
import { authHarness, ORIGIN } from "./harness";
import { simulatedRpc } from "./simulated-rpc";

/** Two people on a slow Testnet: what the first one sent has not landed when the second one's turn comes. */
function slow() {
  const rpc = simulatedRpc();
  const { profile } = authHarness({ sponsor: rpc.sponsor });
  const person = () =>
    createSteedAccounts({
      origin: ORIGIN,
      fetch: profile().fetch,
      passkeys: new SyntheticAuthenticator(),
    });
  const send = rpc.server.sendTransaction.bind(rpc.server);
  const sent: Transaction[] = [];
  rpc.server.sendTransaction = async (envelope) => {
    const tx = envelope as Transaction;
    sent.push(tx);
    if (sent.length > 1) return send(tx);
    const hash = xdr.encodeBytes(tx.hash(), "hex");
    return { status: "PENDING", hash, latestLedger: rpc.state.ledger, latestLedgerCloseTime: 0 };
  };
  /** What Stellar says of a transaction that it has not got. */
  const missing = { closeTime: 0, before: async () => {} };
  rpc.server.pollTransaction = async (hash) => {
    if (sent.length === 1) await missing.before();
    return (
      rpc.txs.get(hash) ??
      ({
        status: sdk.Api.GetTransactionStatus.NOT_FOUND,
        txHash: hash,
        latestLedgerCloseTime: missing.closeTime,
      } as sdk.Api.GetMissingTransactionResponse)
    );
  };
  return { rpc, person, sent, missing, land: () => send(sent[0] as Transaction) };
}

test.serial(
  "a second person's company waits until the first one's transaction has landed, and takes the next number",
  async () => {
    const { rpc, person, sent, missing, land } = slow();
    try {
      const [first, second] = [person(), person()];
      await expect(first.createPasskey()).rejects.toThrow(PROBLEMS.PENDING);
      let rule = rpc.rules.get(0);
      // The next ledger closes while the second one waits.
      missing.before = async () => {
        await land();
        rule = rpc.rules.get(0);
      };
      const made = await second.createPasskey();
      expect(made.address).toMatch(/^C/);
      const [one, two] = sent.map((tx) => BigInt(tx.sequence));
      expect(sent).toHaveLength(2);
      expect(two).toBe((one as bigint) + 1n);
      // The first one's company is there too, and its browser finds out. The simulation has room for one owner.
      rpc.rules.set(0, rule as xdr.ScVal);
      const found = await first.reconcile();
      expect(found.type).toBe("create");
      expect(found.address).not.toBe(made.address);
    } finally {
      rpc.stop();
    }
  },
);

test.serial(
  "while the first one's transaction can still land nothing is sent for the second one, who can try again",
  async () => {
    const { rpc, person, sent, missing } = slow();
    try {
      const [first, second] = [person(), person()];
      await expect(first.createPasskey()).rejects.toThrow(PROBLEMS.PENDING);
      const until = Number(sent[0]?.timeBounds?.maxTime);
      missing.closeTime = until;
      await expect(second.createPasskey()).rejects.toThrow(PROBLEMS.BUSY);
      expect(sent).toHaveLength(1);
      expect(second.pendingOperationId).toBeNull();
      // It ran out without landing, so its number is free.
      missing.closeTime = until + 1;
      expect((await second.createPasskey()).address).toMatch(/^C/);
      expect(sent.map((tx) => tx.sequence)).toEqual([sent[0]?.sequence, sent[0]?.sequence] as string[]);
    } finally {
      rpc.stop();
    }
  },
);
