// SPDX-License-Identifier: GPL-3.0-only
import { strict as assert } from "node:assert";
import { asHex, jobId, paymentTicket, planValue, termsHash } from "@steed/chain";
import { digest, rawDigest, TESTNET, XLM } from "@steed/schema";
import { type DispatchReport, dispatchAddress, dispatchBudget } from "@steed/sdk/dispatch";
import { confirmedInvocation, ledgerTimestamp, testnetRpc, transferEffect } from "@steed/sdk/rpc";
import {
  Address,
  hash,
  Keypair,
  nativeToScVal,
  type rpc,
  StrKey,
  scValToNative,
  Transaction,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import { samplePin } from "../../apps/web/lib/samples";
import { dispatchABI } from "../../packages/sdk/src/dispatch-spec";
import { confirmed, server } from "./network";

const address = (s: string) => new Address(s).toScVal();

function effects(tx: rpc.Api.GetSuccessfulTransactionResponse, success: xdr.Hash) {
  const meta = tx.resultMetaXdr;
  assert(meta.type === "v4" && meta.value.operations.length === 1 && meta.value.sorobanMeta);
  const { events, changes } = meta.value.operations[0]!;
  const returnValue = meta.value.sorobanMeta.returnValue ?? xdr.ScVal.scvVoid();
  const committed = new xdr.InvokeHostFunctionSuccessPreImage({ events, returnValue });
  assert.equal(asHex(hash(committed.toXdr())), success.toXdr("hex"));
  assert(!tx.returnValue || tx.returnValue.equals(returnValue));
  return {
    events,
    changes,
    returnValue,
    ledger: tx.ledger,
    closedAt: ledgerTimestamp(tx.createdAt),
    hash: tx.txHash,
  };
}

const lifecycle = [
  ["deploy", 0],
  ["topUp", 144],
  ["grant", 0],
  ["launch", 44],
  ["pay_once", 10],
  ["claim", 1],
  ["stop", 0],
  ["close", 33],
  ["cancel", 0],
  ["withdraw", 133],
] as const;

export async function checkReport(report: DispatchReport) {
  const { budget, core, dispatcher, transactions, planIds, final } = report;
  assert(report.network === "testnet" && core === samplePin.core);
  assert.deepEqual(budget, dispatchAddress(samplePin, budget.owner));
  const current = await dispatchBudget(samplePin, budget, server).read();
  assert(current.ledger >= final.ledger && current.ledgerTime >= final.ledgerTime);
  assert.deepEqual({ ...current, ledger: final.ledger, ledgerTime: final.ledgerTime }, final);
  assert(
    final.used === 1 &&
      final.generation === 1 &&
      final.balance === "0" &&
      final.cap === "1000000000" &&
      final.committed === "440000000" &&
      final.cancelled &&
      final.dispatcher === dispatcher,
  );
  assert.deepEqual(
    final.plans.map((p) => p.source),
    ["contract", "simulator", "contract"],
  );
  assert.deepEqual(
    final.plans.map((p) => jobId(core, budget.address, p.nonce)),
    planIds,
  );
  const id = planIds[0]!;
  const first = final.plans[0]!;
  const pin = { ...samplePin, sponsor: budget.address, payee: first.operator, worker: dispatcher };
  const ledger = testnetRpc(server, pin);
  const job = await ledger.readJob(id);
  assert(
    job.revoked &&
      job.closed &&
      job.count === 1 &&
      job.mask === 1 &&
      job.revision === 2 &&
      termsHash(id, first) === asHex(job.terms),
  );
  const paid = await ledger.readReceipt(id, 1);
  const closed = await ledger.readReceipt(id, 2);
  assert(paid.delta === XLM && paid.paid === XLM && paid.principal === 10n * XLM && !paid.closed);
  assert(
    closed.closed &&
      closed.delta === 0n &&
      closed.refunded === 3n * XLM &&
      closed.principal_back === 30n * XLM,
  );
  assert.equal(transactions.length, lifecycle.length);
  let previous = 0;
  for (const [i, [method, units]] of lifecycle.entries()) {
    const row = transactions[i]!;
    const amount = BigInt(units) * XLM;
    assert(
      row.method === method && digest.safeParse(row.hash).success && row.stroops === String(amount),
    );
    const tx = await confirmed(row.hash);
    assert(tx.ledger === row.ledger && previous < tx.ledger && tx.ledger <= final.ledger);
    previous = tx.ledger;
    const signer = ["launch", "pay_once", "claim", "close"].includes(method) ? dispatcher : budget.owner;
    const signed = TransactionBuilder.fromXDR(tx.envelopeXdr, TESTNET);
    assert(
      signed instanceof Transaction &&
        signed.source === signer &&
        signed.operations.length === 1 &&
        !signed.operations[0]?.source &&
        signed.signatures.length === 1 &&
        Keypair.fromPublicKey(signer).verify(signed.hash(), signed.signatures[0]!.signature),
    );
    if (method === "deploy") {
      const op = signed.operations[0]!;
      assert(op.type === "invokeHostFunction" && op.func.type === "hostFunctionTypeCreateContractV2");
      const args = op.func.createContractV2;
      const preimage = xdr.HashIdPreimage.envelopeTypeContractId(
        new xdr.HashIdPreimageContractId({
          networkId: rawDigest(pin.networkId),
          contractIdPreimage: args.contractIdPreimage,
        }),
      );
      assert.equal(StrKey.encodeContract(hash(preimage.toXdr())), budget.address);
      assert(
        args.executable.type === "contractExecutableWasm" &&
          args.executable.wasmHash.toXdr("hex") === budget.wasmHash,
      );
      assert(
        args.constructorArgs.length === 2 &&
          args.constructorArgs[0]?.equals(address(core)) &&
          args.constructorArgs[1]?.equals(address(budget.owner)),
      );
      assert(tx.returnValue?.equals(address(budget.address)));
      continue;
    }
    const { call, success } = confirmedInvocation(tx);
    const target =
      method === "topUp"
        ? pin.asset
        : ["pay_once", "claim", "close"].includes(method)
          ? core
          : budget.address;
    assert(
      call.contractAddress.equals(new Address(target).toScAddress()) &&
        call.functionName.toString() === (method === "topUp" ? "transfer" : method),
    );
    const proof = effects(tx, success);
    const args = (expected: xdr.ScVal[]) =>
      assert(
        call.args.length === expected.length &&
          call.args.every((value, index) => value.equals(expected[index]!)),
      );
    const transfer = (from: string, to: string) => transferEffect(proof, pin, from, to, amount);
    const jobArg = xdr.ScVal.scvBytes(rawDigest(id));
    const generation = xdr.ScVal.scvU32(1);
    switch (method) {
      case "topUp":
        args([address(budget.owner), address(budget.address), nativeToScVal(amount, { type: "i128" })]);
        transfer(budget.owner, budget.address);
        break;
      case "grant":
        args(
          dispatchABI.funcArgsToScVals("grant", {
            expected: 0,
            dispatcher,
            expires_at: BigInt(final.expiresAt),
            cap: BigInt(final.cap),
            plans: final.plans.map(planValue),
          }),
        );
        assert(proof.returnValue.equals(generation));
        break;
      case "launch":
        args([generation, xdr.ScVal.scvU32(0)]);
        assert(proof.returnValue.equals(jobArg));
        transfer(budget.address, core);
        break;
      case "pay_once": {
        const [, , recipient, salt] = call.args;
        assert(recipient && salt?.type === "scvBytes");
        const to = scValToNative(recipient);
        args([jobArg, xdr.ScVal.scvU32(0), address(to), salt]);
        assert(paymentTicket(id, 0, to, asHex(salt.bytes.value)) === first.tickets[0]);
        transfer(core, to);
        break;
      }
      case "claim":
        assert(
          call.args.length === 4 &&
            call.args[0]?.equals(jobArg) &&
            call.args[1]?.equals(xdr.ScVal.scvU32(0)),
        );
        assert.deepEqual(scValToNative(proof.returnValue), paid);
        transfer(core, first.operator);
        break;
      case "stop":
        args([jobArg]);
        break;
      case "close":
        args([jobArg]);
        assert.deepEqual(scValToNative(proof.returnValue), closed);
        transfer(core, budget.address);
        break;
      case "cancel":
        args([generation]);
        break;
      case "withdraw":
        args([generation, nativeToScVal(amount, { type: "i128" })]);
        transfer(budget.address, budget.owner);
        break;
    }
  }
  // A rejection is a simulation observation. It has no transaction hash or ledger effect.
  assert.deepEqual(
    report.controls.map((c) => c.code),
    [208, 7, 209, 206],
  );
}
