// Local-only RPC transport. Build real, signed SDK 17 envelopes and committed operation metadata.
import {
  asField,
  asHex,
  type ChainJob,
  type ChainRow,
  coreABI,
  type JobSpec,
  jobId,
  termsHash,
  word,
} from "@steed/chain";
import { type FundingRoute, openStore } from "@steed/db";
import { type Call, releaseKeys } from "@steed/engine";
import { paymentEvidenceRoot } from "@steed/prover";
import {
  claimContext,
  entitlement,
  feeCap,
  rawDigest,
  type Source,
  statement,
  TERMS,
  TESTNET,
} from "@steed/schema";
import {
  Account,
  Address,
  Contract,
  Keypair,
  nativeToScVal,
  rpc,
  SorobanDataBuilder,
  scValToNative,
  Transaction,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import {
  address,
  bytes,
  dataKey,
  jobKey,
  rowKey,
  symbol,
  typeDef,
  vecKey,
} from "../../sdk/src/storage.ts";
import {
  balance,
  data,
  entry,
  event,
  mockSuccess,
  pin,
  releaseEntries,
} from "../../sdk/test/fixture.ts";
import { createTestnetLedger, type TestnetServer } from "../src/index.ts";

const {
  ledgerEntryCreated: create,
  ledgerEntryState: state,
  ledgerEntryUpdated: update,
} = xdr.LedgerEntryChange;
const amount = (v: bigint) => nativeToScVal(v, { type: "i128" });
function fields(values: Record<string, xdr.ScVal>) {
  return xdr.ScVal.scvMap(
    Object.entries(values).map(([name, val]) => new xdr.ScMapEntry({ key: symbol(name), val })),
  );
}
function sourceOf(plan: ChainJob["plan"]): Source {
  return plan.source === 1 ? "simulator" : plan.source === 2 ? "contract" : "observer";
}
export function contextFor(id: string, j: ChainJob) {
  return claimContext(
    {
      id,
      source: sourceOf(j.plan),
      termsHash: asHex(j.terms),
      policyRoot: asField(j.plan.policy),
      workEnd: Number(j.work_end),
      claimEnd: Number(j.claim_end),
    },
    j.revision,
    {
      count: j.count,
      observedAt: Number(j.observed),
      root: asField(j.root),
      attestation: asHex(j.attestation),
    },
  );
}
export async function setup() {
  const sponsor = Keypair.random(),
    worker = Keypair.random(),
    relayer = Keypair.random();
  const sensor = Keypair.random(),
    dock = Keypair.random(),
    observer = Keypair.random();
  const authorities = {
    sensor,
    dock,
    observer,
    recipients: Array.from({ length: 4 }, () => Keypair.random().publicKey()),
    secret: crypto.getRandomValues(new Uint8Array(32)),
  };
  const d = {
    ...pin,
    sponsor: sponsor.publicKey(),
    worker: worker.publicKey(),
    sensor: asHex(sensor.rawPublicKey()),
    dock: asHex(dock.rawPublicKey()),
    observer: asHex(observer.rawPublicKey()),
  };
  const controls = {
    now: Math.floor(Date.now() / 1000),
    ledger: 640,
    lag: 0,
    network: String(TESTNET),
    code: false,
    hidden: false,
    drop: false,
    credit: false,
    approval: false,
    event: false,
    wrongAdmission: false,
    extraAuth: false,
    rejectSimulation: false,
    fee: 1000,
    simulated: 0,
  };
  const transactions = new Map<string, rpc.Api.GetSuccessfulTransactionResponse>();
  const signed: Transaction[] = [];
  const table = new Map<string, rpc.Api.LedgerEntryResult>();
  const jobs = new Map<string, ChainJob>();
  const clock = () => controls.now;
  const put = (key: xdr.ScVal, val: xdr.ScVal) => {
    const slot = dataKey(d.core, key);
    const row = { key: slot, val: data(d.core, key, val), lastModifiedLedgerSeq: controls.ledger };
    table.set(slot.toXdr("hex"), row);
    return entry(row.val);
  };
  const execute = (tx: Transaction) => {
    const op = tx.operations[0]!;
    if (op.type !== "invokeHostFunction" || op.func.type !== "hostFunctionTypeInvokeContract")
      throw Error("Invalid operation");
    const fn = op.func.invokeContract;
    const method = fn.functionName.toString();
    const args = fn.args.map((v) => scValToNative(v));
    const changes: xdr.LedgerEntryChange[] = [];
    const events: xdr.ContractEvent[] = [];
    const closed = BigInt(clock());
    let result: xdr.ScVal = xdr.ScVal.scvVoid();
    function transfer(from: string, to: string, value: bigint) {
      const base = 1_000_000_000_000n;
      changes.push(
        state(entry(balance(from, base))),
        update(entry(balance(from, base - value))),
        state(entry(balance(to, base))),
        update(entry(balance(to, base + value + (controls.credit ? 1n : 0n)))),
      );
      events.push(
        event(
          d.asset,
          [
            symbol("transfer"),
            new Address(from).toScVal(),
            new Address(to).toScVal(),
            xdr.ScVal.scvString("native"),
          ],
          amount(value),
        ),
      );
    }
    function save(id: string, job: ChainJob, initial = false) {
      const val = coreABI.nativeToScVal(job, typeDef("Job"));
      jobs.set(id, job);
      const row = put(jobKey(id), val);
      changes.push(initial ? create(row) : update(row));
    }
    if (method === "approve") {
      const key = vecKey("Approval", fn.args[0]!, fn.args[1]!);
      const slot = xdr.LedgerEntryData.contractData(
        new xdr.ContractDataEntry({
          ext: xdr.ExtensionPoint.v0(),
          contract: address(d.core),
          key,
          val: controls.approval ? xdr.ScVal.scvU64(1n) : fn.args[2]!,
          durability: xdr.ContractDataDurability.temporary,
        }),
      );
      changes.push(create(entry(slot)));
    } else if (method === "fund") {
      const plan: ChainJob["plan"] = args[0];
      const source = sourceOf(plan);
      const spec: JobSpec = {
        ...plan,
        source,
        nonce: asHex(plan.nonce),
        policyRoot: asField(plan.policy),
        tickets: plan.tickets.map(asHex),
        workSeconds: plan.work_secs,
        filingSeconds: plan.file_secs,
      };
      const id = jobId(d.core, plan.sponsor, spec.nonce);
      const terms = termsHash(id, spec);
      const work_end = closed + BigInt(plan.work_secs);
      save(
        id,
        {
          plan,
          terms: rawDigest(terms),
          opened: closed,
          work_end,
          claim_end: work_end + BigInt(plan.file_secs),
          revision: 0,
          paid: 0n,
          returned: 0n,
          mask: 0,
          count: 0,
          root: word(0n),
          attestation: word(0n),
          observed: 0n,
          revoked: false,
          revoked_at: 0n,
          closed: false,
        },
        true,
      );
      const fees = feeCap(source === "simulator" ? "mission" : "payments");
      const principal = source === "contract" ? 4n * TERMS.beneficiary : 0n;
      transfer(d.sponsor, d.core, fees + principal);
      events.push(
        event(
          d.core,
          [symbol("funded"), bytes(id)],
          fields({
            fees: amount(fees),
            principal: amount(principal),
            terms: bytes(terms),
          }),
        ),
      );
      if (fn.args[1]) {
        events.push(
          event(
            Address.fromScAddress(fn.contractAddress).toString(),
            [symbol("admitted"), bytes(id)],
            fields({
              expected: controls.wrongAdmission ? bytes("00".repeat(32)) : fn.args[1],
              version: xdr.ScVal.scvU32(1),
            }),
          ),
        );
      }
      result = bytes(id);
    } else {
      const id = asHex(args[0]);
      const job = { ...jobs.get(id)! };
      const source = sourceOf(job.plan);
      changes.push(state(entry(table.get(dataKey(d.core, jobKey(id)).toXdr("hex"))!.val)));
      if (method === "revoke") {
        job.revoked = true;
        job.revoked_at = closed;
        events.push(event(d.core, [symbol("revoked"), bytes(id)], fields({})));
      } else if (method === "close" || method === "claim") {
        const close = method === "close";
        const context = contextFor(id, job);
        const kind = source === "simulator" ? "mission" : "payments";
        const outcome = close ? 0 : Number(asField(args[3][0]));
        const cap = feeCap(kind);
        const delta = close ? 0n : entitlement(kind, outcome) - job.paid;
        job.paid += delta;
        job.returned = close ? cap - job.paid : 0n;
        job.closed = close || job.paid === cap;
        const principal = source === "contract" ? BigInt(job.count) * TERMS.beneficiary : 0n;
        const back = close && source === "contract" ? 4n * TERMS.beneficiary - principal : 0n;
        const row: ChainRow = {
          revision: ++job.revision,
          paid: job.paid,
          delta,
          refunded: job.returned,
          closed: job.closed,
          outcome,
          root: job.root,
          at: closed,
          principal,
          principal_back: back,
          count: job.count,
          context: rawDigest(context),
        };
        result = coreABI.nativeToScVal(row, typeDef("ResultRow"));
        changes.push(create(put(rowKey(id, row.revision), result)));
        transfer(d.core, close ? d.sponsor : d.payee, close ? job.returned + back : delta);
        events.push(
          event(
            d.core,
            [symbol("settled"), bytes(id), xdr.ScVal.scvU32(row.revision)],
            fields({ row: result }),
          ),
        );
      } else {
        const pay = method === "pay_once";
        job.count = method === "observe" ? args[2] : job.count + 1;
        job.observed = pay ? closed : method === "observe" ? args[3] : args[2];
        if (pay) job.mask |= 1 << args[1];
        const root = pay
          ? paymentEvidenceRoot(job.plan.tickets.slice(0, job.count).map(asHex))
          : asField(args[1]);
        job.root = word(root);
        job.attestation = rawDigest(
          statement(
            pay ? "book" : method === "observe" ? "observer" : "dock",
            { id, termsHash: asHex(job.terms) },
            { count: job.count, root, observedAt: Number(job.observed) },
          ),
        );
        events.push(
          event(
            d.core,
            [symbol("recorded"), bytes(id)],
            fields({
              count: xdr.ScVal.scvU32(job.count),
              root: xdr.ScVal.scvBytes(job.root),
            }),
          ),
        );
        if (pay) {
          transfer(d.core, args[2], TERMS.beneficiary);
          result = xdr.ScVal.scvBytes(job.root);
        }
      }
      save(id, job);
    }
    if (controls.event) events.pop();
    return mockSuccess(events, changes, result);
  };

  const range = () => ({
    latestLedger: controls.ledger,
    latestLedgerCloseTime: clock(),
    oldestLedger: 1,
    oldestLedgerCloseTime: clock() - 86400,
  });
  const server: TestnetServer = {
    getNetwork: async () => ({ passphrase: controls.network, protocolVersion: "30" }),
    getLatestLedger: async () =>
      ({
        sequence: controls.ledger,
        closeTime: String(clock() - controls.lag),
      }) as rpc.Api.GetLatestLedgerResponse,
    getLedgerEntries: async (...keys) => {
      const slots = releaseEntries(d, controls.code ? "code" : undefined);
      const entries = keys.flatMap((key) => {
        const result = slots.find((item) => item.key.equals(key)) ?? table.get(key.toXdr("hex"));
        return result ? [result] : [];
      });
      return { entries, latestLedger: controls.ledger };
    },
    getAccount: async (id) => new Account(id, String(controls.ledger)),
    simulateTransaction: async (tx, _, mode) => {
      controls.simulated++;
      const op = (tx as Transaction).operations[0];
      if (op?.type !== "invokeHostFunction" || mode !== "enforce")
        throw Error("Expected enforced authorization");
      const auth = op.auth?.slice() ?? [];
      if (controls.extraAuth) auth.push(auth[0]!);
      const base = { id: "simulate", _parsed: true as const, latestLedger: controls.ledger, events: [] };
      if (controls.rejectSimulation) return { ...base, error: "auth failure" };
      return {
        ...base,
        minResourceFee: String(controls.fee),
        transactionData: new SorobanDataBuilder().setResourceFee(controls.fee),
        result: { auth, retval: xdr.ScVal.scvVoid() },
      };
    },
    sendTransaction: async (tx) => {
      if (!(tx instanceof Transaction)) throw Error("Unexpected fee bump");
      if (
        tx.signatures.length !== 1 ||
        !Keypair.fromPublicKey(tx.source).verify(tx.hash(), tx.signatures[0]!.signature)
      )
        throw Error("Missing source signature");
      const hash = asHex(tx.hash());
      signed.push(tx);
      controls.ledger++;
      const packet = execute(tx);
      transactions.set(hash, {
        ...range(),
        ...packet,
        txHash: hash,
        applicationOrder: 1,
        feeBump: false,
        envelopeXdr: tx.toEnvelope(),
        status: rpc.Api.GetTransactionStatus.SUCCESS,
        ledger: controls.ledger,
        createdAt: String(clock()) as unknown as number,
      });
      if (controls.drop) throw Error("Connection lost after acceptance");
      return { status: "PENDING", hash, latestLedger: controls.ledger, latestLedgerCloseTime: clock() };
    },
    getTransaction: async (hash) =>
      (!controls.hidden && transactions.get(hash)) || {
        ...range(),
        txHash: hash,
        status: rpc.Api.GetTransactionStatus.NOT_FOUND,
      },
  };
  let queueTime = clock();
  const store = await openStore({
    sqlitePath: ":memory:",
    network: "testnet",
    epoch: d.epoch,
    clock: () => queueTime,
    encryptionKey: crypto.getRandomValues(new Uint8Array(32)),
  });
  const { actor } = await store.createSession();
  async function start(route?: FundingRoute) {
    const operation = await store.enqueue(
      actor,
      {
        kind: "start",
        key: crypto.randomUUID(),
        input: { kind: "payments" },
      },
      route,
    );
    const job = await store.take(operation.operationId);
    if (!job) throw Error("No lease");
    return job.context;
  }
  let context = await start();
  const options = {
    deployment: d,
    server,
    sponsor,
    worker,
    relayer,
    keys: releaseKeys(),
    authorities,
    clock,
  };
  let ledger = createTestnetLedger(options);
  async function perform(id: string, ...calls: Call[]) {
    return ledger.perform({ id, calls, history: [], context });
  }
  async function reclaim() {
    queueTime += store.leaseSeconds + 1;
    const next = await store.take(context.operationId);
    if (!next) throw Error("No fresh lease");
    context = next.context;
    ledger = createTestnetLedger(options);
  }
  return {
    options,
    ledger,
    perform,
    reclaim,
    controls,
    signed,
    transactions,
    jobs,
    store,
    start,
    context: () => context,
    swap: (value: typeof context) => {
      context = value;
    },
    advance: (now: number) => {
      queueTime = now;
      controls.now = now;
    },
  };
}

export type Fixture = Awaited<ReturnType<typeof setup>>;
/** A separate disposable fee payer closes through the in-memory transport, outside the worker. */
export async function externalRefund(f: Fixture, id: string) {
  const { server, deployment } = f.options;
  const payer = Keypair.random();
  const core = new Contract(deployment.core);
  const tx = new TransactionBuilder(new Account(payer.publicKey(), "1"), {
    fee: "100",
    networkPassphrase: TESTNET,
    timebounds: { minTime: 0, maxTime: f.controls.now + 60 },
  })
    .addOperation(core.call("close", bytes(id)))
    .build();
  tx.sign(payer);
  const { hash } = await server.sendTransaction(tx);
  const committed = f.transactions.get(hash)!;
  const { topics, data } = committed.events.contractEventsXdr[0]![1]!.body.value;
  const indexed: rpc.Api.EventResponse = {
    id: "1",
    type: "contract",
    ledger: committed.ledger,
    ledgerClosedAt: new Date(Number(committed.createdAt) * 1000).toISOString(),
    transactionIndex: 0,
    operationIndex: 0,
    txHash: hash,
    contractId: core,
    topic: topics,
    value: data,
  };
  const page: rpc.Api.GetEventsResponse = {
    events: [indexed],
    cursor: "1",
    latestLedger: committed.ledger,
    oldestLedger: 1,
    latestLedgerCloseTime: String(committed.createdAt),
    oldestLedgerCloseTime: "1",
  };
  const requests: rpc.Api.GetEventsRequest[] = [];
  server.getEvents = async (request) => {
    requests.push(request);
    return page;
  };
  return { indexed, page, requests, hash, tx };
}
export async function scenario(task: (fixture: Fixture) => Promise<void>) {
  const f = await setup();
  try {
    await task(f);
  } finally {
    await f.store.close();
  }
}
