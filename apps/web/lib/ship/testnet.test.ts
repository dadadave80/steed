import { expect, test } from "bun:test";
import { Keypair, type rpc, StrKey, xdr } from "@stellar/stellar-sdk";
import { askFaucet, balanceOf } from "./testnet";

const smart = StrKey.encodeContract(Buffer.alloc(32, 7));
const ordinary = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 7));

test("an address's XLM is read from Stellar for both kinds, and an unknown address is not zero", async () => {
  const account = (balance: bigint) =>
    xdr.LedgerEntryData.account(
      new xdr.AccountEntry({
        accountId: ordinary.xdrAccountId(),
        balance,
        seqNum: 1n,
        numSubEntries: 0,
        inflationDest: null,
        flags: 0,
        homeDomain: "",
        thresholds: Buffer.from([1, 0, 0, 0]),
        signers: [],
        ext: xdr.AccountEntryExt.v0(),
      }),
    );
  const server = (answers: { entries?: xdr.LedgerEntryData[]; sac?: string }) =>
    ({
      getLedgerEntries: async () => ({ entries: (answers.entries ?? []).map((val) => ({ val })) }),
      getSACBalance: async () => ({ balanceEntry: answers.sac && { amount: answers.sac } }),
    }) as unknown as rpc.Server;
  expect(await balanceOf(ordinary.publicKey(), server({ entries: [account(75n)] }))).toBe(75n);
  expect(await balanceOf(ordinary.publicKey(), server({}))).toBeNull();
  expect(await balanceOf(smart, server({ sac: "9007199254740993" }))).toBe(9007199254740993n);
  expect(await balanceOf(smart, server({}))).toBeNull();
  const silent = { getSACBalance: () => Promise.reject(Error("down")) } as unknown as rpc.Server;
  await expect(balanceOf(smart, silent)).rejects.toThrow("down");
});

test("the faucet is asked without this page's address, and a full account is no fault", async () => {
  const asked: [string, RequestInit][] = [];
  const says = (status: number, body = "") =>
    askFaucet(smart, async (url, init) => {
      asked.push([url, init]);
      return new Response(body, { status });
    });
  await says(200);
  await says(400, '{"detail":"account already funded to starting balance"}');
  for (const [status, body] of [
    [400, "bad address"],
    [429, "already funded"],
    [503, ""],
  ] as const)
    await expect(says(status, body)).rejects.toThrow("did not pay");
  expect(asked[0]?.[0]).toBe(`https://friendbot.stellar.org/?addr=${smart}`);
  expect(asked[0]?.[1]).toMatchObject({ credentials: "omit", referrerPolicy: "no-referrer" });
});
