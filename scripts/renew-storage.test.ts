import { expect, test } from "bun:test";
import {
  Address,
  rpc,
  SorobanDataBuilder,
  StrKey,
  type TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import { samplePin } from "../apps/web/lib/samples";
import { PASSPHRASE } from "../packages/provision/src/release";
import { checkStorage, HOSTED, type Reader } from "./renew-storage";

const sym = xdr.ScVal.scvSymbol;
const contractOf = (n: number) => StrKey.encodeContract(Buffer.alloc(32, n));

/** The two settlements with their verifiers, and every record, in memory. */
function world(until: (id: string) => number | undefined = () => 300_000) {
  const cores = [samplePin.core, HOSTED];
  const priced: { life: number; entries: number }[] = [];
  const instance = (address: string) => {
    const core = cores.indexOf(address);
    const verifier = (n: number) => Address.fromString(contractOf(n + 2 * core)).toScVal();
    const config = xdr.ScVal.scvMap(
      [
        { key: "flight", val: verifier(1) },
        { key: "payments", val: verifier(2) },
      ].map(({ key, val }) => new xdr.ScMapEntry({ key: sym(key), val })),
    );
    return {
      type: "contractData",
      contractData: {
        val: xdr.ScVal.scvContractInstance(
          new xdr.ScContractInstance({
            executable: xdr.ContractExecutable.contractExecutableWasm(
              Buffer.alloc(32, core < 0 ? 9 : 8),
            ),
            storage:
              core < 0
                ? []
                : [new xdr.ScMapEntry({ key: xdr.ScVal.scvVec([sym("Config")]), val: config })],
          }),
        ),
      },
    };
  };
  const only = {
    getNetwork: async () => ({ passphrase: PASSPHRASE, protocolVersion: "30" }),
    getLedgerEntries: async (...keys: xdr.LedgerKey[]) => ({
      latestLedger: 100_000,
      entries: keys.flatMap((key) => {
        const isInstance =
          key.type === "contractData" && key.contractData.key.type === "scvLedgerKeyContractInstance";
        const address =
          key.type === "contractData" ? Address.fromScAddress(key.contractData.contract).toString() : "";
        const liveUntilLedgerSeq = until(isInstance ? address : key.type);
        return liveUntilLedgerSeq === undefined
          ? []
          : [{ key, val: isInstance ? instance(address) : { type: key.type }, liveUntilLedgerSeq }];
      }),
    }),
    simulateTransaction: async (tx: ReturnType<TransactionBuilder["build"]>) => {
      const op = tx.operations[0]!;
      expect(op.type).toBe("extendFootprintTtl");
      expect(tx.signatures).toHaveLength(0);
      const data = tx.toEnvelope().value.tx.ext as unknown as {
        sorobanData: xdr.SorobanTransactionData;
      };
      priced.push({
        life: (op as { extendTo: number }).extendTo,
        entries: data.sorobanData.resources.footprint.readOnly.length,
      });
      return {
        latestLedger: 1,
        transactionData: new SorobanDataBuilder(),
        minResourceFee: "9999900",
        events: [],
        _parsed: true,
      };
    },
  };
  // Whatever else the check might call is not there, so it would throw.
  return { server: only as unknown as Reader, priced };
}

test("check · names each entry once, the renewal line, the end and the cost", async () => {
  const w = world((id) => (id === HOSTED ? 290_000 : 300_000));
  const text = await checkStorage(w.server, Date.UTC(2026, 11, 29));
  expect(text).toContain("Nothing was sent");
  expect(text).toContain("settlement of the hosted app: 190000 left, until 2027-01-08 23:53 UTC");
  // 10,000 ledgers above the line, at five seconds each.
  expect(text).toContain("From about 2026-12-29 13:53 UTC the next v1 call must pay");
  expect(text).toContain("8 entries, 1.0000 XLM");
  expect(text).toContain("16 entries, 1.0000 XLM");
  // Two contracts, four verifiers and two codes, then six jobs and their ten results.
  expect(w.priced.map((p) => p.entries)).toEqual([8, 8, 16, 16]);
  expect(w.priced.map((p) => p.life)).toEqual([360_000, 1_036_800, 360_000, 1_036_800]);
});

test("check · an entry with enough life is not priced", async () => {
  const w = world(() => 500_000);
  expect(await checkStorage(w.server)).toContain("Renewing to 360000 ledgers: 0 entries, 0.0000 XLM");
  expect(w.priced.map((p) => p.life)).toEqual([1_036_800, 1_036_800]);
});

test("check · a missing or archived entry is said", async () => {
  await expect(
    checkStorage(world((id) => (id === HOSTED ? undefined : 300_000)).server),
  ).rejects.toThrow("does not hold settlement of the hosted app");
  await expect(
    checkStorage(world((id) => (id === "contractCode" ? 99_999 : 300_000)).server),
  ).rejects.toThrow("is archived");
});

test("check · the script has no key and no way to send", async () => {
  const source = await Bun.file(`${import.meta.dir}/renew-storage.ts`).text();
  expect(source).not.toMatch(
    /sendTransaction|submitTransaction|Keypair|\.sign\(|friendbot|requestFunding|fetch\(/i,
  );
  expect(source).not.toContain("confirm-testnet-writes");
  expect(rpc.Server.prototype.sendTransaction).toBeFunction();
  const run = Bun.spawnSync(["bun", "--no-env-file", `${import.meta.dir}/renew-storage.ts`]);
  expect(run.stdout.toString()).toContain("cannot send anything");
});
