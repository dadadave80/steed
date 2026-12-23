import { expect, test } from "bun:test";
import { scValue, toInvocation } from "@steed/chain";
import { TESTNET, XLM } from "@steed/schema";
import {
  assertGatewayFunding,
  gatewayFundingEffects,
  gatewayFundingKeys,
  invocationEffects,
  LedgerError,
  settlementEvent,
} from "@steed/sdk/rpc";
import {
  Account,
  Address,
  nativeToScVal,
  Operation,
  SorobanDataBuilder,
  StrKey,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import { address, bytes } from "../src/storage";
import { fixture, pin } from "./fixture";

const gateway = {
  address: StrKey.encodeContract(new Uint8Array(32).fill(99)),
  wasmHash: "12".repeat(32),
  policyHash: "34".repeat(32),
};
const action = { method: "fund" as const, plan: fixture({ source: "contract" }).plan };
function grant(
  id: string,
  method: string,
  args: xdr.ScVal[],
  subInvocations: xdr.SorobanAuthorizedInvocation[] = [],
) {
  const call = new xdr.InvokeContractArgs({ contractAddress: address(id), functionName: method, args });
  return new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(call),
    subInvocations,
  });
}
function build(mutation = "") {
  const [plan] = toInvocation(action).args.map(scValue);
  const args = [plan!, bytes(gateway.policyHash)];
  const transfer = grant(pin.asset, "transfer", [
    new Address(pin.sponsor).toScVal(),
    new Address(mutation === "recipient" ? gateway.address : pin.core).toScVal(),
    nativeToScVal(44n * XLM + (mutation === "amount" ? 1n : 0n), { type: "i128" }),
  ]);
  const core = grant(
    mutation === "target" ? gateway.address : pin.core,
    "fund",
    mutation === "plan" ? args : [plan!],
    mutation === "extra" ? [transfer, transfer] : [transfer],
  );
  const root = grant(
    gateway.address,
    "fund",
    mutation === "hash" ? [plan!, bytes(pin.coreHash)] : args,
    mutation === "skip" ? [transfer] : [core],
  );
  const auth = new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
    rootInvocation: root,
  });
  const source = mutation === "sponsor" ? pin.worker : pin.sponsor;
  const footprint = [...gatewayFundingKeys(pin, gateway)];
  if (mutation === "footprint") footprint.pop();
  return new TransactionBuilder(new Account(source, "1"), { networkPassphrase: TESTNET, fee: "100" })
    .setTimebounds(0, 100)
    .addOperation(
      Operation.invokeContractFunction({
        contract: mutation === "address" ? pin.core : gateway.address,
        function: "fund",
        args,
        auth: mutation === "grants" ? [auth, auth] : [auth],
      }),
    )
    .setSorobanData(new SorobanDataBuilder().setReadOnly(footprint).build())
    .build();
}

test("gateway funding checks each signed argument, authority, descendant and executable footprint", () => {
  const tx = build();
  expect(assertGatewayFunding(tx, pin, action, gateway)).toBe(44n * XLM);
  for (const mutation of [
    "sponsor",
    "address",
    "hash",
    "target",
    "plan",
    "skip",
    "extra",
    "recipient",
    "amount",
    "grants",
    "footprint",
  ]) {
    const changed = build(mutation);
    expect(() => assertGatewayFunding(changed, pin, action, gateway), mutation).toThrow(LedgerError);
  }
  expect(() => assertGatewayFunding(tx, pin, action, { ...gateway, wasmHash: "ef".repeat(32) })).toThrow(
    LedgerError,
  );
});

test("a wrapped claim or close never qualifies as a direct settlement or gateway funding", () => {
  for (const close of [false, true]) {
    const direct = fixture({ close });
    expect(settlementEvent(direct.transaction, pin, direct.action, direct.row)).toEqual(
      direct.confirmed,
    );
    const altered = fixture({ close, mutation: "divert" });
    const { transaction, action: settlement, row } = altered;
    expect(() => invocationEffects(transaction, pin, settlement)).toThrow(LedgerError);
    expect(() => settlementEvent(transaction, pin, settlement, row)).toThrow(LedgerError);
    expect(() => gatewayFundingEffects(transaction, pin, action, gateway)).toThrow(LedgerError);
  }
});
