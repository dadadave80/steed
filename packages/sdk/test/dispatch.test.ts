// SPDX-License-Identifier: Apache-2.0
import { expect, test } from "bun:test";
import { asHex, type JobSpec, planValue } from "@steed/chain";
import { deployment, rawDigest, TESTNET, XLM } from "@steed/schema";
import {
  DISPATCH_WASM_SHA256,
  type DispatchAction,
  type DispatchReport,
  type DispatchSnapshot,
  dispatchAddress,
  dispatchBudget,
  dispatchReserve,
  jobId,
  type PreparedDispatch,
  transactionState,
} from "@steed/sdk/dispatch";
import { Account, Address, Keypair, rpc, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import manifest from "../../../apps/web/lib/samples/deployment.json";
import archive from "../../../examples/dispatch-budget/report.json";
import { checkPlans, dispatchState, encodeGrant } from "../src/dispatch-read";
import { dispatchABI } from "../src/dispatch-spec";
import { proposal, verifyWalletBody } from "../src/dispatch-wallet";
import { symbol } from "../src/storage";
import { fixture } from "./fixture";

const release = deployment.parse(manifest);
const report = archive as DispatchReport;
const { budget, final, dispatcher } = report;
const { owner } = budget;
const { plans } = final;
const empty = "0".repeat(64);
const cap = 100n * XLM;
const committed = 44n * XLM;

test("a read-only recheck distinguishes confirmed, failed and unknown for the original Testnet hash", async () => {
  const success = fixture();
  const hash = success.confirmed.hash;
  expect(await transactionState(hash, success.reader)).toBe("confirmed");
  const failed = fixture({ mutation: "result" });
  failed.reader.getTransaction = async () => ({
    ...failed.transaction,
    status: rpc.Api.GetTransactionStatus.FAILED,
  });
  expect(await transactionState(failed.confirmed.hash, failed.reader)).toBe("failed");
  success.reader.getTransaction = async () => ({
    ...success.transaction,
    status: rpc.Api.GetTransactionStatus.NOT_FOUND,
  });
  expect(await transactionState(hash, success.reader)).toBe("unknown");
});

test("a pending check rejects malformed hashes, wrong networks, substituted bodies, fee bumps and contradictory results", async () => {
  const { reader, transaction } = fixture();
  const hash = transaction.txHash;
  let calls = 0;
  reader.getTransaction = async () => {
    calls++;
    return transaction;
  };
  for (const invalid of [hash.toUpperCase(), hash.slice(1), `${hash} `, `${hash}\n`]) {
    await expect(transactionState(invalid, reader)).rejects.toMatchObject({ code: "INVALID_INPUT" });
  }
  const wrong = fixture({ mutation: "network" }).reader;
  wrong.getTransaction = reader.getTransaction;
  await expect(transactionState(hash, wrong)).rejects.toMatchObject({ code: "WRONG_NETWORK" });
  expect(calls).toBe(0);
  const bumped = fixture({ feeBump: true });
  await expect(transactionState(bumped.confirmed.hash, bumped.reader)).rejects.toThrow();
  for (const invalid of [
    { ...transaction, txHash: empty },
    { ...transaction, envelopeXdr: fixture({ source: "contract" }).transaction.envelopeXdr },
    { ...transaction, feeBump: true },
    { ...transaction, status: rpc.Api.GetTransactionStatus.FAILED as const },
    { ...transaction, resultXdr: fixture({ mutation: "result" }).transaction.resultXdr },
  ]) {
    reader.getTransaction = async () => invalid;
    await expect(transactionState(hash, reader)).rejects.toMatchObject({ code: "SETTLEMENT_MISMATCH" });
  }
  bumped.reader.getTransaction = async () => ({ ...bumped.transaction, feeBump: false });
  await expect(transactionState(bumped.confirmed.hash, bumped.reader)).rejects.toThrow();
  reader.getTransaction = async () => {
    throw Error("private provider detail");
  };
  await expect(transactionState(hash, reader)).rejects.toMatchObject({ code: "RPC_UNAVAILABLE" });
});

const grant = {
  generation: 1,
  dispatcher,
  expires_at: 1000n,
  cap,
  committed,
  used: 1,
  cancelled: false,
  plans: plans.map(planValue),
};
const config = (address = owner) =>
  dispatchABI.nativeToScVal(
    { asset: release.asset, core: release.core, owner: address },
    xdr.ScSpecTypeDef.scSpecTypeUdt(new xdr.ScSpecTypeUdt({ name: "Config" })),
  );
function instance(value = encodeGrant(grant), settings = config(), code = DISPATCH_WASM_SHA256) {
  return xdr.ScVal.scvContractInstance(
    new xdr.ScContractInstance({
      executable: xdr.ContractExecutable.contractExecutableWasm(rawDigest(code)),
      storage: [
        new xdr.ScMapEntry({ key: symbol("config"), val: settings }),
        new xdr.ScMapEntry({ key: symbol("grant"), val: value }),
      ],
    }),
  );
}
function state(overrides: Partial<typeof grant> = {}, balance = 133n * XLM, time = 900) {
  return dispatchState(
    release,
    budget,
    instance(encodeGrant({ ...grant, ...overrides })),
    balance,
    100,
    time,
  );
}
const prepare = (s: DispatchSnapshot, a: DispatchAction, signer = owner) =>
  proposal(release, budget, s, signer, a);
const launch = (slot: number, generation = 1) => ({ method: "launch", slot, generation }) as const;

test("public budget is predictable from the release and owner, independent of the report", () => {
  expect(dispatchAddress(release, owner)).toEqual(budget);
  expect(dispatchAddress(release, dispatcher).address).not.toBe(budget.address);
  expect(() => dispatchAddress(release, budget.address)).toThrow();
  expect(() => dispatchAddress({ ...release, network: "local" }, owner)).toThrow();
  expect(() => dispatchBudget({ ...release, coreHash: empty }, budget)).toThrow();
  expect(() => dispatchBudget({ ...release, verifierHash: empty }, budget)).toThrow();
  expect(() =>
    dispatchBudget({ ...release, payments: { ...release.payments, keyHash: empty } }, budget),
  ).toThrow();
  expect(() => dispatchBudget({ ...release, asset: release.core }, budget)).toThrow();
  expect(() => dispatchBudget(release, { ...budget, wasmHash: empty })).toThrow();
  expect(() => dispatchBudget(release, { ...budget, owner: budget.address })).toThrow();
  expect(plans.map((p) => jobId(release.core, budget.address, p.nonce))).toEqual(report.planIds);
  expect(report.transactions.map((t) => [t.method, BigInt(t.stroops) / XLM])).toEqual([
    ["deploy", 0n],
    ["topUp", 144n],
    ["grant", 0n],
    ["launch", 44n],
    ["pay_once", 10n],
    ["claim", 1n],
    ["stop", 0n],
    ["close", 33n],
    ["cancel", 0n],
    ["withdraw", 133n],
  ]);
  expect(new Set(report.transactions.map((t) => t.hash)).size).toBe(10);
  expect(report.controls.map((c) => c.code)).toEqual([208, 7, 209, 206]);
  expect(JSON.stringify(report)).not.toMatch(
    /\bS[A-Z2-7]{55}\b|secret|private|salt|authorization|witness|signature/i,
  );
});

test("pin checks run before deployment, signing and submission", async () => {
  let reads = 0;
  const server = {
    async getNetwork() {
      reads++;
      return { passphrase: "not Testnet" };
    },
  } as rpc.Server;
  const api = dispatchBudget(release, budget, server);
  await expect(api.prepare(dispatcher, { method: "deploy" })).rejects.toThrow();
  await expect(
    dispatchBudget(
      release,
      { ...budget, address: dispatchAddress(release, dispatcher).address },
      server,
    ).prepare(owner, { method: "deploy" }),
  ).rejects.toThrow();
  expect(reads).toBe(0);
  await expect(api.prepare(owner, { method: "deploy" })).rejects.toThrow();
  await expect(api.read()).rejects.toThrow();
  expect(reads).toBe(2);
  const fabricated = { address: budget.address, signer: owner } as PreparedDispatch;
  expect(() => api.checkSigned(fabricated, "")).toThrow();
  await expect(api.submit(fabricated, "")).rejects.toThrow();
  expect(reads).toBe(2);
});

test("dispatch instance reader checks exact Wasm, config, slot bitmap, plan encodings and gross reserve", () => {
  const parse = (value: xdr.ScVal) => dispatchState(release, budget, value, 0n, 100, 900);
  expect(parse(instance()).plans).toEqual(plans);
  expect(() => parse(instance(undefined, config(dispatcher)))).toThrow();
  expect(() => parse(instance(undefined, undefined, empty))).toThrow();
  const extra = encodeGrant(grant);
  if (extra.type !== "scvMap") throw Error("Expected grant map");
  extra.map!.push(new xdr.ScMapEntry({ key: symbol("unused"), val: symbol("value") }));
  expect(() => parse(instance(extra))).toThrow();
  expect(() => state({ used: 8 })).toThrow();
  expect(() => state({ committed: committed - 1n })).toThrow();
  expect(() => state({ generation: 0 })).toThrow();
  expect(() => state({}, -1n)).toThrow();
  const emptyGrant = {
    generation: 0,
    dispatcher: owner,
    plans: [],
    used: 0,
    cap: 0n,
    committed: 0n,
    expires_at: 0n,
  };
  expect(state(emptyGrant, 0n).active).toBeFalse();
  const fromArchive = dispatchState(
    release,
    budget,
    instance(encodeGrant({ ...grant, cancelled: true, expires_at: BigInt(final.expiresAt) })),
    0n,
    final.ledger,
    final.ledgerTime,
  );
  expect(fromArchive).toEqual(final);
});

test("a refund or later top-up cannot reopen a spent slot or increase its cap", () => {
  const s = state();
  expect(s.active).toBeTrue();
  expect(state({}, 0n).active).toBeTrue();
  expect(state({}, 0n, 1000).active).toBeFalse();
  expect(state({ cancelled: true }).active).toBeFalse();
  expect(state({ plans: grant.plans.slice(0, 2) }).active).toBeFalse();
  expect(s.balance).toBe(String(133n * XLM));
  expect(s.committed).toBe(String(44n * XLM));
  for (const failed of [launch(0), launch(1), launch(2, 0), launch(3), launch(-1)]) {
    expect(() => prepare(s, failed, dispatcher)).toThrow();
  }
  expect(() => prepare(state({}, 0n), launch(2), dispatcher)).toThrow();
  expect(() => prepare(s, launch(2), owner)).toThrow();
  expect(() => prepare(state({ cancelled: true }), launch(2), dispatcher)).toThrow();
  const valid = prepare(s, launch(2), dispatcher);
  expect(valid.summary).toContain(report.planIds[2]!);
  expect(valid.expiresAt).toBe(s.expiresAt);
  expect(valid.expected.equals(xdr.ScVal.scvBytes(rawDigest(report.planIds[2]!)))).toBeTrue();
  expect(() => prepare(s, { ...launch(2), to: dispatcher } as DispatchAction, dispatcher)).toThrow();
});

test("grants permit only complete, owner-bound plans under an inclusive reserve cap and a one-day deadline", () => {
  const s = state({ cancelled: true });
  const a = {
    method: "grant",
    expected: 1,
    dispatcher,
    expiresAt: s.ledgerTime + 86400,
    cap: String(cap),
    plans,
  } as const;
  expect(prepare(s, a).expected.equals(xdr.ScVal.scvU32(2))).toBeTrue();
  expect(prepare(s, { ...a, dispatcher: owner }).summary).toContain(owner);
  expect(() => prepare(state(), a)).toThrow();
  expect(() => prepare(s, { ...a, expiresAt: a.expiresAt + 1 })).toThrow();
  expect(() => prepare(s, { ...a, expiresAt: s.ledgerTime })).toThrow();
  expect(() => prepare(s, { ...a, expected: 0 })).toThrow();
  expect(() => prepare(s, { ...a, cap: "01000000000" })).toThrow();
  for (const limit of [cap - 1n, 188n * XLM + 1n])
    expect(() => checkPlans(release, budget, dispatcher, limit, plans)).toThrow();
  expect(plans.map(dispatchReserve)).toEqual([committed, cap, committed]);
  const invalid: Partial<JobSpec>[] = [
    { sponsor: owner },
    { owner },
    { source: "observer" },
    { policyRoot: "0" },
    { policyRoot: "0001" },
    { nonce: empty },
    { nonce: plans[2]!.nonce },
    { operator: dispatcher },
    { worker: budget.address },
    { workSeconds: 601 },
    { filingSeconds: 9 },
    { tickets: [] },
    { tickets: Array(4).fill(plans[0]!.tickets[0]) },
  ];
  for (const patch of invalid)
    expect(() => prepare(s, { ...a, plans: [{ ...plans[0]!, ...patch }, ...plans.slice(1)] })).toThrow();
});

test("wallet intents lock deposit and withdrawal destinations and separate the authority to stop and cancel", () => {
  const s = state();
  const cancelled = state({ cancelled: true });
  const amount = s.balance;
  const topUp = { method: "topUp", amount } as const;
  const withdraw = { method: "withdraw", amount, generation: 1 } as const;
  const cancel = { method: "cancel", generation: 1 } as const;
  const stop = { method: "stop", id: report.planIds[0]! } as const;
  for (const a of [topUp, withdraw, stop, cancel]) {
    expect(() => prepare(s, a, dispatcher)).toThrow();
    const changed = { ...a, to: dispatcher };
    expect(() => prepare(cancelled, changed)).toThrow();
  }
  expect(() => prepare(s, withdraw)).toThrow();
  expect(() => prepare(cancelled, { ...withdraw, amount: String(BigInt(amount) + 1n) })).toThrow();
  expect(() => prepare(cancelled, { ...withdraw, generation: 0 })).toThrow();
  expect(() => prepare(s, { ...topUp, amount: "0" })).toThrow();
  expect(() => prepare(cancelled, cancel)).toThrow();
  expect(prepare(s, cancel).summary).toContain("Funded agreements");
  expect(prepare(s, stop).summary).toContain(stop.id);
  expect(prepare(cancelled, withdraw).summary).toContain(owner);
  const op = prepare(s, topUp).op.body;
  if (op.type !== "invokeHostFunction") throw Error("Expected deposit");
  const fn = op.invokeHostFunctionOp.hostFunction;
  if (fn.type !== "hostFunctionTypeInvokeContract") throw Error("Expected a token transfer");
  expect(fn.invokeContract.contractAddress.equals(new Address(release.asset).toScAddress())).toBeTrue();
  expect(fn.invokeContract.args[1]?.equals(new Address(budget.address).toScVal())).toBeTrue();
});

test("wallet body verification rejects extra signatures, different recipients, wrong signers, and different networks or fees", () => {
  const key = Keypair.random();
  const signer = key.publicKey();
  const own = dispatchAddress(release, signer);
  const s = { ...state(), ...own };
  const action = { method: "topUp", amount: "10000000" } as const;
  const create = (fee = "100", networkPassphrase = TESTNET as string, address = own.address) => {
    const req = proposal(release, { ...own, address }, s, signer, action);
    return new TransactionBuilder(new Account(signer, "1"), {
      networkPassphrase,
      fee,
      timebounds: { minTime: 0, maxTime: req.expiresAt },
    })
      .addOperation(req.op)
      .build();
  };
  const original = create();
  const prepared: PreparedDispatch = {
    signer,
    address: own.address,
    action,
    hash: asHex(original.hash()),
    xdr: original.toXDR(),
    summary: "deposit",
    expiresAt: 1000,
    feeStroops: "100",
  };
  const verify = (xdr: string) => verifyWalletBody(original, prepared, xdr);
  const valid = create();
  valid.sign(key);
  expect(verify(valid.toXDR()).toXDR()).toBe(valid.toXDR());
  expect(() => verify(prepared.xdr)).toThrow();
  expect(() => verify(`${valid.toXDR()}\n`)).toThrow();
  const other = create();
  other.sign(Keypair.random());
  expect(() => verify(other.toXDR())).toThrow();
  valid.sign(Keypair.random());
  expect(() => verify(valid.toXDR())).toThrow();
  for (const altered of [
    create("101"),
    create("100", "other network"),
    create("100", TESTNET, budget.address),
  ]) {
    altered.sign(key);
    expect(() => verify(altered.toXDR())).toThrow();
  }
});
