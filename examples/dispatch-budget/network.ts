// SPDX-License-Identifier: GPL-3.0-only
import { strict as assert } from "node:assert";
import { asHex } from "@steed/chain";
import { TESTNET, XLM } from "@steed/schema";
import {
  BASE_FEE,
  type Keypair,
  rpc,
  type Transaction,
  TransactionBuilder,
  type xdr,
} from "@stellar/stellar-sdk";
import { testnetServer } from "../../packages/provision/src/health";

export const server = testnetServer();

export async function build(signer: Keypair, ...ops: xdr.Operation[]) {
  const source = await server.getAccount(signer.publicKey());
  assert.equal(source.accountId(), signer.publicKey());
  const builder = new TransactionBuilder(source, { fee: BASE_FEE, networkPassphrase: TESTNET });
  for (const op of ops) builder.addOperation(op);
  return builder.setTimeout(90).build();
}

export async function confirmed(hash: string) {
  for (let i = 0; i < 25; i++) {
    const result = await server.getTransaction(hash);
    if (result.status === rpc.Api.GetTransactionStatus.NOT_FOUND) {
      await Bun.sleep(1500);
      continue;
    }
    assert(
      result.status === rpc.Api.GetTransactionStatus.SUCCESS &&
        result.txHash === hash &&
        !result.feeBump,
    );
    const envelope = TransactionBuilder.fromXDR(result.envelopeXdr, TESTNET);
    assert(
      result.resultXdr.result.type === "txSuccess" &&
        asHex(envelope.hash()) === hash &&
        result.ledger <= result.latestLedger,
    );
    return result;
  }
  throw Error("No confirmation");
}

/** For this exercise's disposable identities only. No supplied XDR or account secrets. */
export async function signExample(signer: Keypair, tx: Transaction) {
  assert(tx.source === signer.publicKey() && tx.networkPassphrase === TESTNET && !tx.signatures.length);
  const op = tx.operations[0];
  if (op?.type === "invokeHostFunction") {
    assert(tx.operations.length === 1);
    const simulation = await server.simulateTransaction(tx);
    assert(rpc.Api.isSimulationSuccess(simulation) && !rpc.Api.isSimulationRestore(simulation));
    tx = rpc.assembleTransaction(tx, simulation).build();
    const actual = tx.operations[0];
    assert(actual?.type === "invokeHostFunction" && actual.func.equals(op.func) && !actual.source);
    const worker =
      op.func.type === "hostFunctionTypeInvokeContract" &&
      op.func.invokeContract.functionName.toString() === "pay_once";
    const auth = actual.auth ?? [];
    assert.equal(auth.length, worker ? 1 : 0);
    const entry = auth[0];
    if (worker) {
      assert(
        entry?.credentials.type === "sorobanCredentialsSourceAccount" &&
          entry.rootInvocation.function.type === "sorobanAuthorizedFunctionTypeContractFn" &&
          op.func.type === "hostFunctionTypeInvokeContract" &&
          entry.rootInvocation.function.contractFn.equals(op.func.invokeContract) &&
          entry.rootInvocation.subInvocations.length === 0,
      );
    }
  } else assert(tx.operations.every((o) => o.type === "createAccount"));
  const upload =
    op?.type === "invokeHostFunction" && op.func.type === "hostFunctionTypeUploadContractWasm";
  assert(BigInt(tx.fee) <= (upload ? 5n : 1n) * XLM);
  tx.sign(signer);
  const hash = asHex(tx.hash());
  const sent = await server.sendTransaction(tx);
  assert(sent.hash === hash && (sent.status === "PENDING" || sent.status === "DUPLICATE"));
  const result = await confirmed(hash);
  assert(TransactionBuilder.fromXDR(result.envelopeXdr, TESTNET).toXDR() === tx.toXDR());
  return result;
}

export async function denied(signer: Keypair, operation: xdr.Operation, code: number) {
  const sim = await server.simulateTransaction(await build(signer, operation));
  assert(rpc.Api.isSimulationError(sim) && sim.error.includes(`Error(Contract, #${code})`));
}
