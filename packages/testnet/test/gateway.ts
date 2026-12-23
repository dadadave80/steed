import type { Call } from "@steed/engine";
import { rawDigest } from "@steed/schema";
import { Contract, rpc, StrKey, Transaction, xdr } from "@stellar/stellar-sdk";
import { address, bytes, dataKey, sha } from "../../sdk/src/storage.ts";
import { data } from "../../sdk/test/fixture.ts";
import { createTestnetLedger, type FundingGateway } from "../src/index.ts";
import type { Fixture } from "./fixture.ts";

const code = new Uint8Array([0, 97, 115, 109, 3]);
const policy = new Uint8Array([0, 97, 115, 109, 4]);
const replacement = new Uint8Array([0, 97, 115, 109, 5]);
export const gateway: FundingGateway = {
  address: StrKey.encodeContract(new Uint8Array(32).fill(17)),
  wasmHash: sha(code),
  policyHash: sha(policy),
};
export const upgraded = { ...gateway, policyHash: sha(replacement) };

const codeKey = (digest: string) =>
  xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: rawDigest(digest) }));
const wasm = (blob: Uint8Array, digest = sha(blob)) =>
  xdr.LedgerEntryData.contractCode(
    new xdr.ContractCodeEntry({
      ext: xdr.ContractCodeEntryExt.v0(),
      hash: rawDigest(digest),
      code: blob,
    }),
  );
const contract = gateway.address;
const instanceKey = new Contract(contract).getFootprint();
const tag = xdr.ScVal.scvExecutableTag("admission");
const tagKey = dataKey(contract, tag);
const keys = (policyHash: string) => [
  instanceKey,
  codeKey(gateway.wasmHash),
  tagKey,
  codeKey(policyHash),
];

export function admission(f: Fixture) {
  const controls = {
    reads: 0,
    offline: false,
    upgraded: false,
    wrongCode: false,
    wrongPolicy: false,
    wrongTag: false,
    reference: false,
    wrongInstance: false,
    expired: false,
    missing: false,
    incompleteFootprint: false,
  };
  const { server } = f.options;
  const read = server.getLedgerEntries;
  const simulate = server.simulateTransaction;
  server.getLedgerEntries = async (...requested) => {
    if (!requested.some((key) => key.equals(instanceKey))) return read(...requested);
    controls.reads++;
    if (controls.offline) throw Error("No gateway access");
    const active = controls.upgraded ? replacement : policy;
    const hash = sha(active);
    const executable = controls.reference
      ? xdr.ContractExecutable.contractExecutableExternalRef(
          new xdr.ContractExecutableExternalRef({
            executableOwner: address(contract),
            tag: "admission",
          }),
        )
      : xdr.ContractExecutable.contractExecutableWasm(
          rawDigest(controls.wrongInstance ? hash : gateway.wasmHash),
        );
    const entries = [
      data(
        contract,
        xdr.ScVal.scvLedgerKeyContractInstance(),
        xdr.ScVal.scvContractInstance(new xdr.ScContractInstance({ executable, storage: null })),
      ),
      wasm(controls.wrongCode ? active : code, gateway.wasmHash),
      data(contract, tag, bytes(controls.wrongTag ? gateway.wasmHash : hash)),
      wasm(controls.wrongPolicy ? code : active, hash),
    ];
    const latestLedger = f.controls.ledger;
    const available = keys(hash)
      .map((key, i) => ({
        key,
        val: entries[i]!,
        lastModifiedLedgerSeq: latestLedger,
        liveUntilLedgerSeq: latestLedger + (controls.expired ? -1 : 1000),
      }))
      .reverse();
    if (controls.missing) available.pop();
    return {
      entries: available.filter((item) => requested.some((k) => k.equals(item.key))),
      latestLedger,
    };
  };
  server.simulateTransaction = async (tx, resources, mode) => {
    const result = await simulate(tx, resources, mode);
    const op = tx instanceof Transaction && tx.operations[0];
    if (
      op &&
      op.type === "invokeHostFunction" &&
      op.func.type === "hostFunctionTypeInvokeContract" &&
      op.func.invokeContract.contractAddress.equals(address(contract)) &&
      rpc.Api.isSimulationSuccess(result)
    ) {
      const footprint = keys(controls.upgraded ? upgraded.policyHash : gateway.policyHash);
      if (controls.incompleteFootprint) footprint.pop();
      result.transactionData.setReadOnly(footprint);
    }
    return result;
  };
  function withPin(pin: FundingGateway = gateway) {
    const ledger = createTestnetLedger({ ...f.options, gateway: pin });
    const queued = (id: string, ...calls: Call[]) =>
      ledger.perform({ id, calls, history: [], context: f.context() });
    // Standalone SDK calls have no route recorded by an API.
    const perform = (id: string, ...calls: Call[]) => {
      const { fundingRoute: _, ...context } = f.context();
      return ledger.perform({ id, calls, history: [], context });
    };
    return { ledger, perform, queued };
  }
  return { ...withPin(), withPin, controls };
}
