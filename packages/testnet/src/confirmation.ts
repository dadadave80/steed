import {
  type Action,
  asField,
  asHex,
  type ChainJob,
  type ChainRow,
  coreABI,
  planValue,
  termsHash,
  word,
} from "@steed/chain";
import type { EffectJournal } from "@steed/db";
import type { ChainEffect } from "@steed/engine";
import { paymentEvidenceRoot } from "@steed/prover";
import { confirmation, type Deployment, rawDigest, statement, TERMS } from "@steed/schema";
import {
  type FundingGateway,
  gatewayFundingEffects,
  type InvocationEffects,
  invocationEffects,
  settlementEvent,
  type testnetRpc,
  transferEffect,
} from "@steed/sdk/rpc";
import { Address, nativeToScVal, type rpc, StrKey, scValToNative, xdr } from "@stellar/stellar-sdk";
import { deposit, requireScope } from "./policy.ts";

type Client = ReturnType<typeof testnetRpc>;
type Snapshot = {
  effect: ChainEffect;
  job?: string;
  row?: string;
};
const symbol = xdr.ScVal.scvSymbol;
const bytes = (hex: string) => xdr.ScVal.scvBytes(rawDigest(hex));
const i128 = (amount: bigint) => nativeToScVal(amount, { type: "i128" });
const data = (fields: Record<string, xdr.ScVal>) =>
  xdr.ScVal.scvMap(
    Object.keys(fields)
      .sort()
      .map((key) => new xdr.ScMapEntry({ key: symbol(key), val: fields[key]! })),
  );
const zero = new Uint8Array(32);

function match(condition: unknown): asserts condition {
  requireScope(condition, "UNTRUSTED_EVIDENCE");
}
function type(name: "Job" | "ResultRow") {
  return xdr.ScSpecTypeDef.scSpecTypeUdt(new xdr.ScSpecTypeUdt({ name }));
}
function decode<T>(value: xdr.ScVal, name: "Job" | "ResultRow"): T {
  const native = scValToNative(value);
  match(coreABI.nativeToScVal(native, type(name)).equals(value));
  return native as T;
}
function contractEvent(event: xdr.ContractEvent, contract: string) {
  return (
    event.type.equals(xdr.ContractEventType.contract) &&
    event.contractId?.equals(new xdr.ContractId(StrKey.decodeContract(contract)))
  );
}
function eventIndex(
  record: InvocationEffects,
  pin: Deployment,
  name: string,
  id: string,
  expected: xdr.ScVal,
) {
  const { events } = record;
  const byCore = (event: xdr.ContractEvent) => contractEvent(event, pin.core);
  const index = events.findIndex(byCore);
  const event = events[index];
  match(event && events.filter(byCore).length === 1);
  const body = event.body.value;
  match(
    body.topics.length === 2 &&
      body.topics[0]?.equals(symbol(name)) &&
      body.topics[1]?.equals(bytes(id)) &&
      body.data.equals(expected),
  );
  return index;
}
function writes(effects: InvocationEffects, pin: Deployment, key: xdr.ScVal, temporary = false) {
  const address = new Address(pin.core).toScAddress();
  const expected = temporary
    ? xdr.ContractDataDurability.temporary
    : xdr.ContractDataDurability.persistent;
  let before: xdr.ScVal | undefined,
    after: xdr.ScVal | undefined,
    created = false;
  for (const change of effects.changes) {
    if (change.type === "ledgerEntryRemoved") {
      const removed = change.value;
      match(
        removed.type !== "contractData" ||
          !removed.contractData.contract.equals(address) ||
          !removed.contractData.key.equals(key),
      );
      continue;
    }
    const entry = change.value.data;
    if (entry.type !== "contractData") continue;
    const item = entry.contractData;
    if (!item.contract.equals(address) || !item.key.equals(key)) continue;
    match(item.durability.equals(expected));
    if (change.type === "ledgerEntryState") {
      match(!before);
      before = item.val;
    } else {
      match(!after && (change.type === "ledgerEntryCreated" || change.type === "ledgerEntryUpdated"));
      created = change.type === "ledgerEntryCreated";
      after = item.val;
    }
  }
  match(after && created === !before);
  return { before, after };
}

function approved(
  record: InvocationEffects,
  pin: Deployment,
  action: Extract<Action, { method: "approve" }>,
): Snapshot {
  const { hash, ledger, closedAt, events } = record;
  match(
    record.returnValue.type === "scvVoid" &&
      closedAt < action.expires &&
      !events.some((e) => contractEvent(e, pin.core) || contractEvent(e, pin.asset)),
  );
  const key = xdr.ScVal.scvVec([
    symbol("Approval"),
    new Address(action.owner).toScVal(),
    bytes(action.mandate),
  ]);
  const { after } = writes(record, pin, key, true);
  match(after.equals(xdr.ScVal.scvU64(BigInt(action.expires))));
  // approve writes a temporary slot. It emits no contract event to index.
  return { effect: { method: "approve", confirmed: null, approval: { hash, ledger, closedAt } } };
}

function funded(
  record: InvocationEffects,
  pin: Deployment,
  id: string,
  action: Extract<Action, { method: "fund" }>,
  after: xdr.ScVal,
) {
  const { plan } = action;
  const terms = termsHash(id, plan);
  const opened = BigInt(record.closedAt);
  const work_end = opened + BigInt(plan.workSeconds);
  const initial: ChainJob = {
    plan: planValue(plan),
    terms: rawDigest(terms),
    opened,
    work_end,
    claim_end: work_end + BigInt(plan.filingSeconds),
    revision: 0,
    paid: 0n,
    returned: 0n,
    mask: 0,
    count: 0,
    root: zero,
    attestation: zero,
    observed: 0n,
    revoked: false,
    revoked_at: 0n,
    closed: false,
  };
  match(
    record.returnValue.equals(bytes(id)) && after.equals(coreABI.nativeToScVal(initial, type("Job"))),
  );
  const { fees, principal, total } = deposit(plan);
  const index = eventIndex(
    record,
    pin,
    "funded",
    id,
    data({
      fees: i128(fees),
      principal: i128(principal),
      terms: bytes(terms),
    }),
  );
  match(transferEffect(record, pin, pin.sponsor, pin.core, total) < index);
  return index;
}

function transition(
  record: InvocationEffects,
  pin: Deployment,
  id: string,
  action: Action,
  before: ChainJob,
  after: xdr.ScVal,
) {
  const at = record.closedAt;
  const next = { ...before };
  match(!before.closed);
  if (action.method !== "pay_once") {
    match(
      record.returnValue.type === "scvVoid" && !record.events.some((e) => contractEvent(e, pin.asset)),
    );
  }
  let index: number;
  if (action.method === "revoke") {
    match(!before.revoked);
    next.revoked = true;
    next.revoked_at = BigInt(at);
    index = eventIndex(record, pin, "revoked", id, data({}));
  } else {
    match(action.method === "seal" || action.method === "observe" || action.method === "pay_once");
    const domain = action.method === "seal" ? "dock" : action.method === "observe" ? "observer" : "book";
    const count = action.method === "observe" ? action.count : before.count + 1;
    const observedAt = action.method === "pay_once" ? at : action.at;
    match(
      count > before.count &&
        BigInt(at) < before.claim_end &&
        at >= observedAt &&
        BigInt(observedAt) >= before.opened &&
        BigInt(observedAt) >= before.observed &&
        BigInt(observedAt) < before.work_end &&
        (!before.revoked || BigInt(observedAt) < before.revoked_at),
    );
    const root =
      action.method === "pay_once"
        ? paymentEvidenceRoot(before.plan.tickets.slice(0, count).map(asHex))
        : action.root;
    next.observed = BigInt(observedAt);
    next.count = count;
    next.root = word(root);
    next.attestation = rawDigest(
      statement(domain, { id, termsHash: asHex(before.terms) }, { root, count, observedAt }),
    );
    index = eventIndex(
      record,
      pin,
      "recorded",
      id,
      data({
        count: xdr.ScVal.scvU32(count),
        root: xdr.ScVal.scvBytes(next.root),
      }),
    );
    if (action.method === "pay_once") {
      match(before.count === action.index && before.mask === (1 << action.index) - 1 && !before.revoked);
      next.mask |= 1 << action.index;
      match(record.returnValue.equals(xdr.ScVal.scvBytes(next.root)));
      match(transferEffect(record, pin, pin.core, action.to, TERMS.beneficiary) > index);
    }
  }
  match(after.equals(coreABI.nativeToScVal(next, type("Job"))));
  return index;
}

export async function verifyOperation(
  tx: rpc.Api.GetSuccessfulTransactionResponse,
  pin: Deployment,
  id: string,
  action: Action,
  client: Client,
  gateway?: FundingGateway,
): Promise<Snapshot> {
  const record =
    action.method === "fund" && gateway
      ? gatewayFundingEffects(tx, pin, action, gateway)
      : invocationEffects(tx, pin, action);
  const { hash, ledger, closedAt } = record;
  const { method } = action;
  if (method === "approve") return approved(record, pin, action);
  const key = xdr.ScVal.scvVec([symbol("Job"), bytes(id)]);
  const { before, after } = writes(record, pin, key);
  const job = decode<ChainJob>(after, "Job");
  const value = after.toXdr("base64");
  if (method === "claim" || method === "close") {
    const intent = action.method === "claim" ? action : ({ id, method: "close" } as const);
    const { row, confirmed } = await client.confirmSettlement(hash, intent);
    const original = settlementEvent(tx, pin, intent, row);
    match(
      confirmed.eventIndex === original.eventIndex &&
        confirmed.ledger === ledger &&
        confirmed.closedAt === closedAt &&
        row.revision === job.revision &&
        row.count === job.count &&
        row.paid === job.paid &&
        row.refunded === job.returned &&
        row.closed === job.closed &&
        asField(row.root) === asField(job.root),
    );
    const result = coreABI.nativeToScVal(row, type("ResultRow"));
    match(record.returnValue.equals(result));
    return { effect: { method, confirmed }, job: value, row: result.toXdr("base64") };
  }
  let index: number;
  if (method === "fund") {
    match(!before);
    index = funded(record, pin, id, action, after);
  } else {
    match(before);
    index = transition(record, pin, id, action, decode(before, "Job"), after);
  }
  const head = await client.readJob(id);
  match(
    head.opened === job.opened &&
      asHex(head.terms) === asHex(job.terms) &&
      head.revision >= job.revision &&
      head.count >= job.count &&
      (head.mask & job.mask) === job.mask &&
      (!job.revoked || (head.revoked && head.revoked_at === job.revoked_at)) &&
      (head.count > job.count ||
        (asHex(head.root) === asHex(job.root) && asHex(head.attestation) === asHex(job.attestation))),
  );
  return { effect: { method, confirmed: { hash, ledger, closedAt, eventIndex: index } }, job: value };
}

/** Journal the exact state at this invocation, independent of later tickets on the same job. */
export function checkpoint(journal: EffectJournal, action: Action) {
  let snapshot: Snapshot | undefined;
  const wrapped: EffectJournal = {
    prepare: (effect, attempt) => journal.prepare(effect, attempt),
    beginBroadcast: (effect) => journal.beginBroadcast(effect),
    async reserve(effect) {
      const state = await journal.reserve(effect);
      if (state.phase !== "confirmed") return state;
      const saved = state.result as { reference: unknown; snapshot: Snapshot };
      match(saved?.snapshot?.effect?.method === action.method);
      snapshot = saved.snapshot;
      return { ...state, result: saved.reference };
    },
    async settle(effect, phase, reference) {
      if (phase === "rejected") return journal.settle(effect, phase, reference);
      match(snapshot);
      await journal.settle(effect, phase, { reference, snapshot });
    },
  };
  return {
    wrapped,
    record: (result: Snapshot) => {
      snapshot = result;
    },
    recover(reference: { hash: string; ledger: number; createdAt: number }) {
      match(snapshot);
      const { effect, job, row } = snapshot;
      const ref = effect.confirmed ?? effect.approval;
      match(
        ref &&
          ref.hash === reference.hash &&
          ref.ledger === reference.ledger &&
          ref.closedAt === reference.createdAt,
      );
      if (effect.confirmed) confirmation.parse(effect.confirmed);
      return {
        effect,
        at: ref.closedAt,
        job: job ? decode<ChainJob>(xdr.ScVal.fromXdr(job, "base64"), "Job") : undefined,
        row: row ? decode<ChainRow>(xdr.ScVal.fromXdr(row, "base64"), "ResultRow") : undefined,
      };
    },
  };
}
