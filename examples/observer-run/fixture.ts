// SPDX-License-Identifier: GPL-3.0-only
// Only RPC responses are emulated. Provisioning, signatures, observer attestations,
// storage, proving, transaction assembly and receipt validation all use normal code.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { asHex, coreABI, setupArg } from "@steed/chain";
import { loadTestnet } from "@steed/provision";
import type { TestnetServer } from "@steed/testnet";
import {
  Address,
  Keypair,
  rpc,
  SorobanDataBuilder,
  scValToNative,
  Transaction,
  xdr,
} from "@stellar/stellar-sdk";
import { withDirectory } from "../../packages/provision/src/files";
import { provision } from "../../packages/provision/src/provision";
import { fixture as provisionFixture } from "../../packages/provision/test/fixture";
import { balance, entry } from "../../packages/sdk/test/fixture";
import { setup } from "../../packages/testnet/test/fixture";
import type { Command } from "./journal";
import { runObserver } from "./run";
import { withJournal } from "./storage";

export function paymentMeta(sender: string, recipient: string, amount: bigint, credit = amount) {
  const { ledgerEntryState: before, ledgerEntryUpdated: after } = xdr.LedgerEntryChange;
  const ext = xdr.ExtensionPoint.v0();
  const changes = [
    before(entry(balance(sender, 1_000_000_000n))),
    after(entry(balance(sender, 1_000_000_000n - amount))),
    before(entry(balance(recipient, 20_000_000n))),
    after(entry(balance(recipient, 20_000_000n + credit))),
  ];
  return xdr.TransactionMeta.v4(
    new xdr.TransactionMetaV4({
      ext,
      txChangesBefore: [],
      txChangesAfter: [],
      events: [],
      diagnosticEvents: [],
      operations: [new xdr.OperationMetaV2({ ext, changes, events: [] })],
      sorobanMeta: null,
    }),
  );
}

async function fakeTestnet(dir: string) {
  const roles = await withDirectory(dir, async (store) => {
    const environment = provisionFixture(store);
    await provision(environment.options);
    return environment.entries;
  });
  const release = loadTestnet({ directory: dir });
  const pin = release.deployment;
  const env = await setup();
  await env.store.close();
  const { options, controls, signed, transactions, jobs } = env;
  Object.assign(options.deployment, pin);
  controls.ledger = release.checkpoint;
  const incoming = options.server;
  const payments: Transaction[] = [];
  const unrelated = release.accounts.reportBuyer.publicKey();
  const faults = {
    interrupt: "",
    hold: "",
    wrongSource: false,
    duplicate: false,
    offline: false,
    failedSimulation: "",
  };
  const order: string[] = [];

  function addPayment(tx: Transaction) {
    const sig = tx.signatures[0]?.signature;
    if (tx.source !== pin.worker || !sig || !Keypair.fromPublicKey(pin.worker).verify(tx.hash(), sig))
      throw Error("Unexpected source or signature");
    const op = tx.operations[0];
    if (
      op?.type !== "payment" ||
      (op.destination === unrelated
        ? op.amount !== "0.1000000"
        : !release.authorities.recipients.includes(op.destination) || op.amount !== "10.0000000") ||
      !op.asset.isNative()
    )
      throw Error("Unexpected payment");
    payments.push(tx);
    const hash = asHex(tx.hash());
    const result = xdr.OperationResult.opInner(
      xdr.OperationResultTr.payment(xdr.PaymentResult.paymentSuccess()),
    );
    controls.ledger++;
    transactions.set(hash, {
      status: rpc.Api.GetTransactionStatus.SUCCESS,
      txHash: hash,
      latestLedger: controls.ledger,
      latestLedgerCloseTime: controls.now,
      oldestLedger: 1,
      oldestLedgerCloseTime: 0,
      ledger: controls.ledger,
      createdAt: String(controls.now) as unknown as number,
      applicationOrder: 1,
      feeBump: false,
      envelopeXdr: tx.toEnvelope(),
      resultXdr: new xdr.TransactionResult({
        result: xdr.TransactionResultResult.txSuccess([result]),
        feeCharged: 100n,
        ext: xdr.TransactionResultExt.v0(),
      }),
      resultMetaXdr: paymentMeta(
        tx.source,
        op.destination,
        op.destination === unrelated ? 1_000_000n : 100_000_000n,
      ),
      events: { transactionEventsXdr: [], contractEventsXdr: [] },
    });
    return {
      hash,
      status: "PENDING" as const,
      latestLedger: controls.ledger,
      latestLedgerCloseTime: controls.now,
    };
  }
  const server: TestnetServer = {
    ...incoming,
    getNetwork: async () => {
      if (faults.offline) throw Error("Offline");
      return incoming.getNetwork();
    },
    getLedgerEntries: async (...keys) => {
      const { entries } = await incoming.getLedgerEntries(...keys);
      return {
        latestLedger: controls.ledger,
        entries: keys.flatMap(
          (key) => roles.get(key.toXdr("hex")) ?? entries.find((e) => e.key.equals(key)) ?? [],
        ),
      };
    },
    simulateTransaction: async (tx, config, mode) => {
      const op = (tx as Transaction).operations[0];
      if (mode === "enforce") {
        if (
          op?.type === "invokeHostFunction" &&
          op.func.type === "hostFunctionTypeInvokeContract" &&
          op.func.invokeContract.functionName.toString() === faults.failedSimulation
        )
          throw Error("Temporary preflight outage");
        return incoming.simulateTransaction(tx, config, mode);
      }
      if (op?.type !== "invokeHostFunction" || op.func.type !== "hostFunctionTypeInvokeContract")
        throw Error("Unexpected read");
      const inv = op.func.invokeContract;
      if (Address.fromScAddress(inv.contractAddress).toString() !== pin.core)
        throw Error("Unexpected settlement contract");
      const method = inv.functionName.toString();
      if (method !== "config" && method !== "get") throw Error("Unexpected invocation");
      const read = () => {
        if (method === "config")
          return setupArg({
            ...pin,
            flight: pin.mission.verifier,
            payments: pin.payments.verifier,
          });
        const job = structuredClone(jobs.get(asHex(scValToNative(inv.args[0]!)))!);
        if (faults.wrongSource) job.plan.source = 2;
        const output = coreABI.getFunc("get").outputs[0]!;
        return coreABI.nativeToScVal(
          job,
          output.type === "scSpecTypeResult" ? output.value.okType : output,
        );
      };
      return {
        id: "read",
        _parsed: true,
        latestLedger: controls.ledger,
        events: [],
        minResourceFee: "100",
        transactionData: new SorobanDataBuilder().setResourceFee(100),
        result: { auth: [], retval: read() },
      };
    },
    async sendTransaction(tx) {
      if (!(tx instanceof Transaction)) throw Error("Unexpected fee bump");
      const op = tx.operations[0];
      const method =
        op?.type === "invokeHostFunction" && op.func.type === "hostFunctionTypeInvokeContract"
          ? op.func.invokeContract.functionName.toString()
          : op?.type === "payment" && op.destination === unrelated
            ? "pay-unrelated"
            : op?.type === "payment"
              ? `pay-${release.authorities.recipients.indexOf(op.destination) + 1}`
              : "unexpected";
      order.push(method);
      const response = op?.type === "payment" ? addPayment(tx) : await incoming.sendTransaction(tx);
      if (faults.interrupt === method) {
        faults.hold = response.hash;
        faults.interrupt = "";
        throw Error("Lost reply after the transaction reached the ledger");
      }
      return response;
    },
    async getTransaction(hash) {
      if (faults.hold === hash) {
        return {
          txHash: hash,
          status: rpc.Api.GetTransactionStatus.NOT_FOUND,
          latestLedger: controls.ledger,
          latestLedgerCloseTime: controls.now,
          oldestLedger: 1,
          oldestLedgerCloseTime: 0,
        };
      }
      if (faults.duplicate && payments.length === 3 && asHex(payments[2]!.hash()) === hash)
        return incoming.getTransaction(asHex(payments[0]!.hash()));
      return incoming.getTransaction(hash);
    },
  };
  const invoke = (
    command: Command,
    { run = "demo", mixed = false }: { run?: string; mixed?: boolean } = {},
  ) =>
    withJournal(
      dir,
      release,
      command === "initial",
      (store, directory) => runObserver({ command, run, mixed, release, server, store, directory }),
      options.clock,
    );
  const retry = () => {
    faults.hold = "";
    controls.now += 8;
  };
  return {
    release,
    server,
    dir,
    base: join(dir, "observer", release.pin),
    signed,
    payments,
    order,
    controls,
    transactions,
    invoke,
    faults,
    retry,
  };
}

export async function scenario(run: (test: Awaited<ReturnType<typeof fakeTestnet>>) => Promise<void>) {
  const temp = mkdtempSync(join(tmpdir(), "steed-observer-"));
  try {
    await run(await fakeTestnet(temp));
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
