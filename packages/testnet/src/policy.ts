import { AccountError, assertAuthorizedCall, hostInvocation } from "@steed/accounts/protocol";
import {
  type Action,
  asField,
  asHex,
  type ChainJob,
  type JobSpec,
  jobId,
  keyArg,
  paymentTicket,
  scValue,
  termsHash,
  toInvocation,
} from "@steed/chain";
import { type ErrorCode, ServiceError } from "@steed/db";
import { type Call, derive, type Ledger, releaseKeys } from "@steed/engine";
import { REFERENCE } from "@steed/mission";
import { matchesStatement, missionPolicyRoot, paymentPolicyRoot, validBundle } from "@steed/prover";
import { verifyProof } from "@steed/prover/engine";
import type { RelayCall } from "@steed/relay";
import {
  claimContext,
  digest,
  entitlement,
  feeCap,
  field,
  sourceTag,
  statement,
  TERMS,
} from "@steed/schema";
import { Address, type Keypair, nativeToScVal, StrKey, xdr } from "@stellar/stellar-sdk";

export interface Signers {
  sponsor: Keypair;
  worker: Keypair;
  relayer?: Keypair;
}
export type Release = Omit<Ledger, "perform">;
export function requireScope(condition: unknown, code: ErrorCode = "NOT_AUTHORIZED"): asserts condition {
  if (!condition) throw new ServiceError(code);
}

export function checkKeys({ deployment: d, authorities, keys }: Release, signers: Signers) {
  const { sponsor, worker, relayer } = signers;
  const { sensor, dock, observer, recipients, secret } = authorities;
  requireScope(
    sponsor.canSign() &&
      sponsor.publicKey() === d.sponsor &&
      worker.canSign() &&
      worker.publicKey() === d.worker &&
      (!relayer || relayer.canSign()) &&
      secret.length === 32 &&
      asHex(sensor.rawPublicKey()) === d.sensor &&
      asHex(dock.rawPublicKey()) === d.dock &&
      asHex(observer.rawPublicKey()) === d.observer &&
      recipients.length === 4 &&
      recipients.every((recipient) => StrKey.isValidEd25519PublicKey(recipient)),
  );
  const roles = [
    d.sponsor,
    d.worker,
    d.payee,
    sensor.publicKey(),
    dock.publicKey(),
    observer.publicKey(),
    ...recipients,
  ];
  if (relayer) roles.push(relayer.publicKey());
  requireScope(new Set(roles).size === roles.length);
  const pinned = releaseKeys();
  for (const policy of ["mission", "payments"] as const) {
    requireScope(keyArg(pinned[policy]).equals(keyArg(keys[policy])), "ARTIFACT_MISMATCH");
  }
}

export function deposit(plan: JobSpec) {
  const fees = feeCap(plan.source === "simulator" ? "mission" : "payments");
  const principal = plan.source === "contract" ? BigInt(TERMS.count) * TERMS.beneficiary : 0n;
  return { fees, principal, total: fees + principal };
}

function checkPlan({ deployment: d, authorities: a }: Release, id: string, plan: JobSpec) {
  requireScope(
    plan.sponsor === d.sponsor &&
      plan.worker === d.worker &&
      plan.operator === d.payee &&
      (StrKey.isValidContract(plan.owner) || StrKey.isValidEd25519PublicKey(plan.owner)) &&
      digest.safeParse(plan.nonce).success &&
      BigInt(`0x${plan.nonce}`) > 0n &&
      jobId(d.core, d.sponsor, plan.nonce) === id &&
      field.safeParse(plan.policyRoot).success &&
      plan.policyRoot !== "0" &&
      Number.isInteger(plan.workSeconds) &&
      plan.workSeconds >= 10 &&
      plan.workSeconds <= TERMS.workSeconds &&
      Number.isInteger(plan.filingSeconds) &&
      plan.filingSeconds >= 10 &&
      plan.filingSeconds <= TERMS.filingSeconds,
  );
  if (plan.source === "simulator") {
    requireScope(
      plan.tickets.length === 0 &&
        plan.policyRoot === missionPolicyRoot(REFERENCE, derive(a.secret, "route", id)),
    );
    return;
  }
  requireScope(
    plan.tickets.length === TERMS.count &&
      new Set(plan.tickets).size === TERMS.count &&
      plan.tickets.every((t) => digest.safeParse(t).success && BigInt(`0x${t}`) > 0n),
  );
  if (plan.source === "observer") {
    // The observer SDK owns these private openings. This plan can reserve fees only.
    requireScope(plan.owner === d.sponsor && deposit(plan).principal === 0n);
    return;
  }
  requireScope(
    plan.source === "contract" &&
      plan.tickets.every(
        (ticket, index) =>
          ticket ===
          paymentTicket(id, index, a.recipients[index]!, derive(a.secret, "ticket", id, String(index))),
      ) &&
      plan.policyRoot === paymentPolicyRoot(plan.tickets, derive(a.secret, "roster", id)),
  );
}

/** Validate the whole batch before paying for even a single approval. */
export function checkBatch(release: Release, id: string, calls: Call[]) {
  requireScope(digest.safeParse(id).success && calls.length <= 2, "BAD_REQUEST");
  const last = calls.at(-1);
  if (!last) return;
  const { action } = last;
  if (action.method !== "fund") {
    requireScope(
      calls.length === 1 &&
        "id" in action &&
        action.id === id &&
        ["seal", "observe", "pay_once", "claim", "close", "revoke", "get", "receipt"].includes(
          action.method,
        ),
    );
    requireScope(!last.auth || action.method === "revoke");
    return;
  }
  const { plan } = action;
  checkPlan(release, id, plan);
  requireScope(!last.auth);
  if (plan.owner === plan.sponsor) return requireScope(calls.length === 1);
  const approval = calls[0];
  requireScope(
    calls.length === 2 &&
      approval?.auth &&
      approval.action.method === "approve" &&
      approval.action.owner === plan.owner &&
      approval.action.mandate === termsHash(id, plan) &&
      Number.isSafeInteger(approval.action.expires),
  );
}

function invocation(func: xdr.HostFunction, subInvocations: xdr.SorobanAuthorizedInvocation[] = []) {
  requireScope(func.type === "hostFunctionTypeInvokeContract");
  return new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(func.invokeContract),
    subInvocations,
  });
}

function sourceEntry(release: Release, action: Action, func: xdr.HostFunction) {
  const sub: xdr.SorobanAuthorizedInvocation[] = [];
  if (action.method === "fund") {
    const d = release.deployment;
    sub.push(
      invocation(
        hostInvocation(d.asset, "transfer", [
          new Address(d.sponsor).toScVal(),
          new Address(d.core).toScVal(),
          nativeToScVal(deposit(action.plan).total, { type: "i128" }),
        ]),
      ),
    );
  }
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
    rootInvocation: invocation(func, sub),
  });
}

export function requestFor(
  release: Release,
  signers: Signers,
  id: string,
  call: Call,
  job?: ChainJob,
  approvedUntil?: number,
) {
  const { action, auth } = call;
  const method = action.method;
  const owner = method === "approve" ? action.owner : job?.plan.owner;
  const sponsor = method === "fund" || (method === "revoke" && owner === release.deployment.sponsor);
  const worker = method === "pay_once";
  const external = method === "approve" || (method === "revoke" && !sponsor);
  const signer = sponsor
    ? signers.sponsor
    : worker
      ? signers.worker
      : (signers.relayer ?? signers.worker);
  requireScope(Boolean(auth) === external);
  const args = toInvocation(action).args.map(scValue);
  const contractId = release.deployment.core;
  const func = hostInvocation(contractId, method, args);
  const entries: xdr.SorobanAuthorizationEntry[] = [];
  if (sponsor || worker) entries.push(sourceEntry(release, action, func));
  if (auth) {
    requireScope(
      owner &&
        auth.func === func.toXdr("base64") &&
        auth.auth.length === 1 &&
        auth.auth[0].length < 16384,
    );
    try {
      entries.push(xdr.SorobanAuthorizationEntry.fromXdr(auth.auth[0], "base64"));
    } catch {
      throw new ServiceError("NOT_AUTHORIZED");
    }
  }
  // The relay bounds every signed envelope to 120 seconds. These immutable outer limits
  // also keep the journal fingerprint stable when a new worker recovers the operation.
  const expiresAt =
    method === "approve"
      ? action.expires - 1
      : method === "fund"
        ? (approvedUntil ?? Number.MAX_SAFE_INTEGER)
        : method === "close"
          ? Number.MAX_SAFE_INTEGER
          : Number(method === "pay_once" ? job?.work_end : job?.claim_end) - 1;
  const step =
    method === "pay_once"
      ? `.${action.index}`
      : method === "observe"
        ? `.${action.count}`
        : method === "claim"
          ? `.${action.prior}`
          : "";
  const request: RelayCall = {
    name: `core.${id}.${method}${step}`,
    contractId,
    method,
    args,
    auth: entries,
    expiresAt,
  };
  function ownerCheck(ledger: number) {
    if (!auth || !owner) return;
    try {
      assertAuthorizedCall(func, owner, auth, ledger);
    } catch (error) {
      throw new ServiceError(
        error instanceof AccountError && error.code === "EXPIRED" ? "EXPIRED" : "NOT_AUTHORIZED",
      );
    }
  }
  return { request, signer, ownerCheck, entries };
}

function verified(key: Keypair, message: string, signature: string) {
  return (
    /^[0-9a-f]{128}$/.test(signature) &&
    key.verify(Buffer.from(message, "hex"), Buffer.from(signature, "hex"))
  );
}

/** Only called for a new or prepared attempt. Confirmed effects remain recoverable after expiry. */
export async function authorizeFresh(
  release: Release,
  action: Action,
  job: ChainJob | undefined,
  now: number,
) {
  if (action.method === "approve") {
    return requireScope(action.expires > now && action.expires <= now + 300, "EXPIRED");
  }
  if (action.method === "fund") return;
  requireScope(job && "id" in action);
  requireScope(!job.closed, "ALREADY_APPLIED");
  if (action.method === "close") return requireScope(BigInt(now) >= job.claim_end, "BAD_REQUEST");
  requireScope(BigInt(now) < job.claim_end, "EXPIRED");
  const { id } = action;
  const termsHash = asHex(job.terms);
  if (action.method === "claim") {
    const { prior, bundle } = action;
    requireScope(job.revision === prior, "STALE_REVISION");
    requireScope(job.count > 0, "EVIDENCE_INCOMPLETE");
    requireScope(validBundle(bundle), "INVALID_PROOF");
    const policy = job.plan.source === sourceTag.simulator ? "mission" : "payments";
    const source =
      policy === "mission"
        ? "simulator"
        : job.plan.source === sourceTag.contract
          ? "contract"
          : "observer";
    const policyRoot = asField(job.plan.policy);
    const evidenceRoot = asField(job.root);
    const context = claimContext(
      {
        id,
        termsHash,
        policyRoot,
        source,
        workEnd: Number(job.work_end),
        claimEnd: Number(job.claim_end),
      },
      prior,
      {
        root: evidenceRoot,
        observedAt: Number(job.observed),
        count: job.count,
        attestation: asHex(job.attestation),
      },
    );
    const outcome = Number(bundle.publicSignals[0]);
    requireScope(
      outcome <= Math.min(job.count, TERMS.count) &&
        matchesStatement(bundle, { policy, policyRoot, evidenceRoot, context, outcome }) &&
        entitlement(policy, outcome) > job.paid &&
        (await verifyProof(bundle, release.keys[policy]).catch(() => false)),
      "INVALID_PROOF",
    );
    return;
  }
  if (action.method === "seal" || action.method === "observe") {
    const { at, root } = action;
    const count = action.method === "seal" ? 1 : action.count;
    const evidence = { root, count, observedAt: at };
    requireScope(
      Number.isSafeInteger(at) &&
        BigInt(at) >= job.opened &&
        BigInt(at) < job.work_end &&
        BigInt(at) >= job.observed &&
        at <= now &&
        field.safeParse(root).success &&
        Number.isInteger(count) &&
        count > job.count &&
        count <= 8,
      "UNTRUSTED_EVIDENCE",
    );
    requireScope(!job.revoked || BigInt(at) < job.revoked_at, "REVOKED");
    const { sensor, dock, observer } = release.authorities;
    if (action.method === "seal") {
      requireScope(job.plan.source === sourceTag.simulator, "SOURCE_MISMATCH");
      requireScope(
        verified(sensor, statement("flight", { id, termsHash }, evidence), action.sensor) &&
          verified(dock, statement("dock", { id, termsHash }, evidence), action.dock),
        "UNTRUSTED_EVIDENCE",
      );
    } else {
      requireScope(job.plan.source === sourceTag.observer, "SOURCE_MISMATCH");
      requireScope(
        verified(observer, statement("observer", { id, termsHash }, evidence), action.signature),
        "UNTRUSTED_EVIDENCE",
      );
    }
    return;
  }
  requireScope(!job.revoked, "REVOKED");
  if (action.method === "revoke") return;
  requireScope(
    action.method === "pay_once" && job.plan.source === sourceTag.contract,
    "SOURCE_MISMATCH",
  );
  const { index, to, salt } = action;
  requireScope(BigInt(now) < job.work_end, "EXPIRED");
  requireScope(
    Number.isInteger(index) &&
      index >= 0 &&
      index < TERMS.count &&
      job.count === index &&
      job.mask === (1 << index) - 1 &&
      (index < 3 ? job.revision === 0 : job.revision === 1 && job.paid === 3n * TERMS.commission) &&
      to === release.authorities.recipients[index] &&
      salt === derive(release.authorities.secret, "ticket", id, String(index)) &&
      paymentTicket(id, index, to, salt) === asHex(job.plan.tickets[index]!),
  );
}
