import { spyOn } from "bun:test";
import { TESTNET } from "@steed/accounts";
import {
  Account,
  Address,
  contract,
  hash,
  Keypair,
  rpc,
  SorobanDataBuilder,
  StrKey,
  type Transaction,
  xdr,
} from "@stellar/stellar-sdk";
import { createDefaultContext, parseSignerScVal } from "smart-account-kit";
import { Client, type ContextRule } from "smart-account-kit-bindings";
import { createTestnetSponsor } from "../src";

const spec = new Client({
  contractId: TESTNET.webauthnVerifierAddress,
  networkPassphrase: TESTNET.networkPassphrase,
  rpcUrl: TESTNET.rpcUrl,
}).spec;

function rule(id: number, signer: xdr.ScVal) {
  const obj: ContextRule = {
    id,
    name: "Owner",
    context_type: createDefaultContext(),
    valid_until: null,
    signers: [parseSignerScVal(signer)],
    signer_ids: [id],
    policies: [],
    policy_ids: [],
  };
  return spec.nativeToScVal(obj, spec.getFunc("get_context_rule").outputs[0]!);
}

function fakeAuthorization(func: xdr.HostFunction) {
  const isCreate = func.type === "hostFunctionTypeCreateContractV2";
  if (!isCreate && func.type !== "hostFunctionTypeInvokeContract") throw Error("Unexpected call");
  const actor = isCreate
    ? Address.fromString(TESTNET.deployer).toScAddress()
    : func.invokeContract.contractAddress;
  const credentials = new xdr.SorobanAddressCredentials({
    address: actor,
    nonce: 52n,
    signatureExpirationLedger: 0,
    signature: xdr.ScVal.scvVoid(),
  });
  const fn = isCreate
    ? xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeCreateContractV2HostFn(
        func.createContractV2,
      )
    : xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(func.invokeContract);
  return new xdr.SorobanAuthorizationEntry({
    credentials: isCreate
      ? xdr.SorobanCredentials.sorobanCredentialsAddress(credentials)
      : xdr.SorobanCredentials.sorobanCredentialsAddressV2(credentials),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({ function: fn, subInvocations: [] }),
  });
}

/** Simulated contract reads and confirmations. No RPC, browser, or real wallet writes. */
export function simulatedRpc() {
  const rules = new Map<number, xdr.ScVal>();
  const txs = new Map<string, rpc.Api.GetTransactionResponse>();
  const source = Keypair.random();
  const state = {
    ledger: 4500000,
    next: 1,
    accountCode: String(TESTNET.accountWasmHash),
    verifierCode: String(TESTNET.verifierWasmHash),
    delayed: false,
  };
  const server = new rpc.Server("https://offline.invalid");
  function execute(func: xdr.HostFunction, write: boolean) {
    if (func.type === "hostFunctionTypeCreateContractV2") {
      const creation = func.createContractV2;
      const primary = creation.constructorArgs[0];
      if (primary?.type !== "scvVec" || !primary.vec?.[0]) throw Error("Missing primary");
      const preimage = xdr.HashIdPreimage.envelopeTypeContractId(
        new xdr.HashIdPreimageContractId({
          networkId: hash(Buffer.from(TESTNET.networkPassphrase)),
          contractIdPreimage: creation.contractIdPreimage,
        }),
      );
      const address = StrKey.encodeContract(hash(preimage.toXdr()));
      if (write) rules.set(0, rule(0, primary.vec[0]));
      return Address.fromString(address).toScVal();
    }
    if (func.type !== "hostFunctionTypeInvokeContract") throw Error("Unexpected call");
    const { args, functionName } = func.invokeContract;
    if (functionName.toString() === "get_context_rules_count") return xdr.ScVal.scvU32(rules.size);
    if (functionName.toString() === "add_context_rule") {
      const keys = args[3];
      if (keys?.type !== "scvVec" || !keys.vec?.[0]) throw Error("Missing backup");
      const added = rule(state.next, keys.vec[0]);
      if (write) rules.set(state.next++, added);
      return added;
    }
    if (args[0]?.type !== "scvU32") throw Error("Expected context rule id");
    const id = args[0].u32;
    if (functionName.toString() === "get_context_rule") return rules.get(id);
    if (functionName.toString() === "remove_context_rule") {
      if (write) rules.delete(id);
      return xdr.ScVal.scvVoid();
    }
    throw Error("Unexpected management call");
  }

  const mocks = [
    spyOn(rpc.Server.prototype, "getNetwork").mockImplementation(async () => ({
      passphrase: TESTNET.networkPassphrase,
      protocolVersion: "30",
    })),
    spyOn(rpc.Server.prototype, "getAccount").mockImplementation(
      async () => new Account(source.publicKey(), String(state.ledger)),
    ),
    spyOn(rpc.Server.prototype, "getLatestLedger").mockImplementation(
      async () => ({ sequence: state.ledger }) as rpc.Api.GetLatestLedgerResponse,
    ),
    spyOn(rpc.Server.prototype, "getContractWasmByHash").mockResolvedValue(new Uint8Array()),
    spyOn(contract.Spec, "fromWasm").mockReturnValue(spec),
    spyOn(rpc.Server.prototype, "getContractData").mockImplementation(async (id) => {
      const code =
        String(id) === TESTNET.webauthnVerifierAddress ? state.verifierCode : state.accountCode;
      const executable = xdr.ContractExecutable.contractExecutableWasm(xdr.decodeBytes(code, "hex"));
      return {
        val: {
          type: "contractData",
          contractData: {
            val: { type: "scvContractInstance", instance: { executable } },
          },
        },
      } as rpc.Api.LedgerEntryResult;
    }),
    spyOn(rpc.Server.prototype, "getTransaction").mockImplementation(async (id) => {
      const tx = txs.get(id);
      if (!tx) throw Error("Unknown transaction");
      return tx;
    }),
    spyOn(rpc.Server.prototype, "pollTransaction").mockImplementation(async (id) => {
      if (state.delayed)
        return { status: rpc.Api.GetTransactionStatus.NOT_FOUND } as rpc.Api.GetTransactionResponse;
      const tx = txs.get(id);
      if (!tx) throw Error("Unknown transaction");
      return tx;
    }),
    spyOn(rpc.Server.prototype, "simulateTransaction").mockImplementation(async (tx, _, mode) => {
      const operation = (tx as Transaction).operations[0];
      if (operation?.type !== "invokeHostFunction") throw Error("Unexpected operation");
      const { func, auth } = operation;
      const retval = execute(func, false);
      const base = { _parsed: true, events: [], latestLedger: state.ledger, id: "test" };
      if (!retval) return { ...base, error: "HostError: Error(Contract, #3000)" };
      const read =
        func.type === "hostFunctionTypeInvokeContract" &&
        func.invokeContract.functionName.toString().startsWith("get_context_rule");
      if (mode === "enforce" && auth?.length !== 1) throw Error("Unsigned operation");
      return {
        ...base,
        transactionData: new SorobanDataBuilder().setResourceFee(1000),
        minResourceFee: "1000",
        result: { auth: read ? [] : auth?.length ? auth : [fakeAuthorization(func)], retval },
      };
    }),
  ];

  // Inject the only submission method into the fee source. It never reaches the network.
  server.sendTransaction = async (envelope) => {
    const tx = envelope as Transaction;
    const op = tx.operations[0];
    if (
      op?.type !== "invokeHostFunction" ||
      tx.signatures.length !== 1 ||
      !source.verify(tx.hash(), tx.signatures[0]!.signature.toBytes())
    )
      throw Error("Bad sponsored envelope");
    const id = xdr.encodeBytes(tx.hash(), "hex");
    const returnValue = execute(op.func, true);
    state.ledger++;
    txs.set(id, {
      status: rpc.Api.GetTransactionStatus.SUCCESS,
      txHash: id,
      feeBump: false,
      resultXdr: { result: { type: "txSuccess" } },
      ledger: state.ledger,
      envelopeXdr: tx.toEnvelope(),
      returnValue,
    } as rpc.Api.GetTransactionResponse);
    return { status: "PENDING", hash: id, latestLedger: state.ledger, latestLedgerCloseTime: 0 };
  };

  return {
    server,
    rules,
    txs,
    state,
    sponsor: createTestnetSponsor({ feePayer: source, maxFeeStroops: 1500, server }),
    stop() {
      for (const mock of mocks) mock.mockRestore();
    },
  };
}
