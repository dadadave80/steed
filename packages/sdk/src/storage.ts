import {
  asField,
  asHex,
  type ChainJob,
  coreABI,
  type JobSpec,
  jobId,
  setupArg,
  termsHash,
} from "@steed/chain";
import { type Deployment, feeCap, field, rawDigest, sourceTag, statement, TERMS } from "@steed/schema";
import { Address, hash, type rpc, scValToNative, xdr } from "@stellar/stellar-sdk";
import { LedgerError, release, requireMatch } from "./pins";

export const sha = (bytes: Uint8Array) => asHex(hash(bytes));
export const symbol = xdr.ScVal.scvSymbol;
export const bytes = (hex: string) => xdr.ScVal.scvBytes(rawDigest(hex));
export const vecKey = (name: string, ...parts: xdr.ScVal[]) =>
  xdr.ScVal.scvVec([symbol(name), ...parts]);
export const jobKey = (id: string) => vecKey("Job", bytes(id));
export const rowKey = (id: string, revision: number) =>
  vecKey("Receipt", bytes(id), xdr.ScVal.scvU32(revision));
export const persistent = xdr.ContractDataDurability.persistent;
export function address(id: string) {
  return new Address(id).toScAddress();
}
export function dataKey(contract: string, key: xdr.ScVal) {
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({ contract: address(contract), key, durability: persistent }),
  );
}
function codeKey(hex: string) {
  return xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: rawDigest(hex) }));
}

export function typeDef(name: "Job" | "ResultRow") {
  return xdr.ScSpecTypeDef.scSpecTypeUdt(new xdr.ScSpecTypeUdt({ name }));
}
export function decode<T>(value: xdr.ScVal, name: "Job" | "ResultRow"): T {
  const ty = typeDef(name);
  const decoded = scValToNative(value);
  // Reject extra fields and integer width substitutions before exposing a typed row.
  requireMatch(value.equals(coreABI.nativeToScVal(decoded, ty)));
  return decoded as T;
}

export function planFor(pin: Deployment, id: string, job: ChainJob): JobSpec {
  const p = job.plan;
  const source = (["simulator", "contract", "observer"] as const)[p.source - 1];
  requireMatch(source && sourceTag[source] === p.source);
  const plan = {
    source,
    owner: p.owner,
    operator: p.operator,
    worker: p.worker,
    sponsor: p.sponsor,
    nonce: asHex(p.nonce),
    policyRoot: asField(p.policy),
    tickets: p.tickets.map(asHex),
    workSeconds: p.work_secs,
    filingSeconds: p.file_secs,
  };
  requireMatch(
    p.sponsor === pin.sponsor &&
      p.worker === pin.worker &&
      p.operator === pin.payee &&
      jobId(pin.core, p.sponsor, plan.nonce) === id &&
      asHex(job.terms) === termsHash(id, plan) &&
      plan.nonce !== "0".repeat(64) &&
      !plan.tickets.includes("0".repeat(64)) &&
      plan.policyRoot !== "0" &&
      field.safeParse(plan.policyRoot).success &&
      p.work_secs >= 10 &&
      p.work_secs <= TERMS.workSeconds &&
      p.file_secs >= 10 &&
      p.file_secs <= TERMS.filingSeconds &&
      job.work_end === job.opened + BigInt(p.work_secs) &&
      job.claim_end === job.work_end + BigInt(p.file_secs) &&
      job.claim_end <= BigInt(Number.MAX_SAFE_INTEGER) &&
      [job.revision, job.count, job.mask].every((n) => Number.isSafeInteger(n) && n >= 0) &&
      job.revision <= (source === "simulator" ? 2 : 5) &&
      job.count <= (source === "simulator" ? 1 : source === "contract" ? 4 : 8),
  );
  const cap = feeCap(source === "simulator" ? "mission" : "payments");
  const claims = job.revision - (job.returned > 0n ? 1 : 0);
  requireMatch(
    job.paid >= 0n &&
      job.paid <= cap &&
      job.returned === (job.closed ? cap - job.paid : 0n) &&
      job.closed === (job.paid + job.returned === cap) &&
      claims >= 0 &&
      (claims === 0) === (job.paid === 0n) &&
      (job.revoked
        ? job.revoked_at >= job.opened && job.revoked_at >= job.observed
        : job.revoked_at === 0n) &&
      (source === "simulator"
        ? claims <= job.count && [0n, TERMS.delivery, cap].includes(job.paid)
        : job.paid % TERMS.commission === 0n &&
          job.paid >= BigInt(claims) * TERMS.commission &&
          job.paid <= BigInt(job.count) * TERMS.commission),
  );
  if (source === "contract") {
    requireMatch(job.mask < 16 && job.mask.toString(2).replaceAll("0", "").length === job.count);
  } else requireMatch(job.mask === 0);
  const root = asField(job.root);
  if (job.count === 0) {
    requireMatch(root === "0" && job.observed === 0n && asField(job.attestation) === "0");
  } else {
    const domain = source === "simulator" ? "dock" : source === "contract" ? "book" : "observer";
    requireMatch(
      field.safeParse(root).success &&
        job.observed >= job.opened &&
        job.observed < job.work_end &&
        asHex(job.attestation) ===
          statement(
            domain,
            { id, termsHash: asHex(job.terms) },
            {
              root,
              count: job.count,
              observedAt: Number(job.observed),
            },
          ),
    );
  }
  return plan;
}

const instanceKey = (id: string) => dataKey(id, xdr.ScVal.scvLedgerKeyContractInstance());
export function releaseKeys(pin: Deployment): xdr.LedgerKey[] {
  return [
    instanceKey(pin.core),
    instanceKey(pin.mission.verifier),
    instanceKey(pin.payments.verifier),
    codeKey(pin.coreHash),
    codeKey(pin.verifierHash),
  ];
}

/** Match responses by XDR key, never by response order. Missing entries can indicate a reset. */
export function checkedSnapshot(
  response: rpc.Api.GetLedgerEntriesResponse,
  keys: xdr.LedgerKey[],
  pin: Deployment,
) {
  const { entries, latestLedger } = response;
  requireMatch(Number.isSafeInteger(latestLedger) && latestLedger > 0);
  const expected = new Set(keys.map((k) => k.toXdr("hex")));
  const data = new Map<string, xdr.ScVal>();
  for (const { key, val, liveUntilLedgerSeq, lastModifiedLedgerSeq } of entries) {
    requireMatch(expected.delete(key.toXdr("hex")));
    if (liveUntilLedgerSeq !== undefined && liveUntilLedgerSeq < latestLedger)
      throw new LedgerError("HISTORY_UNAVAILABLE");
    if (lastModifiedLedgerSeq !== undefined) requireMatch(lastModifiedLedgerSeq <= latestLedger);
    if (key.type === "contractCode") {
      requireMatch(
        val.type === "contractCode" &&
          val.contractCode.hash.equals(key.contractCode.hash) &&
          sha(val.contractCode.code) === key.contractCode.hash.toXdr("hex"),
        "ARTIFACT_MISMATCH",
      );
    } else {
      requireMatch(key.type === "contractData" && val.type === "contractData");
      const v = val.contractData;
      requireMatch(
        v.contract.equals(key.contractData.contract) &&
          v.durability.equals(persistent) &&
          v.key.equals(key.contractData.key),
      );
      data.set(key.toXdr("hex"), v.val);
    }
  }
  requireMatch(expected.size === 0, "HISTORY_UNAVAILABLE");

  const read = (k: xdr.LedgerKey) => {
    const value = data.get(k.toXdr("hex"));
    requireMatch(value, "HISTORY_UNAVAILABLE");
    return value;
  };
  const slot = (id: string, code: string, key: xdr.ScVal) => {
    const v = read(instanceKey(id));
    requireMatch(v.type === "scvContractInstance", "ARTIFACT_MISMATCH");
    const { storage, executable } = v.instance;
    requireMatch(
      executable.type === "contractExecutableWasm" &&
        executable.wasmHash.toXdr("hex") === code &&
        storage?.length === 1 &&
        storage[0]?.key.equals(key),
      "ARTIFACT_MISMATCH",
    );
    return storage[0]!.val;
  };
  const settings = setupArg({
    asset: pin.asset,
    flight: pin.mission.verifier,
    payments: pin.payments.verifier,
    sensor: pin.sensor,
    dock: pin.dock,
    observer: pin.observer,
  });
  requireMatch(slot(pin.core, pin.coreHash, vecKey("Config")).equals(settings), "ARTIFACT_MISMATCH");
  for (const kind of ["mission", "payments"] as const) {
    const vk = slot(pin[kind].verifier, pin.verifierHash, symbol("vk"));
    requireMatch(sha(vk.toXdr()) === release[kind].xdrHash, "ARTIFACT_MISMATCH");
  }
  return {
    latestLedger,
    read: (key: xdr.ScVal) => read(dataKey(pin.core, key)),
    modified(key: xdr.ScVal) {
      const expected = dataKey(pin.core, key);
      return entries.find((entry) => entry.key.equals(expected))?.lastModifiedLedgerSeq;
    },
  };
}
