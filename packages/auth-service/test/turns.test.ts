import { expect, test } from "bun:test";
import { createSteedAccounts, PROBLEMS } from "@steed/accounts";
import { Keypair, rpc as sdk, type Transaction, xdr } from "@stellar/stellar-sdk";
import { createTestnetSponsor, type LastSent } from "../src";
import { SyntheticAuthenticator } from "./authenticator";
import { authHarness, ORIGIN } from "./harness";
import { simulatedRpc } from "./simulated-rpc";

/**
 * Two people on a slow Testnet: what the first one sent has not landed when the second one's turn comes. copies: every
 * person is served by another copy of the server, or by one that has started again since.
 */
function slow(copies = false) {
  const payer = Keypair.random();
  const rpc = simulatedRpc(payer);
  let kept: LastSent | null = null;
  const last = {
    get: async () => kept,
    async put(sent: LastSent) {
      kept = sent;
    },
  };
  const copy = () =>
    createTestnetSponsor({ feePayer: payer, maxFeeStroops: 1500, server: rpc.server, last });
  let serves = copies ? copy() : rpc.sponsor;
  const { profile } = authHarness({ sponsor: (request) => serves(request) });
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
  return {
    ...{ rpc, person, sent, missing },
    land: () => send(sent[0] as Transaction),
    startAgain() {
      if (copies) serves = copy();
    },
  };
}

for (const [where, copies] of [
  ["", false],
  [", also on another copy of the server", true],
] as const)
  test.serial(
    `a second person's company waits until the first one's transaction has landed, and takes the next number${where}`,
    async () => {
      const { rpc, person, sent, missing, land, startAgain } = slow(copies);
      try {
        const [first, second] = [person(), person()];
        await expect(first.createPasskey()).rejects.toThrow(PROBLEMS.PENDING);
        let rule = rpc.rules.get(0);
        startAgain();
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

for (const [where, copies] of [
  ["", false],
  [", also on another copy of the server", true],
] as const)
  test.serial(
    `while the first one's transaction can still land nothing is sent for the second one, who can try again${where}`,
    async () => {
      const { rpc, person, sent, missing, startAgain } = slow(copies);
      try {
        const [first, second] = [person(), person()];
        await expect(first.createPasskey()).rejects.toThrow(PROBLEMS.PENDING);
        startAgain();
        const until = Number(sent[0]?.timeBounds?.maxTime);
        missing.closeTime = until;
        await expect(second.createPasskey()).rejects.toThrow(PROBLEMS.BUSY);
        expect(sent).toHaveLength(1);
        expect(second.pendingOperationId).toBeNull();
        // It ran out without landing, so its number is free.
        missing.closeTime = until + 1;
        expect((await second.createPasskey()).address).toMatch(/^C/);
        expect(sent.map((tx) => tx.sequence)).toEqual([
          sent[0]?.sequence,
          sent[0]?.sequence,
        ] as string[]);
      } finally {
        rpc.stop();
      }
    },
  );
