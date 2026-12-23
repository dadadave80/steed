import { hostInvocation } from "@steed/accounts/protocol";
import { type Action, asHex } from "@steed/chain";
import { type Effect, type EffectJournal, type EffectState, ServiceError } from "@steed/db";
import type { Request } from "@steed/engine";
import type { RelayCall } from "@steed/relay";
import { type Deployment, rawDigest, TESTNET } from "@steed/schema";
import {
  assertGatewayFunding,
  type FundingGateway,
  gatewayFundingKeys,
  LedgerError,
  type LedgerReader,
} from "@steed/sdk/rpc";
import { hash, Keypair, Operation, scValToNative, Transaction, xdr } from "@stellar/stellar-sdk";
import { requireScope } from "./policy.ts";

type Fund = Extract<Action, { method: "fund" }>;
function pinned(condition: unknown): asserts condition {
  requireScope(condition, "ARTIFACT_MISMATCH");
}

/** Read the immutable gateway and active admission tag at the same ledger, only for new signatures. */
export async function checkGateway(server: LedgerReader, pin: Deployment, gateway: FundingGateway) {
  const keys = gatewayFundingKeys(pin, gateway);
  const { entries, latestLedger } = await server.getLedgerEntries(...keys);
  pinned(Number.isSafeInteger(latestLedger) && latestLedger > 0 && entries.length === keys.length);
  for (const key of keys) {
    const entry = entries.find((item) => item.key.equals(key));
    pinned(entry);
    const { val, liveUntilLedgerSeq, lastModifiedLedgerSeq } = entry;
    if (liveUntilLedgerSeq !== undefined)
      pinned(Number.isSafeInteger(liveUntilLedgerSeq) && liveUntilLedgerSeq >= latestLedger);
    if (lastModifiedLedgerSeq !== undefined)
      pinned(
        Number.isSafeInteger(lastModifiedLedgerSeq) &&
          lastModifiedLedgerSeq >= 0 &&
          lastModifiedLedgerSeq <= latestLedger,
      );
    if (key.type === "contractCode") {
      pinned(
        val.type === "contractCode" &&
          val.contractCode.hash.equals(key.contractCode.hash) &&
          asHex(hash(val.contractCode.code)) === key.contractCode.hash.toXdr("hex"),
      );
      continue;
    }
    pinned(key.type === "contractData" && val.type === "contractData");
    const data = val.contractData;
    pinned(
      data.contract.equals(key.contractData.contract) &&
        data.key.equals(key.contractData.key) &&
        data.durability.equals(key.contractData.durability),
    );
    if (data.key.type === "scvExecutableTag") {
      pinned(data.val.equals(xdr.ScVal.scvBytes(rawDigest(gateway.policyHash))));
    } else {
      pinned(data.val.type === "scvContractInstance");
      const executable = data.val.instance.executable;
      pinned(
        executable.type === "contractExecutableWasm" &&
          executable.wasmHash.toXdr("hex") === gateway.wasmHash,
      );
    }
  }
}

/**
 * Queued starts carry the original server-selected route. A worker with a different
 * configuration may read a committed result or reconcile an earlier broadcast, but
 * may never prepare or submit on either route. Standalone callers use the current pin.
 */
export function queuedFunding(context: Request["context"], configured?: FundingGateway) {
  const { fundingRoute, effects, operationId } = context;
  if (
    fundingRoute === undefined ||
    (fundingRoute === null && !configured) ||
    (fundingRoute &&
      configured &&
      fundingRoute.address === configured.address &&
      fundingRoute.wasmHash === configured.wasmHash &&
      fundingRoute.policyHash === configured.policyHash)
  )
    return { gateway: configured, journal: effects };
  const gateway = fundingRoute ? Object.freeze({ ...fundingRoute }) : undefined;
  const paused = async (): Promise<never> => {
    throw new ServiceError("SPONSOR_PAUSED");
  };
  const transmitted = (phase: EffectState["phase"]) => phase === "broadcast" || phase === "confirmed";
  const journal: EffectJournal = {
    async reserve(effect) {
      // Avoid reserving a new sponsor lane on an incompatible worker. An expired
      // approval may already provide the engine's narrower recovery-only journal.
      if (effects.progress) {
        const prior = (await effects.progress()).find((row) => row.name === effect.name);
        if (!prior || !transmitted(prior.phase)) return paused();
      }
      const state = await effects.reserve(effect);
      requireScope(state.operationId === operationId && transmitted(state.phase), "SPONSOR_PAUSED");
      return state;
    },
    prepare: paused,
    beginBroadcast: paused,
    settle: (effect, phase, result) => effects.settle(effect, phase, result),
  };
  return { gateway, journal };
}

function wrap(direct: RelayCall, gateway: FundingGateway): RelayCall {
  const grant = direct.auth?.[0];
  requireScope(
    direct.method === "fund" &&
      direct.args.length === 1 &&
      direct.auth?.length === 1 &&
      grant?.credentials.type === "sorobanCredentialsSourceAccount",
  );
  const args = [...direct.args, xdr.ScVal.scvBytes(rawDigest(gateway.policyHash))];
  const func = hostInvocation(gateway.address, "fund", args);
  requireScope(func.type === "hostFunctionTypeInvokeContract");
  const entry = new xdr.SorobanAuthorizationEntry({
    credentials: grant.credentials,
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        func.invokeContract,
      ),
      subInvocations: [grant.rootInvocation],
    }),
  });
  return { ...direct, contractId: gateway.address, args, auth: [entry] };
}

function original(tx: Transaction, gateway: FundingGateway): FundingGateway {
  const op = tx.operations[0];
  requireScope(op?.type === "invokeHostFunction" && op.func.type === "hostFunctionTypeInvokeContract");
  const tag = op.func.invokeContract.args[1];
  requireScope(tag?.type === "scvBytes");
  return { ...gateway, policyHash: asHex(scValToNative(tag)) };
}

/** Keep the core effect name and sponsor lane. The durable intent binds the full direct operation,
 * expiry, immutable gateway address and code. Policy choices are fixed by the signed envelope.
 * An already-broadcast attempt can only be reconciled by its original hash. */
export function gatewayFunding(
  store: EffectJournal,
  direct: RelayCall,
  pin: Deployment,
  action: Fund,
  gateway: FundingGateway,
) {
  const request = wrap(direct, gateway);
  const operation = Operation.invokeContractFunction({
    contract: direct.contractId,
    function: direct.method,
    args: direct.args,
    auth: direct.auth,
  });
  const legacy = JSON.stringify([TESTNET, operation.toXdr("base64"), direct.expiresAt]);
  const stable = JSON.stringify(["steed.gateway.v1", gateway.address, gateway.wasmHash, legacy]);
  let expected: FundingGateway | undefined = gateway;
  const bind = (effect: Effect) => ({ ...effect, fingerprint: expected ? stable : legacy });
  const sponsor = Keypair.fromPublicKey(pin.sponsor);

  function validate(tx: Transaction) {
    try {
      assertGatewayFunding(tx, pin, action, gateway);
    } catch (error) {
      throw new ServiceError(
        error instanceof LedgerError && error.code === "ARTIFACT_MISMATCH"
          ? "ARTIFACT_MISMATCH"
          : "NOT_AUTHORIZED",
      );
    }
  }

  function recover(state: EffectState) {
    const { phase, attempt } = state;
    if (phase !== "broadcast" && phase !== "prepared") return state;
    try {
      requireScope(attempt);
      const tx = new Transaction(attempt.material, TESTNET);
      const signature = tx.signatures[0];
      requireScope(
        tx.toXdr() === attempt.material &&
          asHex(tx.hash()) === attempt.reference &&
          tx.signatures.length === 1 &&
          signature &&
          sponsor.verify(tx.hash(), signature.signature) &&
          tx.source === pin.sponsor &&
          tx.timeBounds?.minTime === "0" &&
          tx.timeBounds.maxTime === String(attempt.validUntil) &&
          attempt.validUntil <= direct.expiresAt &&
          tx.memo.type === "none" &&
          tx.operations.length === 1,
      );
      if (expected) {
        if (phase === "broadcast") expected = original(tx, gateway);
        assertGatewayFunding(tx, pin, action, expected);
      } else {
        const envelope = tx.toEnvelope();
        requireScope(
          phase === "broadcast" &&
            envelope.type === "envelopeTypeTx" &&
            envelope.value.tx.operations[0]?.equals(operation),
        );
      }
      return state;
    } catch {
      throw new ServiceError(phase === "broadcast" ? "PENDING_CHAIN" : "NOT_AUTHORIZED");
    }
  }
  const journal: EffectJournal = {
    async reserve(effect) {
      try {
        return recover(await store.reserve(bind(effect)));
      } catch (error) {
        if (!(error instanceof ServiceError && error.code === "IDEMPOTENCY_CONFLICT")) throw error;
        // An opt-in change can overlap a pre-gateway transfer. Never prepare or send a direct call.
        const prior = await store.reserve({ ...effect, fingerprint: legacy });
        if (prior.phase !== "broadcast" && prior.phase !== "confirmed") throw error;
        expected = undefined;
        return recover(prior);
      }
    },
    async prepare(effect, attempt) {
      requireScope(expected);
      return recover(await store.prepare(bind(effect), attempt));
    },
    async beginBroadcast(effect) {
      requireScope(expected);
      return store.beginBroadcast(bind(effect));
    },
    settle: (effect, phase, result) => store.settle(bind(effect), phase, result),
  };
  return { request, journal, validate, confirmedGateway: () => expected };
}
