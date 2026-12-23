import {
  type Action,
  asField,
  asHex,
  type ChainJob,
  type ChainRow,
  coreABI,
  jobId,
  termsHash,
  toInvocation,
} from "@steed/chain";
import {
  type Confirmation,
  claimContext,
  type Deployment,
  digest,
  entitlement,
  feeCap,
  rawDigest,
  TERMS,
  TESTNET,
} from "@steed/schema";
import {
  Address,
  Contract,
  FeeBumpTransaction,
  Keypair,
  nativeToScVal,
  rpc,
  StrKey,
  scValToNative,
  type Transaction,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import { requireMatch, testnetPin } from "./pins";
import {
  address,
  bytes,
  dataKey,
  decode,
  jobKey,
  persistent,
  planFor,
  rowKey,
  sha,
  symbol,
  typeDef,
  vecKey,
} from "./storage";

export type SettlementAction = Extract<Action, { method: "claim" }> | { method: "close"; id: string };
export type InvocationEffects = {
  hash: string;
  ledger: number;
  closedAt: number;
  returnValue: xdr.ScVal;
  events: xdr.ContractEvent[];
  changes: xdr.LedgerEntryChange[];
};

/** Check the signed envelope, any fee-bump wrapper and the one executed host result together. */
export function confirmedInvocation(tx: rpc.Api.GetSuccessfulTransactionResponse) {
  const envelope = TransactionBuilder.fromXdr(tx.envelopeXdr, TESTNET);
  const outer = tx.resultXdr.result;
  const bumped = envelope instanceof FeeBumpTransaction;
  requireMatch(
    tx.feeBump === bumped &&
      asHex(envelope.hash()) === tx.txHash &&
      (bumped ? outer.type === "txFeeBumpInnerSuccess" : outer.type === "txSuccess"),
  );
  const inner = bumped ? envelope.innerTransaction : envelope;
  if (outer.type === "txFeeBumpInnerSuccess") {
    requireMatch(outer.innerResultPair.transactionHash.toXdr("hex") === asHex(inner.hash()));
  }
  const operation = inner.operations[0];
  requireMatch(
    inner.operations.length === 1 &&
      operation?.type === "invokeHostFunction" &&
      operation.func.type === "hostFunctionTypeInvokeContract",
  );
  const result = outer.type === "txFeeBumpInnerSuccess" ? outer.innerResultPair.result.result : outer;
  requireMatch(result.type === "txSuccess" && result.results.length === 1);
  const op = result.results[0];
  requireMatch(op?.type === "opInner" && op.value.type === "invokeHostFunction");
  const invocation = op.value.invokeHostFunctionResult;
  requireMatch(invocation.type === "invokeHostFunctionSuccess");
  return { inner, call: operation.func.invokeContract, success: invocation.success };
}

function successfulResult(tx: rpc.Api.GetSuccessfulTransactionResponse, action: Action, core: string) {
  const { call, success } = confirmedInvocation(tx);
  const expected = toInvocation(action);
  requireMatch(
    call.contractAddress.equals(address(core)) &&
      call.functionName.toString() === expected.method &&
      call.args.length === expected.args.length &&
      call.args.every((arg, index) => arg.toXdr("hex") === expected.args[index]),
  );
  return success;
}

/** Public RPC serializes some 64-bit timestamps as strings despite SDK 17's numeric declaration. */
export function ledgerTimestamp(value: unknown): number {
  const n = typeof value === "string" && /^[1-9][0-9]{0,15}$/.test(value) ? Number(value) : value;
  requireMatch(typeof n === "number" && Number.isSafeInteger(n) && n > 0);
  return n;
}

/** Read committed operation metadata only. Diagnostic events can include failed calls. */
export function invocationEffects(
  tx: rpc.Api.GetTransactionResponse,
  pin: Deployment,
  action: Action,
): InvocationEffects {
  const release = testnetPin(pin);
  successful(tx);
  return committedEffects(tx, successfulResult(tx, action, release.core));
}

function successful(
  tx: rpc.Api.GetTransactionResponse,
): asserts tx is rpc.Api.GetSuccessfulTransactionResponse {
  requireMatch(tx.status !== rpc.Api.GetTransactionStatus.NOT_FOUND, "HISTORY_UNAVAILABLE");
  requireMatch(
    tx.status === rpc.Api.GetTransactionStatus.SUCCESS &&
      Number.isSafeInteger(tx.ledger) &&
      tx.ledger > 0 &&
      tx.ledger <= tx.latestLedger,
  );
}

function committedEffects(
  tx: rpc.Api.GetSuccessfulTransactionResponse,
  success: ReturnType<typeof confirmedInvocation>["success"],
): InvocationEffects {
  const meta = tx.resultMetaXdr;
  requireMatch((meta.type === "v4" || meta.type === "v3") && meta.value.operations.length === 1);
  requireMatch(meta.value.sorobanMeta !== null);
  const events = meta.type === "v4" ? meta.value.operations[0]!.events : meta.value.sorobanMeta!.events;
  const returnValue = meta.value.sorobanMeta.returnValue ?? xdr.ScVal.scvVoid();
  const committed = new xdr.InvokeHostFunctionSuccessPreImage({ events, returnValue });
  requireMatch(sha(committed.toXdr()) === success.toXdr("hex"));
  if (tx.returnValue) requireMatch(returnValue.equals(tx.returnValue));
  const indexed = tx.events.contractEventsXdr;
  if (indexed.length) {
    requireMatch(
      indexed.length === 1 &&
        indexed[0]?.length === events.length &&
        events.every((event, i) => event.equals(indexed[0]![i]!)),
    );
  }
  return {
    hash: tx.txHash,
    ledger: tx.ledger,
    closedAt: ledgerTimestamp(tx.createdAt),
    events,
    returnValue,
    changes: meta.value.operations[0]!.changes,
  };
}

/** A separate server-side pin, never part of a receipt or a settlement deployment. */
export type FundingGateway = { address: string; wasmHash: string; policyHash: string };
type Fund = Extract<Action, { method: "fund" }>;

export function gatewayFundingKeys(pin: Deployment, gateway: FundingGateway) {
  const { core, asset, mission, payments, sponsor, payee, worker } = testnetPin(pin);
  const distinct = [core, asset, mission.verifier, payments.verifier, sponsor, payee, worker];
  requireMatch(
    gateway &&
      typeof gateway.address === "string" &&
      StrKey.isValidContract(gateway.address) &&
      !distinct.includes(gateway.address) &&
      [gateway.wasmHash, gateway.policyHash].every(
        (v) => digest.safeParse(v).success && v !== "0".repeat(64),
      ) &&
      new Set([pin.coreHash, pin.verifierHash, gateway.wasmHash, gateway.policyHash]).size === 4,
    "ARTIFACT_MISMATCH",
  );
  return [
    new Contract(gateway.address).getFootprint(),
    xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: rawDigest(gateway.wasmHash) })),
    dataKey(gateway.address, xdr.ScVal.scvExecutableTag("admission")),
    xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: rawDigest(gateway.policyHash) })),
  ] as const;
}

/** Validate the single sponsored operation and every approved descendant before signing. */
export function assertGatewayFunding(
  tx: Transaction,
  pin: Deployment,
  action: Fund,
  gateway: FundingGateway,
) {
  const keys = gatewayFundingKeys(pin, gateway);
  requireMatch(
    action.method === "fund" &&
      action.plan.sponsor === pin.sponsor &&
      action.plan.owner !== gateway.address &&
      action.plan.worker === pin.worker &&
      action.plan.operator === pin.payee &&
      tx.networkPassphrase === TESTNET &&
      tx.source === pin.sponsor,
  );
  const envelope = tx.toEnvelope();
  requireMatch(envelope.type === "envelopeTypeTx" && envelope.value.tx.ext.type === "sorobanData");
  const { readOnly, readWrite } = envelope.value.tx.ext.sorobanData.resources.footprint;
  const footprint = [...readOnly, ...readWrite];
  requireMatch(
    keys.every((key) => footprint.filter((k) => k.equals(key)).length === 1),
    "ARTIFACT_MISMATCH",
  );
  const op = tx.operations[0];
  requireMatch(
    tx.operations.length === 1 &&
      op?.type === "invokeHostFunction" &&
      !op.source &&
      op.func.type === "hostFunctionTypeInvokeContract" &&
      op.auth?.length === 1,
  );
  const call = op.func.invokeContract;
  const auth = op.auth[0]!;
  const root = auth.rootInvocation;
  requireMatch(
    call.contractAddress.equals(address(gateway.address)) &&
      call.functionName.equals(symbol("fund").sym) &&
      call.args.length === 2 &&
      call.args[0]?.toXdr("hex") === toInvocation(action).args[0] &&
      call.args[1]?.equals(bytes(gateway.policyHash)) &&
      auth.credentials.type === "sorobanCredentialsSourceAccount" &&
      root.function.type === "sorobanAuthorizedFunctionTypeContractFn" &&
      root.function.contractFn.equals(call) &&
      root.subInvocations.length === 1,
  );
  const nested = root.subInvocations[0]!;
  requireMatch(nested.function.type === "sorobanAuthorizedFunctionTypeContractFn");
  const core = nested.function.contractFn;
  requireMatch(
    core.contractAddress.equals(address(pin.core)) &&
      core.functionName.equals(call.functionName) &&
      core.args.length === 1 &&
      core.args[0]?.equals(call.args[0]!) &&
      nested.subInvocations.length === 1,
  );
  const leaf = nested.subInvocations[0]!;
  requireMatch(
    leaf.function.type === "sorobanAuthorizedFunctionTypeContractFn" && !leaf.subInvocations.length,
  );
  const transfer = leaf.function.contractFn;
  const { source } = action.plan;
  const total =
    feeCap(source === "simulator" ? "mission" : "payments") +
    (source === "contract" ? BigInt(TERMS.count) * TERMS.beneficiary : 0n);
  requireMatch(
    transfer.contractAddress.equals(address(pin.asset)) &&
      transfer.functionName.equals(symbol("transfer").sym) &&
      transfer.args.length === 3 &&
      transfer.args[0]?.equals(new Address(pin.sponsor).toScVal()) &&
      transfer.args[1]?.equals(new Address(pin.core).toScVal()) &&
      transfer.args[2]?.equals(nativeToScVal(total, { type: "i128" })),
  );
  return total;
}

/** Only funding may have this wrapper. Direct invocation and settlement checks never unwrap. */
export function gatewayFundingEffects(
  tx: rpc.Api.GetTransactionResponse,
  pin: Deployment,
  action: Fund,
  gateway: FundingGateway,
): InvocationEffects {
  successful(tx);
  const { inner, success } = confirmedInvocation(tx);
  const total = assertGatewayFunding(inner, pin, action, gateway);
  const signature = inner.signatures[0];
  requireMatch(
    !tx.feeBump &&
      inner.signatures.length === 1 &&
      signature &&
      Keypair.fromPublicKey(pin.sponsor).verify(inner.hash(), signature.signature),
  );
  const record = committedEffects(tx, success);
  const id = jobId(pin.core, pin.sponsor, action.plan.nonce);
  requireMatch(record.returnValue.equals(bytes(id)));
  const index = transferEffect(record, pin, pin.sponsor, pin.core, total);
  const event = (contract: string, topic: "funded" | "admitted", after: number) => {
    const matches = record.events.filter((e) => fromContract(e, contract));
    const entry = matches[0];
    requireMatch(matches.length === 1 && entry && record.events.indexOf(entry) > after);
    const { topics, data } = entry.body.value;
    requireMatch(
      topics.length === 2 && topics[0]?.equals(symbol(topic)) && topics[1]?.equals(bytes(id)),
    );
    return { index: record.events.indexOf(entry), data };
  };
  const funded = event(pin.core, "funded", index);
  const fees = feeCap(action.plan.source === "simulator" ? "mission" : "payments");
  requireMatch(
    funded.data.equals(
      xdr.ScVal.scvMap([
        new xdr.ScMapEntry({ key: symbol("fees"), val: nativeToScVal(fees, { type: "i128" }) }),
        new xdr.ScMapEntry({
          key: symbol("principal"),
          val: nativeToScVal(total - fees, { type: "i128" }),
        }),
        new xdr.ScMapEntry({ key: symbol("terms"), val: bytes(termsHash(id, action.plan)) }),
      ]),
    ),
  );
  const admitted = event(gateway.address, "admitted", funded.index).data;
  requireMatch(admitted.type === "scvMap" && admitted.map?.length === 2);
  const [expected, version] = admitted.map;
  requireMatch(
    expected?.key.equals(symbol("expected")) &&
      expected.val.equals(bytes(gateway.policyHash)) &&
      version?.key.equals(symbol("version")) &&
      version.val.type === "scvU32" &&
      version.val.u32 > 0,
  );
  return record;
}

function fromContract(event: xdr.ContractEvent, id: string) {
  const sc = address(id);
  return (
    sc.type === "scAddressTypeContract" &&
    event.type.equals(xdr.ContractEventType.contract) &&
    event.contractId?.equals(sc.contractId)
  );
}

/** Tokens paid by Steed always use the native SAC and unmuxed addresses. */
export function transferIndex(
  events: xdr.ContractEvent[],
  pin: Deployment,
  from: string,
  to: string,
  amount: bigint,
) {
  testnetPin(pin);
  requireMatch(amount > 0n && from !== to);
  const index = events.findIndex((event) => fromContract(event, pin.asset));
  const token = events[index];
  requireMatch(token && events.filter((event) => fromContract(event, pin.asset)).length === 1);
  const { topics, data } = token.body.value;
  requireMatch(
    topics.length === 4 &&
      topics[0]?.equals(symbol("transfer")) &&
      topics[1]?.equals(new Address(from).toScVal()) &&
      topics[2]?.equals(new Address(to).toScVal()) &&
      topics[3]?.equals(xdr.ScVal.scvString("native")) &&
      data.equals(nativeToScVal(amount, { type: "i128" })),
  );
  return index;
}

function stored(data: xdr.LedgerEntryData, contract: string, key: xdr.ScVal) {
  if (data.type !== "contractData") return;
  const row = data.contractData;
  if (row.durability.equals(persistent) && row.contract.equals(address(contract)) && row.key.equals(key))
    return row.val;
}

function balance(data: xdr.LedgerEntryData, asset: string, account: string): bigint | undefined {
  const a = address(account);
  if (a.type === "scAddressTypeAccount") {
    if (data.type === "account" && data.account.accountId.equals(a.accountId))
      return data.account.balance;
    return;
  }
  const value = stored(data, asset, vecKey("Balance", xdr.ScVal.scvAddress(a)));
  if (!value) return;
  const amount = scValToNative(value)?.amount;
  requireMatch(typeof amount === "bigint" && amount >= 0n);
  return amount;
}

/** Fee debits/refunds are transaction-level effects and are excluded from operation deltas. */
export function transferEffect(
  effects: InvocationEffects,
  pin: Deployment,
  from: string,
  to: string,
  amount: bigint,
) {
  const index = transferIndex(effects.events, pin, from, to, amount);
  for (const [party, expected] of [
    [from, -amount],
    [to, amount],
  ] as const) {
    let before: bigint | undefined;
    let after: bigint | undefined;
    for (const change of effects.changes) {
      if (change.type === "ledgerEntryRemoved") continue;
      const value = balance(change.value.data, pin.asset, party);
      if (value === undefined) continue;
      if (change.type === "ledgerEntryState" || change.type === "ledgerEntryRestored") {
        requireMatch(before === undefined);
        before = value;
      } else {
        requireMatch(after === undefined);
        after = value;
        if (change.type === "ledgerEntryCreated") {
          requireMatch(before === undefined && party === to && to.startsWith("C"));
          before = 0n;
        }
      }
    }
    requireMatch(before !== undefined && after !== undefined && after - before === expected);
  }
  return index;
}

function jobTransition(effects: InvocationEffects, pin: Deployment, id: string, row: ChainRow) {
  const job = jobKey(id);
  const receipt = rowKey(id, row.revision);
  let before: ChainJob | undefined;
  let after: ChainJob | undefined;
  let created = false;
  for (const change of effects.changes) {
    if (change.type === "ledgerEntryRemoved") continue;
    const data = change.value.data;
    const entry = stored(data, pin.core, job);
    if (entry) {
      if (change.type === "ledgerEntryState") {
        requireMatch(!before);
        before = decode<ChainJob>(entry, "Job");
      } else {
        requireMatch(change.type === "ledgerEntryUpdated" && !after);
        after = decode<ChainJob>(entry, "Job");
      }
    }
    const record = stored(data, pin.core, receipt);
    if (record) {
      requireMatch(
        change.type === "ledgerEntryCreated" && !created && record.equals(effects.returnValue),
      );
      created = true;
    }
  }
  requireMatch(
    before &&
      after &&
      created &&
      !before.closed &&
      before.returned === 0n &&
      before.revision + 1 === row.revision &&
      before.paid + row.delta === row.paid,
  );
  const expected: ChainJob = {
    ...before,
    revision: row.revision,
    paid: row.paid,
    returned: row.refunded,
    closed: row.closed,
  };
  const ty = typeDef("Job");
  requireMatch(coreABI.nativeToScVal(expected, ty).equals(coreABI.nativeToScVal(after, ty)));
  return after;
}

export function verifySettled(
  effects: InvocationEffects,
  pin: Deployment,
  action: SettlementAction,
  row: ChainRow,
) {
  const { events, returnValue, hash, ledger, closedAt } = effects;
  const { id } = action;
  requireMatch(
    returnValue.equals(coreABI.nativeToScVal(row, typeDef("ResultRow"))) &&
      row.at === BigInt(closedAt) &&
      row.revision >= 1,
  );
  const eventIndex = events.findIndex((event) => fromContract(event, pin.core));
  requireMatch(eventIndex >= 0 && events.filter((event) => fromContract(event, pin.core)).length === 1);
  const { topics, data } = events[eventIndex]!.body.value;
  const value = xdr.ScVal.scvMap([new xdr.ScMapEntry({ key: symbol("row"), val: returnValue })]);
  requireMatch(
    topics.length === 3 &&
      topics[0]?.equals(symbol("settled")) &&
      topics[1]?.equals(bytes(id)) &&
      topics[2]?.equals(xdr.ScVal.scvU32(row.revision)) &&
      data.equals(value),
  );
  const job = jobTransition(effects, pin, id, row);
  const plan = planFor(pin, id, job);
  const { source, policyRoot } = plan;
  const kind = source === "simulator" ? "mission" : "payments";
  const cap = feeCap(kind);
  const evidence = {
    root: asField(job.root),
    attestation: asHex(job.attestation),
    count: job.count,
    observedAt: Number(job.observed),
  };
  const context = claimContext(
    {
      id,
      termsHash: asHex(job.terms),
      policyRoot,
      source,
      workEnd: Number(job.work_end),
      claimEnd: Number(job.claim_end),
    },
    row.revision - 1,
    evidence,
  );
  requireMatch(
    row.count === job.count &&
      asHex(row.root) === asHex(job.root) &&
      context === asHex(row.context) &&
      row.paid >= 0n &&
      row.paid <= cap &&
      row.principal === (source === "contract" ? BigInt(job.count) * TERMS.beneficiary : 0n) &&
      row.principal_back ===
        (source === "contract" && row.closed ? 4n * TERMS.beneficiary - row.principal : 0n),
  );
  if (action.method === "claim") {
    const [outcome, policy, root, , hi, lo] = action.bundle.publicSignals;
    requireMatch(
      action.prior + 1 === row.revision &&
        kind === action.bundle.policy &&
        row.at >= job.observed &&
        row.at < job.claim_end &&
        row.count > 0 &&
        row.outcome <= (kind === "mission" ? 1 : Math.min(row.count, TERMS.count)) &&
        row.paid === entitlement(kind, row.outcome) &&
        row.delta > 0n &&
        row.delta <= row.paid &&
        row.refunded === 0n &&
        row.closed === (row.paid === cap) &&
        String(row.outcome) === outcome &&
        policyRoot === policy &&
        evidence.root === root &&
        hi === BigInt(`0x${context.slice(0, 32)}`).toString() &&
        lo === BigInt(`0x${context.slice(32)}`).toString(),
    );
  } else {
    requireMatch(
      row.at >= job.claim_end &&
        row.closed &&
        row.outcome === 0 &&
        row.delta === 0n &&
        row.refunded === cap - row.paid &&
        row.refunded > 0n,
    );
  }
  const close = action.method === "close";
  const paid = close ? row.refunded + row.principal_back : row.delta;
  const recipient = close ? pin.sponsor : pin.payee;
  requireMatch(transferEffect(effects, pin, pin.core, recipient, paid) < eventIndex);
  return { confirmed: { hash, ledger, closedAt, eventIndex }, job };
}

/** The supplied row must be the persistent ResultRow at the exact revision, not the newest one. */
export function settlementEvent(
  tx: rpc.Api.GetTransactionResponse,
  pin: Deployment,
  action: SettlementAction,
  row: ChainRow,
): Confirmation {
  return verifySettled(invocationEffects(tx, pin, action), pin, action, row).confirmed;
}
