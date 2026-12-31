// Synthetic read-only RPC fixtures. Round-trip every wire object through SDK 17 XDR.
// Mocked transaction success is deliberately independent of any proof validity assertion.
import {
  asHex,
  type ChainJob,
  type ChainRow,
  coreABI,
  type JobSpec,
  jobId,
  keyArg,
  NATIVE,
  planValue,
  scValue,
  setupArg,
  termsHash,
  toInvocation,
  word,
} from "@steed/chain";
import {
  agreement,
  allocation,
  claimContext,
  type Deployment,
  entitlement,
  feeCap,
  type ProofBundle,
  rawDigest,
  receipt,
  type Source,
  statement,
  TERMS,
  TESTNET,
} from "@steed/schema";
import {
  Account,
  Contract,
  nativeToScVal,
  rpc,
  StrKey,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import manifest from "../../../circuits/release/manifest.json";
import mission from "../../../circuits/release/mission.vk.json";
import payments from "../../../circuits/release/payments.vk.json";
import type { LedgerReader, SettlementAction } from "../src/rpc";
import {
  address,
  bytes,
  dataKey,
  jobKey,
  persistent,
  rowKey,
  sha,
  symbol,
  typeDef,
  vecKey,
} from "../src/storage";

const ext = xdr.ExtensionPoint.v0();
const raw = (n: number) => new Uint8Array(32).fill(n);
const contract = (n: number) => StrKey.encodeContract(raw(n));
const account = (n: number) => StrKey.encodeEd25519PublicKey(raw(n));
const coreCode = new Uint8Array([0, 97, 115, 109, 1]);
const verifierCode = new Uint8Array([0, 97, 115, 109, 2]);
const policy = (kind: keyof typeof manifest.policies, id: number) => {
  const c = manifest.policies[kind];
  return {
    verifier: contract(id),
    keyHash: c.vk.sha256,
    programHash: c.wasm.sha256,
    provingKeyHash: c.zkey.sha256,
    circuitHash: c.r1csSha256,
  };
};
export const pin: Deployment = {
  version: 1,
  network: "testnet",
  networkId: sha(new TextEncoder().encode(TESTNET)),
  epoch: "test-fixture",
  setup: "test-only",
  asset: NATIVE,
  scale: 7,
  core: contract(1),
  sponsor: account(2),
  payee: account(3),
  worker: account(4),
  sensor: asHex(raw(5)),
  dock: asHex(raw(6)),
  observer: asHex(raw(7)),
  mission: policy("mission", 8),
  payments: policy("payments", 9),
  coreHash: sha(coreCode),
  verifierHash: sha(verifierCode),
};
export function data(id: string, key: xdr.ScVal, val: xdr.ScVal) {
  return xdr.LedgerEntryData.contractData(
    new xdr.ContractDataEntry({
      ext,
      contract: address(id),
      key,
      val,
      durability: persistent,
    }),
  );
}
function instance(id: string, code: string, key: xdr.ScVal, val: xdr.ScVal) {
  return data(
    id,
    xdr.ScVal.scvLedgerKeyContractInstance(),
    xdr.ScVal.scvContractInstance(
      new xdr.ScContractInstance({
        executable: xdr.ContractExecutable.contractExecutableWasm(rawDigest(code)),
        storage: [new xdr.ScMapEntry({ key, val })],
      }),
    ),
  );
}
function code(value: Uint8Array) {
  return xdr.LedgerEntryData.contractCode(
    new xdr.ContractCodeEntry({
      ext: xdr.ContractCodeEntryExt.v0(),
      hash: rawDigest(sha(value)),
      code: value,
    }),
  );
}
const amount = (n: bigint) => nativeToScVal(n, { type: "i128" });
export function balance(id: string, value: bigint) {
  const a = address(id);
  if (a.type === "scAddressTypeAccount")
    return xdr.LedgerEntryData.account(
      new xdr.AccountEntry({
        accountId: a.accountId,
        balance: value,
        seqNum: 5n,
        numSubEntries: 0,
        inflationDest: null,
        flags: 0,
        homeDomain: "",
        thresholds: new Uint8Array(4),
        signers: [],
        ext: xdr.AccountEntryExt.v0(),
      }),
    );
  return data(
    pin.asset,
    vecKey("Balance", xdr.ScVal.scvAddress(a)),
    xdr.ScVal.scvMap([new xdr.ScMapEntry({ key: symbol("amount"), val: amount(value) })]),
  );
}
export function event(id: string, topics: xdr.ScVal[], value: xdr.ScVal) {
  return new xdr.ContractEvent({
    ext,
    type: xdr.ContractEventType.contract,
    contractId: new xdr.ContractId(StrKey.decodeContract(id)),
    body: xdr.ContractEventBody.v0(new xdr.ContractEventV0({ topics, data: value })),
  });
}
export function entry(data: xdr.LedgerEntryData) {
  return new xdr.LedgerEntry({ lastModifiedLedgerSeq: 50, data, ext: xdr.LedgerEntryExt.v0() });
}
const {
  ledgerEntryCreated: created,
  ledgerEntryState: state,
  ledgerEntryUpdated: updated,
} = xdr.LedgerEntryChange;
export type FixtureOptions = {
  source?: Source;
  close?: boolean;
  prior?: boolean;
  historical?: boolean;
  feeBump?: boolean;
  mutation?:
    | "contract"
    | "asset"
    | "sender"
    | "recipient"
    | "transfer"
    | "credit"
    | "debit"
    | "divert"
    | "return"
    | "revision"
    | "record"
    | "eventId"
    | "context"
    | "duplicate"
    | "missing"
    | "success"
    | "result"
    | "stale"
    | "authority"
    | "key"
    | "code"
    | "job"
    | "payout"
    | "network"
    | "head"
    | "root";
  policyRoot?: string;
  evidenceRoot?: string;
  tickets?: string[];
  unrelated?: number;
  claimProof?: ProofBundle;
};
export function mockSuccess(
  events: xdr.ContractEvent[],
  changes: xdr.LedgerEntryChange[],
  returnValue: xdr.ScVal,
  innerHash?: Uint8Array,
  mutation?: FixtureOptions["mutation"],
): Pick<rpc.Api.GetSuccessfulTransactionResponse, "resultXdr" | "resultMetaXdr" | "events"> {
  const success = sha(new xdr.InvokeHostFunctionSuccessPreImage({ returnValue, events }).toXdr());
  const results = [
    xdr.OperationResult.opInner(
      xdr.OperationResultTr.invokeHostFunction(
        xdr.InvokeHostFunctionResult.invokeHostFunctionSuccess(
          mutation === "success" ? raw(26) : rawDigest(success),
        ),
      ),
    ),
  ];
  const result = new xdr.TransactionResult({
    feeCharged: 100n,
    ext: xdr.TransactionResultExt.v0(),
    result:
      mutation === "result"
        ? xdr.TransactionResultResult.txFailed(results)
        : innerHash
          ? xdr.TransactionResultResult.txFeeBumpInnerSuccess(
              new xdr.InnerTransactionResultPair({
                transactionHash: innerHash,
                result: new xdr.InnerTransactionResult({
                  feeCharged: 0n,
                  ext: xdr.InnerTransactionResultExt.v0(),
                  result: xdr.InnerTransactionResultResult.txSuccess(results),
                }),
              }),
            )
          : xdr.TransactionResultResult.txSuccess(results),
  });
  const meta = xdr.TransactionMeta.v4(
    new xdr.TransactionMetaV4({
      ext,
      txChangesBefore: [],
      txChangesAfter: [],
      events: [],
      diagnosticEvents: [],
      operations: [new xdr.OperationMetaV2({ ext, changes, events })],
      sorobanMeta: new xdr.SorobanTransactionMetaV2({
        ext: xdr.SorobanTransactionMetaExt.v0(),
        returnValue,
      }),
    }),
  );
  return {
    resultXdr: xdr.TransactionResult.fromXdr(result.toXdr()),
    resultMetaXdr: xdr.TransactionMeta.fromXdr(meta.toXdr()),
    events: { transactionEventsXdr: [], contractEventsXdr: [events] },
  };
}

function asEntries(values: xdr.LedgerEntryData[], mutation?: FixtureOptions["mutation"]) {
  const entries: rpc.Api.LedgerEntryResult[] = [];
  for (const val of values) {
    const key =
      val.type === "contractCode"
        ? xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: val.contractCode.hash }))
        : val.type === "contractData"
          ? dataKey(StrKey.encodeContract(val.contractData.contract.value.toXdr()), val.contractData.key)
          : null;
    if (!key) continue;

    const value = mutation === "code" && val.type === "contractCode" ? code(raw(9)) : val;
    entries.unshift({
      key,
      val: xdr.LedgerEntryData.fromXdr(value.toXdr()),
      lastModifiedLedgerSeq: 48,
    });
  }
  return entries;
}

export function releaseEntries(d: Deployment = pin, mutation?: FixtureOptions["mutation"]) {
  const config = setupArg({
    asset: d.asset,
    flight: d.mission.verifier,
    payments: d.payments.verifier,
    sensor: mutation === "authority" ? asHex(raw(50)) : d.sensor,
    dock: d.dock,
    observer: d.observer,
  });
  const values: xdr.LedgerEntryData[] = [
    instance(d.core, d.coreHash, vecKey("Config"), config),
    instance(d.mission.verifier, d.verifierHash, symbol("vk"), keyArg(mission)),
    instance(
      d.payments.verifier,
      d.verifierHash,
      symbol("vk"),
      keyArg(mutation === "key" ? mission : payments),
    ),
    code(coreCode),
    code(verifierCode),
  ];
  return asEntries(values, mutation);
}

/** An RPC whose history starts after the fixture's settlement. A ledger closes every five seconds. */
export function forget(
  oldestLedger = 51,
  latestLedger = 55,
  settled = 50,
): LedgerReader["getTransaction"] {
  // The SDK types close times as numbers but passes on the strings that Stellar's RPC sends.
  const closeTime = (ledger: number) => String(300 + (ledger - settled) * 5) as unknown as number;
  return async (txHash) => ({
    status: rpc.Api.GetTransactionStatus.NOT_FOUND,
    txHash,
    latestLedger,
    latestLedgerCloseTime: closeTime(latestLedger),
    oldestLedger,
    oldestLedgerCloseTime: closeTime(oldestLedger),
  });
}

export function fixture({
  source = "simulator",
  close = false,
  prior = false,
  historical = false,
  feeBump = false,
  mutation,
  policyRoot = "42",
  unrelated = 0,
  claimProof,
  evidenceRoot = "123",
  tickets,
}: FixtureOptions = {}) {
  const kind = source === "simulator" ? "mission" : "payments";
  const nonce = asHex(raw(10));
  const id = jobId(pin.core, pin.sponsor, nonce);
  const plan: JobSpec = {
    nonce,
    sponsor: pin.sponsor,
    owner: pin.sponsor,
    operator: pin.payee,
    worker: pin.worker,
    source,
    policyRoot,
    workSeconds: 600,
    filingSeconds: 300,
    tickets: tickets ?? (kind === "mission" ? [] : [11, 12, 13, 14].map((n) => asHex(raw(n)))),
  };
  const a = agreement.parse({
    version: 1,
    id,
    kind,
    network: pin.network,
    epoch: pin.epoch,
    core: pin.core,
    asset: pin.asset,
    verifier: pin[kind].verifier,
    source,
    termsHash: termsHash(id, plan),
    policyRoot,
    payee: pin.payee,
    sponsor: pin.sponsor,
    openedAt: 100,
    workEnd: 700,
    claimEnd: 1000,
  });
  const revision = prior ? 2 : 1;
  const paidBefore = prior ? entitlement(kind, kind === "mission" ? 0 : 3) : 0n;
  const outcome = close || kind === "mission" ? 0 : prior ? 4 : 3;
  const count = kind === "mission" ? 1 : (prior && !close ? 4 : 3) + unrelated;
  const observed = { count, observedAt: 200, root: evidenceRoot };
  const evidence = {
    ...observed,
    source,
    attestation: statement(
      source === "simulator" ? "dock" : source === "contract" ? "book" : "observer",
      a,
      observed,
    ),
  };
  const context = claimContext(a, revision - 1, evidence);
  const proof: ProofBundle = claimProof ?? {
    policy: kind,
    proof: {
      protocol: "groth16",
      curve: "bn128",
      pi_a: ["1", "2", "1"],
      pi_b: [
        ["3", "4"],
        ["5", "6"],
        ["1", "0"],
      ],
      pi_c: ["7", "8", "1"],
    },
    publicSignals: [
      String(outcome),
      policyRoot,
      evidenceRoot,
      "71",
      BigInt(`0x${context.slice(0, 32)}`).toString(),
      BigInt(`0x${context.slice(32)}`).toString(),
    ],
  };
  const action: SettlementAction = close
    ? { method: "close", id }
    : { method: "claim", prior: revision - 1, id, bundle: proof };
  const cap = feeCap(kind);
  const paid = close ? paidBefore : entitlement(kind, outcome);
  const closed = close || cap === paid;
  const principal = source === "contract" ? BigInt(count) * TERMS.beneficiary : 0n;
  const back = close && source === "contract" ? 4n * TERMS.beneficiary - principal : 0n;
  const at = close ? 1000 : prior ? 375 : 300;
  const row: ChainRow = {
    at: BigInt(at),
    revision,
    context: rawDigest(context),
    root: word(evidenceRoot),
    count,
    outcome,
    paid,
    delta: paid - paidBefore,
    refunded: close ? cap - paid : 0n,
    principal,
    principal_back: back,
    closed,
  };
  const before: ChainJob = {
    plan: planValue(plan),
    opened: 100n,
    work_end: 700n,
    claim_end: 1000n,
    paid: paidBefore,
    returned: 0n,
    revision: revision - 1,
    terms: rawDigest(a.termsHash),
    mask: source === "contract" ? (1 << count) - 1 : 0,
    count,
    root: row.root,
    attestation: rawDigest(evidence.attestation),
    observed: 200n,
    revoked: false,
    revoked_at: 0n,
    closed: false,
  };
  const after: ChainJob = { ...before, revision, paid, closed, returned: row.refunded };
  const head: ChainJob = { ...after };
  if (historical) Object.assign(head, { revision: 2, returned: cap - paid, closed: true });
  if (mutation === "head") head.paid += 1n;
  if (mutation === "job") head.terms = raw(45);
  if (mutation === "payout") head.paid -= TERMS.commission;
  if (mutation === "root") head.root = raw(38);
  const rowValue = (r: ChainRow) => coreABI.nativeToScVal(r, typeDef("ResultRow"));
  const asJob = (j: ChainJob) => data(pin.core, jobKey(id), coreABI.nativeToScVal(j, typeDef("Job")));
  const asRow = (r: ChainRow) => data(pin.core, rowKey(id, r.revision), rowValue(r));
  const payee = close ? pin.sponsor : pin.payee;
  const debit = close ? row.refunded + back : row.delta;
  const escrow = cap + back - paidBefore;
  const changes = [
    state(entry(asJob(before))),
    updated(entry(asJob(after))),
    created(entry(asRow(mutation === "record" ? { ...row, delta: 12n } : row))),
    state(entry(balance(pin.core, escrow))),
    updated(entry(balance(pin.core, escrow - debit + (mutation === "debit" ? 1n : 0n)))),
    state(entry(balance(payee, 55n))),
    updated(entry(balance(payee, 55n + debit + (mutation === "credit" ? 1n : 0n)))),
  ];
  const token = event(
    mutation === "asset" ? contract(88) : pin.asset,
    [
      symbol("transfer"),
      xdr.ScVal.scvAddress(address(mutation === "sender" ? account(80) : pin.core)),
      xdr.ScVal.scvAddress(address(mutation === "recipient" ? account(81) : payee)),
      xdr.ScVal.scvString("native"),
    ],
    amount(debit + (mutation === "transfer" ? 1n : 0n)),
  );
  const settled = event(
    mutation === "contract" ? contract(89) : pin.core,
    [
      symbol("settled"),
      bytes(mutation === "eventId" ? nonce : id),
      xdr.ScVal.scvU32(mutation === "revision" ? 77 : revision),
    ],
    xdr.ScVal.scvMap([
      new xdr.ScMapEntry({
        key: symbol("row"),
        val: rowValue(mutation === "context" ? { ...row, context: raw(7) } : row),
      }),
    ]),
  );
  const events = [token, settled];
  if (mutation === "duplicate") events.push(token);
  const returnValue = rowValue(mutation === "return" ? { ...row, paid: 327n } : row);
  const invocation = toInvocation(action);
  const call = new Contract(mutation === "divert" ? contract(99) : pin.core).call(
    invocation.method,
    ...invocation.args.map(scValue),
  );
  const tx = new TransactionBuilder(new Account(pin.worker, "5"), {
    fee: "100",
    networkPassphrase: TESTNET,
  })
    .addOperation(call)
    .setTimebounds(0, 5000)
    .build();
  const envelope = feeBump
    ? TransactionBuilder.buildFeeBumpTransaction(pin.sponsor, "200", tx, TESTNET)
    : tx;
  const confirmed = { hash: asHex(envelope.hash()), ledger: 50, closedAt: at, eventIndex: 1 };
  const transaction: rpc.Api.GetSuccessfulTransactionResponse = {
    status: rpc.Api.GetTransactionStatus.SUCCESS,
    txHash: confirmed.hash,
    latestLedger: 55,
    latestLedgerCloseTime: at + 25,
    oldestLedger: 1,
    oldestLedgerCloseTime: 25,
    ledger: 50,
    createdAt: at,
    applicationOrder: 1,
    feeBump,
    envelopeXdr: xdr.TransactionEnvelope.fromXdr(envelope.toXdr(), "base64"),
    ...mockSuccess(events, changes, returnValue, feeBump ? tx.hash() : undefined, mutation),
  };
  const bundle = receipt.parse({
    version: 1,
    publicId: `fixture_public_id_${revision}`,
    previous: prior ? "fixture_public_id_1" : null,
    agreement: a,
    revision,
    action: action.method,
    context,
    evidence: close ? null : evidence,
    proof: close ? null : proof,
    keyHash: pin[kind].keyHash,
    fees: allocation(cap, paid, closed),
    delta: row.delta.toString(),
    principal: source === "contract" ? allocation(4n * TERMS.beneficiary, principal, closed) : null,
    outcome: close ? null : outcome,
    confirmed,
    settledAt: at,
  });
  // The settlement wrote both entries at ledger 50. A stale node has not reached it.
  const written = mutation === "stale" ? 48 : confirmed.ledger;
  const entries = asEntries([asJob(head), asRow(row)]).map((item) => ({
    ...item,
    lastModifiedLedgerSeq: written,
  }));
  const reader: LedgerReader = {
    async getNetwork() {
      return { passphrase: mutation === "network" ? "other" : TESTNET, protocolVersion: "30" };
    },
    async getTransaction() {
      return transaction;
    },
    async getLedgerEntries(...keys) {
      const found = [...releaseEntries(pin, mutation), ...entries]
        .filter(({ key }) => keys.some((k) => k.equals(key)))
        .filter(({ key }) => mutation !== "missing" || !key.equals(dataKey(pin.core, jobKey(id))));
      return { entries: found, latestLedger: mutation === "stale" ? 49 : 55 };
    },
  };
  return { bundle, reader, transaction, action, row, before, head, plan, confirmed };
}
