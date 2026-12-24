// SPDX-License-Identifier: GPL-3.0-only
import { strict as assert } from "node:assert";
import { randomBytes } from "node:crypto";
import {
  type Action,
  asField,
  asHex,
  type JobSpec,
  jobId,
  paymentTicket,
  scValue,
  toInvocation,
} from "@steed/chain";
import { REFERENCE } from "@steed/mission";
import { missionPolicyRoot, paymentPolicyRoot } from "@steed/prover";
import { claimContext, TESTNET, XLM } from "@steed/schema";
import {
  DISPATCH_WASM_SHA256,
  type DispatchAction,
  type DispatchReport,
  dispatchAddress,
  dispatchBudget,
} from "@steed/sdk/dispatch";
import {
  invocationEffects,
  LedgerError,
  ledgerTimestamp,
  testnetRpc,
  transferEffect,
} from "@steed/sdk/rpc";
import {
  Contract,
  contract,
  Keypair,
  Operation,
  type rpc,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import { samplePin } from "../../apps/web/lib/samples";
import { requestFunding } from "../../packages/provision/src/cli";
import { codeKey, requireNetwork } from "../../packages/provision/src/health";
import { dispatchABI } from "../../packages/sdk/src/dispatch-spec";
import { proofAdapter } from "../verify-receipt/proof";
import { build, confirmed, denied, server, signExample } from "./network";

const usage = `Run from the repository root
  bun --no-env-file --no-install examples/dispatch-budget/index.ts --check
  bun --no-env-file --no-install examples/dispatch-budget/index.ts --confirm-testnet-writes [--wasm <path>]

The check is read-only. The write exercise uses fresh in-memory accounts and one Friendbot grant.
Everything submitted to Stellar Testnet is public. Only the final public report goes to stdout.`;
const stroops = (units: number) => String(BigInt(units) * XLM);
const random = () => randomBytes(32).toString("hex");
const fresh = () => Keypair.random().publicKey();
const core = (a: Action) =>
  new Contract(samplePin.core).call(a.method, ...toInvocation(a).args.map(scValue));
const time = async () => ledgerTimestamp((await server.getLatestLedger()).closeTime);

async function exercise(path: string): Promise<DispatchReport> {
  const wasm = await Bun.file(path).bytes();
  assert.equal(Bun.SHA256.hash(wasm, "hex"), DISPATCH_WASM_SHA256);
  assert.deepEqual(
    contract.Spec.fromWasm(wasm).entries.map((e) => e.toXdr("hex")),
    dispatchABI.entries.map((e) => e.toXdr("hex")),
  );
  await requireNetwork(server);
  await testnetRpc(server, samplePin).verifyDeployment();
  const owner = Keypair.random(),
    worker = Keypair.random();
  const dispatcher = worker.publicKey();
  const budget = dispatchAddress(samplePin, owner.publicKey());
  const operator = fresh(),
    beneficiary = fresh();
  const pin = { ...samplePin, sponsor: budget.address, payee: operator, worker: dispatcher };
  const ledger = testnetRpc(server, pin);
  const proof = await proofAdapter(pin);
  const sdk = dispatchBudget(samplePin, budget, server);
  const transactions: DispatchReport["transactions"] = [];
  const controls: DispatchReport["controls"] = [];
  function record(method: string, tx: rpc.Api.GetSuccessfulTransactionResponse, amount = 0) {
    transactions.push({ method, hash: tx.txHash, ledger: tx.ledger, stroops: stroops(amount) });
    console.error(method, tx.txHash, tx.ledger);
  }
  async function perform(action: DispatchAction, amount = 0) {
    const key = action.method === "launch" ? worker : owner;
    const review = await sdk.prepare(key.publicKey(), action);
    const tx = TransactionBuilder.fromXDR(review.xdr, TESTNET);
    tx.sign(key);
    const signed = tx.toXDR();
    assert.equal(sdk.checkSigned(review, signed), review.hash);
    const hash = await sdk.submit(review, signed);
    record(action.method, await confirmed(hash), amount);
  }
  async function rejection(name: string, op: xdr.Operation, code: number) {
    await denied(worker, op, code);
    controls.push({ name, code });
    console.error(name, "refused in simulation", code);
  }

  const policySalt = random(),
    salt = random();
  const plans: JobSpec[] = (["contract", "simulator", "contract"] as const).map((source, slot) => {
    const nonce = random();
    const id = jobId(pin.core, pin.sponsor, nonce);
    const payment = source === "contract";
    const tickets = payment
      ? Array.from({ length: 4 }, (_, index) =>
          slot === 0 && index === 0
            ? paymentTicket(id, index, beneficiary, salt)
            : paymentTicket(id, index, fresh(), random()),
        )
      : [];
    const policyRoot = payment
      ? paymentPolicyRoot(tickets, slot === 0 ? policySalt : random())
      : missionPolicyRoot(REFERENCE, random());
    return {
      source,
      sponsor: budget.address,
      owner: budget.address,
      operator,
      worker: dispatcher,
      nonce,
      tickets,
      policyRoot,
      workSeconds: 75,
      filingSeconds: 20,
    };
  });
  const planIds = plans.map((p) => jobId(pin.core, p.sponsor, p.nonce));
  const id = planIds[0]!;
  const tickets = plans[0]!.tickets;
  const launch = (slot: number) =>
    new Contract(budget.address).call("launch", xdr.ScVal.scvU32(1), xdr.ScVal.scvU32(slot));
  const pay = { method: "pay_once", id, index: 0, to: beneficiary, salt } as const;

  console.error("Creating disposable Testnet identities");
  await requestFunding(budget.owner);
  const accounts = [dispatcher, operator, beneficiary].map((destination) =>
    Operation.createAccount({ destination, startingBalance: "5" }),
  );
  const opened = await signExample(owner, await build(owner, ...accounts));
  console.error("setup", opened.txHash);
  const installed = await server.getLedgerEntries(codeKey(DISPATCH_WASM_SHA256));
  if (installed.entries.length === 0) {
    const install = Operation.uploadContractWasm({ wasm: Buffer.from(wasm) });
    const uploaded = await signExample(owner, await build(owner, install));
    assert(
      uploaded.returnValue?.type === "scvBytes" &&
        asHex(uploaded.returnValue.bytes.value) === DISPATCH_WASM_SHA256,
    );
    console.error("install", uploaded.txHash);
  }
  await perform({ method: "deploy" });
  await perform({ method: "topUp", amount: stroops(144) }, 144);
  await perform({
    method: "grant",
    expected: 0,
    dispatcher,
    expiresAt: (await time()) + 3600,
    cap: stroops(100),
    plans,
  });
  await perform({ method: "launch", generation: 1, slot: 0 }, 44);
  await rejection("Duplicate slot", launch(0), 208);
  await rejection("Changed recipient", core({ ...pay, to: operator }), 7);

  const payment = await signExample(worker, await build(worker, core(pay)));
  transferEffect(invocationEffects(payment, pin, pay), pin, pin.core, beneficiary, 10n * XLM);
  record("pay_once", payment, 10);
  const job = await ledger.readJob(id, payment.ledger);
  assert(job.count === 1 && job.mask === 1 && !job.closed);
  const context = claimContext(
    {
      source: "contract",
      id,
      termsHash: asHex(job.terms),
      policyRoot: asField(job.plan.policy),
      workEnd: Number(job.work_end),
      claimEnd: Number(job.claim_end),
    },
    0,
    {
      root: asField(job.root),
      count: job.count,
      observedAt: Number(job.observed),
      attestation: asHex(job.attestation),
    },
  );
  const bundle = await proof.prove(
    { policy: "payments", policySalt, tickets, records: tickets.slice(0, 1) },
    context,
  );
  assert(
    bundle.publicSignals[0] === "1" && (await proof.check("payments", bundle, pin.payments.keyHash)),
  );
  const claim = { method: "claim", id, prior: 0, bundle } as const;
  const paid = await signExample(worker, await build(worker, core(claim)));
  const first = await ledger.confirmSettlement(paid.txHash, claim);
  assert(first.row.delta === XLM && first.row.principal === 10n * XLM && !first.row.closed);
  record("claim", paid, 1);
  await perform({ method: "stop", id });
  assert((await ledger.readJob(id)).revoked);
  console.error("Waiting for filing deadline", Number(job.claim_end));
  while ((await time()) <= Number(job.claim_end)) await Bun.sleep(4000);
  const close = { method: "close", id } as const;
  const refund = await signExample(worker, await build(worker, core(close)));
  const last = await ledger.confirmSettlement(refund.txHash, close);
  assert(last.row.closed && last.row.refunded === 3n * XLM && last.row.principal_back === 30n * XLM);
  record("close", refund, 33);
  const returned = await sdk.read();
  assert(returned.committed === stroops(44) && returned.balance === stroops(133) && returned.active);
  await rejection("Gross cap after refund", launch(1), 209);
  await perform({ method: "cancel", generation: 1 });
  await rejection("Cancelled grant", launch(2), 206);
  await perform({ method: "withdraw", generation: 1, amount: returned.balance }, 133);
  const final = await sdk.read();
  assert(
    final.balance === "0" &&
      final.committed === stroops(44) &&
      final.used === 1 &&
      final.cancelled &&
      !final.active,
  );
  return {
    network: "testnet",
    core: pin.core,
    budget,
    dispatcher,
    planIds,
    transactions,
    controls,
    final,
  };
}

async function main(args: string[]) {
  if (!args.length || args[0] === "--help") {
    console.info(usage);
    return;
  }
  if (args.length === 1 && args[0] === "--check") {
    const { checkReport } = await import("./verify");
    await checkReport(await Bun.file(`${import.meta.dir}/report.json`).json());
    console.info("Verified dispatch budget and transactions on Stellar Testnet.");
    return;
  }
  assert(
    args[0] === "--confirm-testnet-writes" &&
      (args.length === 1 || (args.length === 3 && args[1] === "--wasm")),
  );
  const report = await exercise(args[2] ?? "target/wasm32v1-none/release/steed_dispatch.wasm");
  await Bun.write(Bun.stdout, `${JSON.stringify(report, null, 2)}\n`);
}
if (import.meta.main) {
  try {
    await main(Bun.argv.slice(2));
    process.exit(0);
  } catch (error) {
    // Never log RPC headers, raw transactions, witnesses or keys.
    const lines =
      error instanceof Error
        ? Array.from(
            error.stack?.matchAll(
              /(?:dispatch[^/]*|network|index|verify|effects|pins|storage)\.ts:\d+:\d+/g,
            ) ?? [],
            (m) => m[0],
          )
        : [];
    console.error(
      "Exercise stopped",
      error instanceof LedgerError ? error.code : "CHECK_FAILED",
      lines.slice(0, 6).join(" "),
    );
    process.exit(1);
  }
}
