import { asHex, type ChainJob, coreABI, NATIVE, planValue, termsHash, word } from "@steed/chain";
import { openStore } from "@steed/db";
import type { Deployment } from "@steed/schema";
import {
  Account,
  Asset,
  hash,
  Keypair,
  Memo,
  Networks,
  Operation,
  rpc,
  SorobanDataBuilder,
  StrKey,
  Transaction,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import { createClassicPayer, createObserver, createObserverPlan } from "../src/index.ts";
import { now } from "../src/plan.ts";

const address = () => Keypair.random().publicKey();
const contract = () => StrKey.encodeContract(crypto.getRandomValues(new Uint8Array(32)));
const opaque = () => asHex(crypto.getRandomValues(new Uint8Array(32)));

export async function fixture() {
  const signer = Keypair.random(),
    source = Keypair.random();
  const policy = () => ({
    verifier: contract(),
    keyHash: opaque(),
    programHash: opaque(),
    provingKeyHash: opaque(),
    circuitHash: opaque(),
  });
  const deployment: Deployment = {
    version: 1,
    network: "testnet",
    networkId: asHex(hash(Buffer.from(Networks.TESTNET))),
    epoch: crypto.randomUUID(),
    core: contract(),
    coreHash: opaque(),
    verifierHash: opaque(),
    asset: NATIVE,
    scale: 7,
    sponsor: address(),
    payee: address(),
    worker: source.publicKey(),
    sensor: opaque(),
    dock: opaque(),
    observer: asHex(signer.rawPublicKey()),
    setup: "test-only",
    mission: policy(),
    payments: policy(),
  };
  const plan = createObserverPlan(deployment, Array.from({ length: 4 }, address));
  const config = {
    asset: deployment.asset,
    flight: deployment.mission.verifier,
    payments: deployment.payments.verifier,
    sensor: Buffer.from(deployment.sensor, "hex"),
    dock: Buffer.from(deployment.dock, "hex"),
    observer: signer.rawPublicKey(),
  };
  const opened = BigInt(now() - 30);
  const p = plan.funding.plan;
  const job: ChainJob = {
    terms: Buffer.from(termsHash(plan.id, p), "hex"),
    plan: planValue(p),
    opened,
    work_end: opened + BigInt(p.workSeconds),
    claim_end: opened + BigInt(p.workSeconds + p.filingSeconds),
    root: word(0n),
    attestation: word(0n),
    revision: 0,
    mask: 0,
    count: 0,
    paid: 0n,
    returned: 0n,
    revoked: false,
    revoked_at: 0n,
    closed: false,
    observed: 0n,
  };
  let time = now();
  const store = await openStore({
    network: "testnet",
    epoch: deployment.epoch,
    sqlitePath: ":memory:",
    clock: () => time,
    encryptionKey: crypto.getRandomValues(new Uint8Array(32)),
  });
  const actor = (await store.createSession()).actor;
  const operation = await store.enqueue(actor, {
    key: "observer-fixture",
    kind: "start",
    input: { kind: "payments" },
  });
  const work = await store.take(operation.operationId);
  if (!work) throw new Error("Missing lease");
  const state = {
    network: String(Networks.TESTNET),
    ledger: 1200,
    submits: 0,
    missing: false,
    old: false,
    lost: false,
  };
  const txs = new Map<string, rpc.Api.GetSuccessfulTransactionResponse>();
  function add(tx: Transaction) {
    const txHash = asHex(tx.hash());
    state.ledger++;
    const result = xdr.OperationResult.opInner(
      xdr.OperationResultTr.payment(xdr.PaymentResult.paymentSuccess()),
    );
    const response: rpc.Api.GetSuccessfulTransactionResponse = {
      status: rpc.Api.GetTransactionStatus.SUCCESS,
      txHash,
      latestLedger: state.ledger,
      oldestLedger: 1,
      oldestLedgerCloseTime: 0,
      latestLedgerCloseTime: now(),
      ledger: state.ledger,
      // Public RPC returns decimal strings despite the generated number type.
      createdAt: String(now() - 1) as unknown as number,
      applicationOrder: 1,
      feeBump: false,
      envelopeXdr: tx.toEnvelope(),
      resultXdr: new xdr.TransactionResult({
        result: xdr.TransactionResultResult.txSuccess([result]),
        feeCharged: 100n,
        ext: xdr.TransactionResultExt.v0(),
      }),
      resultMetaXdr: xdr.TransactionMeta.operations([]),
      events: { transactionEventsXdr: [], contractEventsXdr: [] },
    };
    txs.set(txHash, response);
    return { hash: txHash, index: 0, operationIndex: 0 as const };
  }
  type Server = Pick<
    rpc.Server,
    | "getNetwork"
    | "getLatestLedger"
    | "simulateTransaction"
    | "getTransaction"
    | "getAccount"
    | "sendTransaction"
  >;
  const server: Server = {
    getNetwork: async () => ({ passphrase: state.network, protocolVersion: "30" }),
    getLatestLedger: async () =>
      ({ sequence: state.ledger, closeTime: String(now()) }) as rpc.Api.GetLatestLedgerResponse,
    getAccount: async (addr) => new Account(addr, String(state.ledger)),
    simulateTransaction: async (tx) => {
      const op = (tx as Transaction).operations[0];
      if (op?.type !== "invokeHostFunction" || op.func.type !== "hostFunctionTypeInvokeContract")
        throw new Error("Unexpected invocation");
      const method = op.func.invokeContract.functionName.toString();
      if (method !== "config" && method !== "get") throw new Error("Only read methods are available");
      const output = coreABI.getFunc(method).outputs[0]!;
      const retval = coreABI.nativeToScVal(
        method === "config" ? config : job,
        output.type === "scSpecTypeResult" ? output.value.okType : output,
      );
      return {
        id: "fixture",
        _parsed: true,
        events: [],
        latestLedger: state.ledger,
        minResourceFee: "1000",
        transactionData: new SorobanDataBuilder().setResourceFee(1000),
        result: { auth: [], retval },
      };
    },
    getTransaction: async (hash) => {
      if (!state.missing && txs.has(hash)) return txs.get(hash)!;
      return {
        status: rpc.Api.GetTransactionStatus.NOT_FOUND,
        txHash: hash,
        latestLedger: state.ledger,
        latestLedgerCloseTime: now(),
        oldestLedger: 1,
        oldestLedgerCloseTime: state.old ? now() : 0,
      };
    },
    sendTransaction: async (tx) => {
      if (!(tx instanceof Transaction)) throw new Error("Unsupported envelope");
      state.submits++;
      const { hash } = add(tx);
      if (state.lost) throw new Error("Response lost");
      return { status: "PENDING", hash, latestLedger: state.ledger, latestLedgerCloseTime: now() };
    },
  };
  const payer = createClassicPayer({ deployment, source, server, store });
  const observer = createObserver({ deployment, signer, server, store });
  function signed({
    amount = "10",
    to = plan.recipients[0]!,
    asset = Asset.native(),
    memo = p.tickets[0]!,
    signing = source,
    extra = false,
    override,
  }: {
    amount?: string;
    to?: string;
    asset?: Asset;
    memo?: string;
    signing?: Keypair;
    extra?: boolean;
    override?: string;
  } = {}) {
    const builder = new TransactionBuilder(new Account(signing.publicKey(), String(state.ledger)), {
      fee: "100",
      networkPassphrase: Networks.TESTNET,
    })
      .setTimeout(90)
      .addMemo(Memo.hash(Buffer.from(memo, "hex")));
    const op = Operation.payment({ destination: to, asset, amount, source: override });
    builder.addOperation(op);
    if (extra) builder.addOperation(op);
    const tx = builder.build();
    tx.sign(signing);
    return add(tx);
  }
  async function reclaim() {
    time += store.leaseSeconds + 1;
    const resumed = await store.take(operation.operationId);
    if (!resumed) throw new Error("No replacement lease");
    return resumed.context.effects;
  }
  return {
    plan,
    source,
    signer,
    config,
    state,
    deployment,
    payer,
    observer,
    server,
    store,
    job,
    txs,
    work,
    actor,
    operation,
    effects: work.context.effects,
    signed,
    reclaim,
  };
}
