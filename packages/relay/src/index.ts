import { type Attempt, type Effect, type EffectJournal, ServiceError } from "@steed/db";
import { ledgerTimestamp } from "@steed/sdk/rpc";
import {
  BASE_FEE,
  type Keypair,
  Networks,
  Operation,
  type rpc,
  StrKey,
  Transaction,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";

/** Build this from immutable server-side terms. The relay accepts no serialized transactions. */
export interface RelayCall {
  /** Stable across deliveries and retries of this logical action in the same run. */
  name: string;
  contractId: string;
  method: string;
  args: xdr.ScVal[];
  auth?: xdr.SorobanAuthorizationEntry[];
  /** Absolute Unix seconds, e.g. a signed intent or job deadline. */
  expiresAt: number;
}

type Check = boolean | Promise<boolean>;
export type RelayRpc = Pick<
  rpc.Server,
  "getNetwork" | "getAccount" | "prepareTransaction" | "sendTransaction" | "getTransaction"
> &
  Partial<Pick<rpc.Server, "getLatestLedger" | "getLedgerEntries">>;

export interface RelayOptions {
  server: RelayRpc;
  payer: Keypair;
  allowed: Readonly<Record<string, readonly string[]>>;
  maxFeeStroops: bigint;
  /** Require the exact scoped arguments, parties, grant and invocation tree before signing. */
  authorize: (call: RelayCall, preparedAuth: xdr.SorobanAuthorizationEntry[]) => Check;
  /** Match decoded ledger events and effects to the same logical action before reporting success. */
  verify: (call: RelayCall, result: rpc.Api.GetSuccessfulTransactionResponse) => Check;
  /** Optional, for a Steed claim only. Read the pinned agreement at or after this ledger. */
  uncreditedClaim?: (minimumLedger: number, oldestClose: number) => Check;
  /** For a permissionless Steed close, confirm the refund is absent or was made by a different transaction. */
  uncreditedClose?: (
    minimumLedger: number,
    oldestClose: number,
    validUntil: number,
    hash: string,
  ) => Check;
  now?: () => number;
}

export interface Confirmation {
  hash: string;
  ledger: number;
  createdAt: number;
}

const passphrase = Networks.TESTNET;
const hashOf = (transaction: Transaction) => Buffer.from(transaction.hash()).toString("hex");
const pending = () => new ServiceError("PENDING_CHAIN");
const denied = () => new ServiceError("NOT_AUTHORIZED");

function operation(call: RelayCall, auth = call.auth) {
  return Operation.invokeContractFunction({
    contract: call.contractId,
    function: call.method,
    args: call.args,
    auth,
  });
}

export function createTestnetRelay(options: RelayOptions) {
  const { server, payer, maxFeeStroops, authorize, verify } = options;
  if (!payer.canSign() || maxFeeStroops < BigInt(BASE_FEE))
    throw new Error("Invalid sponsorship policy");
  const allowed = new Map(Object.entries(options.allowed).map(([id, names]) => [id, new Set(names)]));
  const source = payer.publicKey();
  const now = options.now ?? (() => Math.floor(Date.now() / 1000));

  async function network() {
    const identity = await server.getNetwork();
    if (identity.passphrase !== passphrase || !(Number(identity.protocolVersion) >= 30)) {
      throw new ServiceError("WRONG_NETWORK");
    }
  }

  function scopedAuthorization(call: RelayCall, tx: Transaction, validUntil: number, sequence?: string) {
    const envelope = tx.toEnvelope();
    const op = tx.operations[0];
    if (
      tx.networkPassphrase !== passphrase ||
      tx.source !== source ||
      tx.operations.length !== 1 ||
      op?.type !== "invokeHostFunction" ||
      op.source ||
      tx.memo.type !== "none" ||
      tx.timeBounds?.minTime !== "0" ||
      tx.timeBounds.maxTime !== String(validUntil) ||
      validUntil > call.expiresAt ||
      (sequence !== undefined && tx.sequence !== sequence) ||
      envelope.type !== "envelopeTypeTx" ||
      envelope.value.tx.cond.type !== "precondTime" ||
      envelope.value.tx.ext.type !== "sorobanData"
    )
      throw denied();
    if (BigInt(tx.fee) > maxFeeStroops || BigInt(tx.fee) < BigInt(BASE_FEE)) {
      throw new ServiceError("LIMIT_EXCEEDED");
    }
    const auth = op.auth ?? [];
    if (
      !call.auth?.length &&
      auth.some((a) => a.credentials.type !== "sorobanCredentialsSourceAccount")
    ) {
      throw denied();
    }
    const expected = operation(call, call.auth?.length ? call.auth : auth);
    // Byte equality covers source override, function, all arguments and supplied authorization.
    if (envelope.value.tx.operations[0]?.toXdr("base64") !== expected.toXdr("base64")) throw denied();
    return auth;
  }

  async function validate(call: RelayCall, tx: Transaction, validUntil: number, sequence?: string) {
    const auth = scopedAuthorization(call, tx, validUntil, sequence);
    if (!(await authorize(call, auth))) throw denied();
  }

  function signedTransaction(attempt: Attempt) {
    const tx = new Transaction(attempt.material, passphrase);
    const signature = tx.signatures[0];
    if (
      hashOf(tx) !== attempt.reference ||
      tx.signatures.length !== 1 ||
      !signature ||
      !payer.verify(tx.hash(), signature.signature)
    )
      throw denied();
    return tx;
  }

  async function prepare(call: RelayCall, op: xdr.Operation) {
    const account = await server.getAccount(source);
    const validUntil = Math.min(now() + 120, call.expiresAt);
    if (validUntil <= now()) throw new ServiceError("EXPIRED");
    const raw = new TransactionBuilder(account, {
      fee: BASE_FEE,
      networkPassphrase: passphrase,
      timebounds: { minTime: 0, maxTime: validUntil },
    })
      .addOperation(op)
      .build();
    const sequence = raw.sequence;
    const simulated = await server.prepareTransaction(raw);
    if (simulated.networkPassphrase !== passphrase || simulated.signatures.length) throw denied();
    // Decode the exact bytes that will be signed, independent of the RPC object's cached fields.
    const tx = new Transaction(simulated.toXdr(), passphrase);
    await validate(call, tx, validUntil, sequence);
    if (validUntil <= now()) throw new ServiceError("EXPIRED");
    tx.sign(payer);
    return { reference: hashOf(tx), material: tx.toXdr(), validUntil };
  }

  // Only claims and permissionless closes have a proof-of-expiry rule. Funding,
  // owner grants, transfers and machine payments always require their exact result.
  async function unusedAttempt(
    call: RelayCall,
    attempt: Attempt,
    result: rpc.Api.GetTransactionResponse,
  ): Promise<Confirmation | null> {
    const check =
      call.method === "claim"
        ? options.uncreditedClaim
        : call.method === "close" && call.expiresAt === Number.MAX_SAFE_INTEGER
          ? options.uncreditedClose
          : undefined;
    // Close has no business expiry. Its fixed, signed envelope still does.
    const until = call.method === "close" ? attempt.validUntil : call.expiresAt;
    if (
      result.status !== "NOT_FOUND" ||
      result.txHash !== attempt.reference ||
      !check ||
      call.auth?.length ||
      !server.getLedgerEntries ||
      !server.getLatestLedger ||
      !Number.isSafeInteger(attempt.validUntil) ||
      attempt.validUntil < 1 ||
      attempt.validUntil > call.expiresAt ||
      !Number.isSafeInteger(call.expiresAt) ||
      now() <= until
    )
      return null;
    const tx = signedTransaction(attempt);
    if (BigInt(tx.sequence) < 1n || scopedAuthorization(call, tx, attempt.validUntil).length)
      return null;
    const seenAt = ledgerTimestamp(result.latestLedgerCloseTime);
    const oldest = ledgerTimestamp(result.oldestLedgerCloseTime);
    if (
      seenAt <= until ||
      oldest > attempt.validUntil ||
      !Number.isSafeInteger(result.oldestLedger) ||
      result.oldestLedger < 1 ||
      !Number.isSafeInteger(result.latestLedger) ||
      result.latestLedger < result.oldestLedger
    )
      return null;
    const { sequence: ledger, closeTime } = await server.getLatestLedger();
    const createdAt = ledgerTimestamp(closeTime);
    if (
      !Number.isSafeInteger(ledger) ||
      ledger < result.latestLedger ||
      createdAt > now() ||
      ledger > 0xffff_ffff ||
      (ledger === result.latestLedger ? createdAt !== seenAt : createdAt <= seenAt)
    )
      return null;
    const accountId = payer.xdrAccountId();
    const key = xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId }));
    const { entries, latestLedger } = await server.getLedgerEntries(key);
    const [entry] = entries;
    if (
      !Number.isSafeInteger(latestLedger) ||
      latestLedger < ledger ||
      latestLedger > 0xffff_ffff ||
      entries.length !== 1 ||
      !entry ||
      !entry.key.equals(key) ||
      entry.val.type !== "account" ||
      !entry.val.account.accountId.equals(accountId) ||
      entry.lastModifiedLedgerSeq === undefined ||
      !Number.isSafeInteger(entry.lastModifiedLedgerSeq) ||
      entry.lastModifiedLedgerSeq < 1 ||
      entry.lastModifiedLedgerSeq > latestLedger ||
      BigInt(entry.val.account.seqNum) + 1n !== BigInt(tx.sequence) ||
      !(await check(latestLedger, oldest, attempt.validUntil, attempt.reference))
    )
      return null;
    return { hash: attempt.reference, ledger, createdAt };
  }

  async function invoke(effects: EffectJournal, call: RelayCall): Promise<Confirmation> {
    if (
      !StrKey.isValidContract(call.contractId) ||
      !allowed.get(call.contractId)?.has(call.method) ||
      !Number.isSafeInteger(call.expiresAt)
    )
      throw denied();
    const op = operation(call);
    const effect: Effect = {
      name: call.name,
      source,
      fingerprint: JSON.stringify([passphrase, op.toXdr("base64"), call.expiresAt]),
    };
    let state = await effects.reserve(effect);
    if (state.phase === "confirmed") return state.result as Confirmation;
    if (state.phase === "rejected") throw new ServiceError("PROCESSING_FAILED");
    try {
      await network();
      const resumed = state.phase === "prepared";
      if (state.phase === "reserved") state = await effects.prepare(effect, await prepare(call, op));
      const attempt = state.attempt;
      if (!attempt) throw pending();
      const hash = attempt.reference;
      if (state.phase === "prepared") {
        const tx = signedTransaction(attempt);
        // A worker may resume here after a crash between durable preparation and broadcast.
        if (resumed) await validate(call, tx, attempt.validUntil);
        if (attempt.validUntil <= now()) throw new ServiceError("EXPIRED");
        if (await effects.beginBroadcast(effect)) {
          const submitted = await server.sendTransaction(tx).catch(() => null);
          if (submitted?.hash === hash && submitted.status === "ERROR" && submitted.errorResult) {
            await effects.settle(effect, "rejected", {
              hash,
              reason: submitted.errorResult.result.type,
            });
            throw new ServiceError("PROCESSING_FAILED");
          }
        }
      }

      // PENDING, DUPLICATE, TRY_AGAIN_LATER, unknown replies and network timeouts all reconcile
      // by the locally calculated hash. An absent entry never permits a second transaction.
      const result = await server.getTransaction(hash);
      if (state.phase === "broadcast" && result.status === "NOT_FOUND") {
        const absent = await unusedAttempt(call, attempt, result).catch(() => null);
        if (absent) {
          await effects.settle(effect, "rejected", { ...absent, reason: "EXPIRED_UNUSED_SEQUENCE" });
          throw new ServiceError("PROCESSING_FAILED");
        }
      }
      if (
        result.status === "NOT_FOUND" ||
        result.txHash !== hash ||
        result.feeBump ||
        result.envelopeXdr.toXdr("base64") !== attempt.material ||
        !Number.isSafeInteger(result.ledger) ||
        result.ledger < 1
      )
        throw pending();
      const confirmation = { hash, ledger: result.ledger, createdAt: ledgerTimestamp(result.createdAt) };
      if (result.status === "FAILED") {
        if (result.resultXdr.result.type === "txSuccess") throw pending();
        await effects.settle(effect, "rejected", {
          ...confirmation,
          reason: result.resultXdr.result.type,
        });
        throw new ServiceError("PROCESSING_FAILED");
      }
      if (result.resultXdr.result.type !== "txSuccess" || !(await verify(call, result))) throw pending();
      await effects.settle(effect, "confirmed", confirmation);
      return confirmation;
    } catch (error) {
      if (error instanceof ServiceError) throw error;
      // Raw SDK errors may contain XDR, headers and server URLs.
      throw new ServiceError(state.phase === "reserved" ? "SERVICE_UNAVAILABLE" : "PENDING_CHAIN");
    }
  }
  return { invoke };
}
