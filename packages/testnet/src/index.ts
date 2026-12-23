import { asHex, type ChainJob, type ChainRow, toInvocation } from "@steed/chain";
import { ServiceError } from "@steed/db";
import type { Call, Ledger, LedgerResult, Request } from "@steed/engine";
import { createTestnetRelay, type RelayRpc } from "@steed/relay";
import {
  type FundingGateway,
  gatewayFundingKeys,
  LedgerError,
  type LedgerReader,
  ledgerTimestamp,
  testnetPin,
  testnetRpc,
} from "@steed/sdk/rpc";
import { BASE_FEE, rpc, Transaction, TransactionBuilder } from "@stellar/stellar-sdk";
import { checkpoint, verifyOperation } from "./confirmation.ts";
import { feeQuote, inclusionBid } from "./fees.ts";
import { checkGateway, gatewayFunding, queuedFunding } from "./gateway.ts";
import {
  authorizeFresh,
  checkBatch,
  checkKeys,
  type Release,
  requestFor,
  requireScope,
  type Signers,
} from "./policy.ts";
import { simulateRepeat as simulatePaymentRepeat } from "./replay.ts";

export type { FundingGateway } from "@steed/sdk/rpc";
export type TestnetServer = LedgerReader &
  Pick<rpc.Server, "getLatestLedger" | "getAccount" | "simulateTransaction" | "sendTransaction"> &
  Partial<Pick<rpc.Server, "pollTransaction" | "getFeeStats">>;
export type TestnetOptions = Release &
  Signers & {
    /** Optional admission policy only for new funding. Existing jobs remain on the core. */
    gateway?: FundingGateway;
    maxFeeStroops?: bigint;
    clock?: () => number;
    onSimulation?: (method: string, resourceFee: bigint | null) => void;
  } & ({ rpcUrl: string; server?: never } | { server: TestnetServer; rpcUrl?: never });
export interface TestnetLedger extends Ledger {
  verifyDeployment(): Promise<void>;
}

function connection(options: TestnetOptions): TestnetServer {
  if (options.server) return options.server;
  const url = new URL(options.rpcUrl);
  requireScope(url.protocol === "https:" && !url.username && !url.password && !url.hash, "BAD_REQUEST");
  return new rpc.Server(url.href, { allowHttp: false, timeout: 12000 });
}

function failure(error: unknown) {
  if (error instanceof ServiceError) return error;
  if (error instanceof LedgerError) {
    switch (error.code) {
      case "WRONG_NETWORK":
      case "ARTIFACT_MISMATCH":
      case "HISTORY_UNAVAILABLE":
        return new ServiceError(error.code);
      case "INVALID_INPUT":
        return new ServiceError("BAD_REQUEST");
      case "SETTLEMENT_MISMATCH":
        return new ServiceError("UNTRUSTED_EVIDENCE");
    }
  }
  // SDK failures can include authorization XDR, response bodies and endpoint details.
  return new ServiceError("SERVICE_UNAVAILABLE");
}

/** Testnet only. The application supplies private identities and a leased job's encrypted journal. */
export function createTestnetLedger(options: TestnetOptions): TestnetLedger {
  const { sponsor, worker, relayer, keys } = options;
  const configuredGateway =
    options.gateway === undefined ? undefined : Object.freeze({ ...options.gateway });
  const maxFeeStroops = options.maxFeeStroops ?? 1_000_000n;
  const clock = options.clock ?? (() => Math.floor(Date.now() / 1000));
  const signers: Signers = { sponsor, worker, relayer };
  const release: Release = {
    deployment: testnetPin(options.deployment),
    keys,
    authorities: {
      ...options.authorities,
      recipients: [...options.authorities.recipients],
      secret: Uint8Array.from(options.authorities.secret),
    },
  };
  requireScope(
    typeof maxFeeStroops === "bigint" &&
      maxFeeStroops >= BigInt(BASE_FEE) &&
      maxFeeStroops <= 0xffff_ffffn,
    "LIMIT_EXCEEDED",
  );
  checkKeys(release, signers);
  const server = connection(options);
  const client = testnetRpc(server, release.deployment);
  const pin = release.deployment;
  const verifyDeployment = async () => {
    try {
      await client.verifyDeployment();
      requireScope(Number((await server.getNetwork()).protocolVersion) >= 30, "WRONG_NETWORK");
    } catch (error) {
      throw failure(error);
    }
  };

  async function invoke(
    id: string,
    call: Call,
    context: Request["context"],
    gateway?: FundingGateway,
    approvedUntil?: number,
  ) {
    const { action } = call;
    const job =
      action.method === "approve" || action.method === "fund" ? undefined : await client.readJob(id);
    // Never supersede a prepared, sent or confirmed local operation. Its original
    // journal must resolve first. A fresh lease can adopt another caller's refund
    // without opening a signer lane, simulating, signing or submitting anything.
    if (
      action.method === "close" &&
      job?.closed &&
      job.returned > 0n &&
      context.effects.progress &&
      (await context.effects.progress()).length === 0
    ) {
      requireScope(BigInt(context.now) >= job.claim_end, "BAD_REQUEST");
      const recovered = await client.findClose(id, job.revision);
      return {
        job: recovered.job,
        row: recovered.row,
        effect: { method: action.method, confirmed: recovered.confirmed },
        at: recovered.confirmed.closedAt,
      };
    }
    const {
      request: direct,
      signer,
      ownerCheck,
    } = requestFor(release, signers, id, call, job, approvedUntil);
    const wrapped =
      gateway && action.method === "fund"
        ? gatewayFunding(context.effects, direct, pin, action, gateway)
        : undefined;
    const request = wrapped?.request ?? direct;
    const entries = request.auth ?? [];
    const state = checkpoint(wrapped?.journal ?? context.effects, action);
    let checked = false;
    const guard = async () => {
      // Only signed owner calls need a ledger-limited Soroban authorization entry.
      if (call.auth) ownerCheck((await server.getLatestLedger()).sequence);
      if (!checked) {
        await authorizeFresh(release, action, job, clock());
        if (gateway && (action.method === "approve" || action.method === "fund")) {
          await checkGateway(server, pin, gateway);
        }
        // Simulations use the latest closed ledger, which can lag the worker clock.
        const minimum =
          action.method === "close"
            ? Number(job?.claim_end)
            : action.method === "seal" || action.method === "observe"
              ? action.at
              : undefined;
        if (minimum !== undefined) {
          const latest = await server.getLatestLedger();
          requireScope(ledgerTimestamp(latest.closeTime) >= minimum, "SERVICE_UNAVAILABLE");
        }
        checked = true;
      }
    };
    const transport: RelayRpc = {
      getNetwork: () => server.getNetwork(),
      getAccount: (source) => server.getAccount(source),
      getLatestLedger: () => server.getLatestLedger(),
      getLedgerEntries: (...keys) => server.getLedgerEntries(...keys),
      async prepareTransaction(tx) {
        await guard();
        // Supply a complete, locally scoped authorization tree. Never sign additional RPC requests.
        requireScope(tx instanceof Transaction, "BAD_REQUEST");
        const quote = feeQuote(server, clock());
        const result = await server.simulateTransaction(tx, undefined, "enforce");
        options.onSimulation?.(
          action.method,
          rpc.Api.isSimulationSuccess(result) ? BigInt(result.minResourceFee) : null,
        );
        requireScope(
          rpc.Api.isSimulationSuccess(result) && result.result && !rpc.Api.isSimulationRestore(result),
          call.auth ? "NOT_AUTHORIZED" : "UNTRUSTED_EVIDENCE",
        );
        const recorded = result.result.auth;
        requireScope(
          !recorded.length ||
            (recorded.length === entries.length &&
              recorded.every((entry, index) => entry.equals(entries[index]!))),
        );
        const resource = result.transactionData.build().resourceFee;
        const fee = inclusionBid(await quote, result.latestLedger, resource, maxFeeStroops);
        const priced = TransactionBuilder.cloneFrom(tx, {
          fee: fee.toString(),
          networkPassphrase: tx.networkPassphrase,
        }).build();
        const prepared = rpc.assembleTransaction(priced, result).build();
        requireScope(BigInt(prepared.fee) === resource + fee, "LIMIT_EXCEEDED");
        wrapped?.validate(prepared);
        return prepared;
      },
      sendTransaction: (tx) => server.sendTransaction(tx),
      getTransaction: (hash) =>
        server.pollTransaction && !(action.method === "claim" && context.now > request.expiresAt)
          ? server.pollTransaction(hash, { attempts: 6, sleepStrategy: () => 1000 })
          : server.getTransaction(hash),
    };
    const relay = createTestnetRelay({
      payer: signer,
      server: transport,
      allowed: { [gateway && action.method === "fund" ? gateway.address : pin.core]: [action.method] },
      maxFeeStroops,
      now: clock,
      async uncreditedClaim(minimumLedger, oldestClose) {
        if (
          action.method !== "claim" ||
          !job ||
          BigInt(oldestClose) > job.opened ||
          BigInt(context.now) < job.claim_end ||
          BigInt(request.expiresAt) + 1n !== job.claim_end
        )
          return false;
        const head = await client.readJob(id, minimumLedger);
        if (head.claim_end !== job.claim_end || asHex(head.terms) !== asHex(job.terms)) return false;
        if (!head.closed) return head.revision === action.prior;
        // A separate caller may already have returned the reserve after expiry.
        if (head.revision !== action.prior + 1 || head.returned <= 0n) return false;
        const refund = await client.findClose(id, head.revision);
        return refund.row.closed && refund.row.delta === 0n;
      },
      async uncreditedClose(minimumLedger, oldestClose, validUntil, hash) {
        if (
          action.method !== "close" ||
          !job ||
          BigInt(oldestClose) > job.opened ||
          BigInt(validUntil) <= job.claim_end ||
          context.now <= validUntil ||
          request.name !== `core.${id}.close` ||
          request.contractId !== pin.core
        )
          return false;
        const head = await client.readJob(id, minimumLedger);
        if (
          head.opened !== job.opened ||
          head.claim_end !== job.claim_end ||
          asHex(head.terms) !== asHex(job.terms)
        )
          return false;
        if (!head.closed) return !job.closed && head.revision === job.revision && head.returned === 0n;
        // A fresh service lease can adopt a third-party close. Never retire our
        // own confirmed event if one RPC method has not indexed it yet.
        if (head.returned <= 0n || head.revision !== job.revision + (job.closed ? 0 : 1)) return false;
        const refund = await client.findClose(id, head.revision);
        return refund.row.closed && refund.row.delta === 0n && refund.confirmed.hash !== hash;
      },
      async authorize(_request, prepared) {
        await guard();
        return (
          entries.length === prepared.length &&
          entries.every((entry, index) => entry.equals(prepared[index]!))
        );
      },
      async verify(_request, tx) {
        try {
          state.record(await verifyOperation(tx, pin, id, action, client, wrapped?.confirmedGateway()));
          return true;
        } catch {
          // A transaction may already have spent the principal. Preserve the same hash for recovery.
          return false;
        }
      },
    });
    return state.recover(await relay.invoke(state.wrapped, request));
  }

  async function perform(request: Request): Promise<LedgerResult> {
    const { id, context } = request;
    const calls = structuredClone(request.calls);
    try {
      // Never use caller-supplied history as proof of either authority or prior work.
      checkBatch(release, id, calls);
      for (const { action } of calls) toInvocation(action);
    } catch (error) {
      throw error instanceof ServiceError ? error : new ServiceError("BAD_REQUEST");
    }
    const history = [...request.history];
    const effects: LedgerResult["effects"] = [];
    try {
      const first = calls[0]?.action;
      if (!first || first.method === "get" || first.method === "receipt") {
        const job = await client.readJob(id);
        const row =
          first?.method === "receipt" ? await client.readReceipt(id, first.revision) : undefined;
        return { job, row, history, effects };
      }
      let gateway: FundingGateway | undefined;
      let leased = context;
      if (first.method === "fund" || first.method === "approve") {
        const route = queuedFunding(context, configuredGateway);
        gateway = route.gateway;
        if (route.journal !== context.effects) leased = { ...context, effects: route.journal };
        if (gateway) {
          gatewayFundingKeys(pin, gateway);
          const funding = calls.at(-1)?.action;
          requireScope(funding?.method === "fund" && funding.plan.owner !== gateway.address);
        }
        await verifyDeployment();
      }
      const approvedUntil = first.method === "approve" ? first.expires - 1 : undefined;
      let job: ChainJob | undefined;
      let row: ChainRow | undefined;
      for (const call of calls) {
        const result = await invoke(id, call, leased, gateway, approvedUntil);
        effects.push(result.effect);
        history.push({ ...toInvocation(call.action), at: result.at });
        job = result.job;
        row = result.row;
      }
      requireScope(job, "UNTRUSTED_EVIDENCE");
      return { history, effects, job, row };
    } catch (error) {
      throw failure(error);
    }
  }
  return {
    ...release,
    perform,
    verifyDeployment,
    async simulateRepeat(receipt) {
      try {
        return await simulatePaymentRepeat(server, pin, receipt);
      } catch (error) {
        throw failure(error);
      }
    },
  };
}
