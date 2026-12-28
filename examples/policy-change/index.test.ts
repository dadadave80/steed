// SPDX-License-Identifier: GPL-3.0-only
import { expect, test } from "bun:test";
import { asHex } from "@steed/chain";
import { rawDigest, TESTNET } from "@steed/schema";
import { LedgerError, type LedgerReader } from "@steed/sdk/rpc";
import {
  Account,
  Address,
  Keypair,
  Operation,
  rpc,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import { data, entry, event, fixture, forget, mockSuccess, pin } from "../../packages/sdk/test/fixture";
import gateway from "./fixtures/funding-gateway.json";
import history from "./fixtures/history.json";
import { checkChange, type Success } from "./governance";
import { claimRevision, localChecks, run, transactionPlan } from "./index";

test("the default example checks three real public proofs without creating a network client", async () => {
  const result = await run([], () => {
    throw Error("unexpected RPC");
  });
  expect(result).toMatchObject({
    code: 0,
    output: {
      ledger: "unchecked",
      proofs: "3 valid",
      waitSeconds: 80,
      cancelledRevision: 1,
      networkScope: {
        transactions: 9,
        sponsorFundings: 2,
        governanceActions: 4,
        feeClaims: 3,
        individualBeneficiaryTransfers: 0,
      },
      payment: {
        beforeXlm: "3",
        additionalXlm: "1",
        totalXlm: "4",
        principalBeforeXlm: "30",
        principalXlm: "40",
        principalSource: "receipt counts and amounts",
      },
      mission: { earnedXlm: "100" },
    },
  });
  for (const flags of [
    ["--network", "--network"],
    ["--rpc", "https://example.invalid"],
    ["--network=true"],
  ]) {
    expect(
      (
        await run(flags, () => {
          throw Error("unexpected RPC");
        })
      ).code,
    ).toBe(64);
  }
});

test("the nine unique transactions label each claim as a fee for the provider or delivery", async () => {
  const local = await localChecks();
  const { steps } = transactionPlan(local);
  expect(steps.size).toBe(9);
  expect(steps.get(history.payment)).toBe("fund-v1");
  expect(steps.get(history.mission)).toBe("fund-v2");
  for (const change of history.changes) expect(steps.get(change.hash)).toBe(change.intent);
  expect(steps.get(local.partial.confirmed!.hash)).toBe("claim-provider-fee-3-xlm");
  expect(steps.get(local.repair.confirmed!.hash)).toBe("claim-provider-fee-1-xlm");
  expect(steps.get(local.mission.confirmed!.hash)).toBe("claim-delivery-fee-100-xlm");
  expect(() => transactionPlan({ ...local, repair: local.partial })).toThrow(LedgerError);
});

test("a failed claim snapshot remains distinct from missing history or an incorrect fee transfer", async () => {
  const ok = fixture();
  expect(await claimRevision(ok.reader, pin, ok.bundle)).toBe(1);
  ok.reader.getLedgerEntries = async () => {
    throw Error("private endpoint diagnostic");
  };
  await expect(claimRevision(ok.reader, pin, ok.bundle)).rejects.toMatchObject({
    code: "RPC_UNAVAILABLE",
  });
  const missing = fixture({ mutation: "missing" });
  await expect(claimRevision(missing.reader, pin, missing.bundle)).rejects.toMatchObject({
    code: "HISTORY_UNAVAILABLE",
  });
  const forgotten = fixture();
  forgotten.reader.getTransaction = forget();
  await expect(claimRevision(forgotten.reader, pin, forgotten.bundle)).rejects.toMatchObject({
    code: "HISTORY_UNAVAILABLE",
  });
  const incorrect = fixture({ mutation: "transfer" });
  await expect(claimRevision(incorrect.reader, pin, incorrect.bundle)).rejects.toMatchObject({
    code: "SETTLEMENT_MISMATCH",
  });
});

test("history, unavailable RPC, mismatches and other networks have distinct outcomes", async () => {
  for (const [reason, code] of [
    ["HISTORY_UNAVAILABLE", 2],
    ["RPC_UNAVAILABLE", 2],
    ["SETTLEMENT_MISMATCH", 1],
    ["WRONG_NETWORK", 1],
  ] as const) {
    const reader: LedgerReader = {
      async getNetwork() {
        if (reason === "RPC_UNAVAILABLE") throw Error("private debug message");
        return { passphrase: reason === "WRONG_NETWORK" ? "other" : TESTNET, protocolVersion: "30" };
      },
      async getLedgerEntries() {
        throw Error("unexpected ledger read");
      },
      async getTransaction(txHash) {
        expect(txHash).toBe(history.changes[0]!.hash);
        return {
          status: rpc.Api.GetTransactionStatus.NOT_FOUND,
          txHash,
          latestLedger: 7000000,
          oldestLedger: 6900000,
          latestLedgerCloseTime: 99,
          oldestLedgerCloseTime: 1,
        };
      },
    };
    if (reason === "SETTLEMENT_MISMATCH") reader.getTransaction = async () => admin(0).tx;
    const result = await run(["--network"], () => reader);
    expect(result).toMatchObject({
      code,
      output: {
        reason,
        ledger: code === 2 ? "unavailable" : "mismatch",
        payment: { principalSource: "receipt counts and amounts" },
      },
    });
    expect(result.output).not.toHaveProperty("transactions");
    expect(JSON.stringify(result)).not.toContain("private debug message");
  }
});

// Disposable transaction signatures are confined to this offline RPC fixture.
function admin(index: number, fault = "") {
  const proposer = Keypair.random(),
    approver = Keypair.random();
  const pin = {
    ...gateway,
    owners: { ...gateway.owners, proposer: proposer.publicKey(), approver: approver.publicKey() },
  };
  const change = { ...history.changes[index]! };
  const [method, , seq] = change.intent.split("-");
  const exec = method === "execute",
    propose = method === "propose";
  const role = exec ? approver : proposer;
  const sc = xdr.ScVal;
  const addr = (s: string) => new Address(s).toScVal();
  const bytes = (s: string) => sc.scvBytes(rawDigest(s));
  const symbol = (s: string) => sc.scvSymbol(s);
  const previous = bytes(pin.hashes.v1),
    next = bytes(pin.hashes.v2);
  const rev = sc.scvU32(Number(seq));
  const version = sc.scvU32(exec ? 2 : 1);
  const ready = sc.scvU64(BigInt(change.at + (fault === "delay" ? 59 : 60)));
  const expiry = sc.scvU64(BigInt(change.at + 86400));
  function map(values: Record<string, xdr.ScVal>) {
    return sc.scvMap(
      Object.entries(values).map(([name, val]) => new xdr.ScMapEntry({ key: symbol(name), val })),
    );
  }
  const pending = map({ expires_at: expiry, next, ready_at: ready, revision: rev });
  const state = map({
    active: exec ? next : previous,
    config: map({
      approver: addr(fault === "owners" ? pin.owners.proposer : pin.owners.approver),
      core: addr(pin.owners.core),
      proposer: addr(pin.owners.proposer),
      sponsor: addr(pin.owners.sponsor),
    }),
    core_hash: bytes(pin.coreHash),
    pending: propose ? pending : sc.scvVoid(),
    policy: addr(history.policy),
    revision: rev,
    version,
  });
  const update = (key: xdr.ScVal, value: xdr.ScVal) =>
    xdr.LedgerEntryChange.ledgerEntryUpdated(entry(data(pin.address, key, value)));
  const changes = [update(symbol("gateway"), state)];
  if (exec) changes.push(update(sc.scvExecutableTag("admission"), fault === "tag" ? previous : next));
  const body = propose
    ? map({ expires_at: expiry, next, ready_at: ready })
    : exec
      ? map({ next, previous, version })
      : map({ next });
  const events = [
    event(pin.address, [symbol(propose ? "proposed" : exec ? "executed" : "cancelled"), rev], body),
  ];
  const retval = propose ? ready : exec ? version : sc.scvVoid();
  const args: xdr.ScVal[] = [fault === "target" ? previous : next];
  if (!propose) args.push(fault === "revision" ? sc.scvU32(99) : rev);
  const invocation = new xdr.InvokeContractArgs({
    contractAddress: new Address(pin.address).toScAddress(),
    functionName: method!,
    args,
  });
  const auth = new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(invocation),
      subInvocations: [],
    }),
  });
  const envelope = new TransactionBuilder(new Account(role.publicKey(), "4"), {
    fee: "100",
    networkPassphrase: TESTNET,
  })
    .setTimebounds(0, change.at + 60)
    .addOperation(
      Operation.invokeContractFunction({
        contract: pin.address,
        function: method!,
        args,
        auth: fault === "auth" ? [] : [auth],
      }),
    )
    .build();
  envelope.sign(fault === "signature" ? Keypair.random() : role);
  change.hash = asHex(envelope.hash());
  const tx: Success = {
    status: rpc.Api.GetTransactionStatus.SUCCESS,
    txHash: change.hash,
    createdAt: change.at,
    ledger: change.ledger,
    latestLedger: change.ledger + 1,
    latestLedgerCloseTime: change.at + 5,
    oldestLedger: 1,
    oldestLedgerCloseTime: 1,
    applicationOrder: 1,
    feeBump: false,
    envelopeXdr: envelope.toEnvelope(),
    ...mockSuccess(events, changes, retval, undefined, fault === "commitment" ? "success" : undefined),
  };
  return { tx, change, pin };
}

test("both proposals, cancellation and activation bind source, authorization, hash, target, event and time", () => {
  for (let step = 0; step < 4; step++) {
    const { tx, change, pin } = admin(step);
    expect(checkChange(tx, change, pin, history.policy)).toBe(
      step === 3 ? pin.owners.approver : pin.owners.proposer,
    );
    expect(() =>
      checkChange({ ...tx, createdAt: tx.createdAt + 1 }, change, pin, history.policy),
    ).toThrow(LedgerError);
    expect(() => checkChange(tx, { ...change, hash: "00".repeat(32) }, pin, history.policy)).toThrow(
      LedgerError,
    );
  }
  for (const fault of [
    "target",
    "signature",
    "auth",
    "owners",
    "commitment",
    "delay",
    "tag",
    "revision",
  ]) {
    const { tx, change, pin } = admin(fault === "delay" ? 2 : 3, fault);
    expect(() => checkChange(tx, change, pin, history.policy), fault).toThrow(LedgerError);
  }
});
