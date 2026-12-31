import { expect, test } from "bun:test";
import { toInvocation } from "@steed/chain";
import { TESTNET } from "@steed/schema";
import {
  Account,
  Address,
  type rpc,
  SorobanDataBuilder,
  StrKey,
  Transaction,
  xdr,
} from "@stellar/stellar-sdk";
import { type FixtureOptions, fixture, forget, pin } from "../../sdk/test/fixture";
import { simulateRepeat } from "../src/replay";

const response = { _parsed: true, id: "local-fixture", latestLedger: 56, events: [] };
const rejection = { ...response, error: "HostError: Error(Contract, #9)\n\nEvent log (newest first):" };
function diagnostic(code: number, id = pin.core) {
  return new xdr.DiagnosticEvent({
    inSuccessfulContractCall: false,
    event: new xdr.ContractEvent({
      ext: xdr.ExtensionPoint.v0(),
      type: xdr.ContractEventType.diagnostic,
      contractId: new xdr.ContractId(StrKey.decodeContract(id)),
      body: xdr.ContractEventBody.v0(
        new xdr.ContractEventV0({
          topics: [xdr.ScVal.scvSymbol("error"), xdr.ScVal.scvError(xdr.ScError.sceContract(code))],
          data: xdr.ScVal.scvVoid(),
        }),
      ),
    }),
  });
}

function session(options: FixtureOptions = {}, result: rpc.Api.SimulateTransactionResponse = rejection) {
  const f = fixture({ source: "contract", ...options });
  const seen = { accounts: 0, simulated: 0 };
  const reader: Parameters<typeof simulateRepeat>[0] = {
    ...f.reader,
    async getAccount(address) {
      expect(address).toBe(pin.worker);
      seen.accounts++;
      return new Account(address, "32");
    },
    async simulateTransaction(tx, opts, mode) {
      seen.simulated++;
      expect(opts).toBeUndefined();
      expect(mode).toBe("enforce");
      expect(tx.signatures).toHaveLength(0);
      if (!(tx instanceof Transaction)) throw Error();
      expect(tx.networkPassphrase).toBe(TESTNET);
      expect(tx.source).toBe(pin.worker);
      expect(tx.operations).toHaveLength(1);
      const op = tx.operations[0]!;
      if (op.type !== "invokeHostFunction" || op.func.type !== "hostFunctionTypeInvokeContract")
        throw Error();
      expect(op.source).toBeUndefined();
      expect(op.auth ?? []).toHaveLength(0);
      const fn = op.func.invokeContract;
      expect(Address.fromScAddress(fn.contractAddress).toString()).toBe(pin.core);
      expect(fn.functionName.toString()).toBe("claim");
      expect(fn.args.map((a) => a.toXdr("hex"))).toEqual(toInvocation(f.action).args);
      return result;
    },
  };
  return { seen, reader, bundle: f.bundle, run: () => simulateRepeat(reader, pin, f.bundle) };
}

test("the submitted partial or repaired claim is repeated byte for byte in one unsigned simulation", async () => {
  for (const prior of [false, true]) {
    const f = session({ prior, feeBump: true }, { ...rejection, events: [diagnostic(9)] });
    expect(await f.run()).toEqual({ error: 9, ledger: 56 });
    expect(f.seen).toEqual({ accounts: 1, simulated: 1 });
  }
});

test("ambiguous, wrong, outdated and unexpectedly successful responses cannot report a zero award", async () => {
  const estimate = { transactionData: new SorobanDataBuilder(), minResourceFee: "12" };
  const success = { ...response, ...estimate, result: { auth: [], retval: xdr.ScVal.scvBool(true) } };
  for (const result of [
    { ...rejection, latestLedger: 1 },
    { ...rejection, error: "HostError: Error(Contract, #90)" },
    { ...rejection, error: "HostError: Error(Contract, #8)\nError(Contract, #9)" },
    { ...rejection, error: "RPC unavailable" },
    { ...rejection, events: [diagnostic(8)] },
    { ...rejection, events: [diagnostic(9, pin.mission.verifier)] },
    success,
    { ...success, restorePreamble: estimate },
  ]) {
    const f = session({}, result);
    await expect(f.run()).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
    expect(f.seen.simulated).toBe(1);
  }
});

test("a contract record without its transaction cannot stand in for the submitted proof", async () => {
  const f = session();
  f.reader.getTransaction = forget();
  await expect(f.run()).rejects.toMatchObject({ code: "HISTORY_UNAVAILABLE" });
  expect(f.seen).toEqual({ accounts: 0, simulated: 0 });
});

test("the payment receipt and original settlement are checked before any simulation", async () => {
  for (const options of [
    { source: "simulator" },
    { source: "observer" },
    { close: true },
    { historical: true },
    { mutation: "network" },
    { mutation: "code" },
    { mutation: "credit" },
    { mutation: "missing" },
    { mutation: "key" },
  ] as const) {
    const f = session(options);
    await expect(f.run()).rejects.toThrow();
    expect(f.seen).toEqual({ accounts: 0, simulated: 0 });
  }
  const f = session();
  f.bundle.proof!.proof.pi_a[0] = "99";
  await expect(f.run()).rejects.toThrow();
  expect(f.seen).toEqual({ accounts: 0, simulated: 0 });
});
