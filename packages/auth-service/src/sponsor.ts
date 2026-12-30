import { AccountError, type RelayPayload, requireAccount, TESTNET } from "@steed/accounts/protocol";
import { BASE_FEE, type Keypair, Operation, rpc, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import type { Change } from "./stellar";
import type { SubmissionWindow } from "./store";

const validated = Symbol("validated account change");

type Request = RelayPayload & {
  workspaceId: string;
  operationId: string;
  contractId: string;
  type: Change["type"];
  /** Persist the transaction hash before any network submission. */
  recordHash: (hash: string, prepared?: SubmissionWindow) => Promise<void>;
};

export type SponsorRequest = Readonly<Request & { [validated]: true }>;
export type Sponsor = (request: SponsorRequest) => Promise<{ hash: string }>;
/** What the payer sent last. Until it lands or runs out, the payer's next number is still its own. */
export type LastSent = { hash: string; sequence: string; maxTime: number };

export function sponsorRequest(request: Request): SponsorRequest {
  Object.freeze(request.auth);
  return Object.freeze({ ...request, [validated]: true as const });
}

/**
 * Optional dedicated Testnet fee source, injected only on the server. Call via
 * createAuthRouter, which owns the exact ABI, owner, quota and replay checks.
 * One active source per router instance. A shared source needs a shared queue
 * and a shared note of what was sent last.
 */
export function createTestnetSponsor(options: {
  feePayer: Keypair;
  maxFeeStroops: number;
  server?: rpc.Server;
  /** Left out, this process alone remembers it. */
  last?: { get(): Promise<LastSent | null>; put(sent: LastSent): Promise<void> };
}): Sponsor {
  const { feePayer, maxFeeStroops } = options;
  requireAccount(
    feePayer.canSign() &&
      feePayer.publicKey() !== TESTNET.deployer &&
      Number.isSafeInteger(maxFeeStroops) &&
      maxFeeStroops > 0,
    "DISABLED",
  );
  const server = options.server ?? new rpc.Server(TESTNET.rpcUrl, { timeout: 12_000 });
  let queue = Promise.resolve();
  let sent: LastSent | null = null;
  const kept = options.last ?? {
    get: async () => sent,
    put: async (last: LastSent) => {
      sent = last;
    },
  };

  /**
   * The payer, with a number that nothing else can take. Two transactions with one number would leave the second person
   * waiting for a transaction that never lands. So it waits, and if that takes too long nothing is sent for them.
   */
  async function payer() {
    const read = () => server.getAccount(feePayer.publicKey());
    const [last, source] = await Promise.all([kept.get(), read()]);
    if (!last || BigInt(source.sequenceNumber()) >= BigInt(last.sequence)) return source;
    const found = await server.pollTransaction(last.hash, { attempts: 10 });
    const now = await read();
    const lost =
      found.status === rpc.Api.GetTransactionStatus.NOT_FOUND &&
      Number(found.latestLedgerCloseTime) > last.maxTime;
    requireAccount(lost || BigInt(now.sequenceNumber()) >= BigInt(last.sequence), "BUSY");
    return now;
  }

  async function send(request: SponsorRequest) {
    requireAccount(request[validated], "SCOPE");
    const [network, source] = await Promise.all([server.getNetwork(), payer()]);
    requireAccount(network.passphrase === TESTNET.networkPassphrase, "WRONG_NETWORK");
    requireAccount(source.accountId() === feePayer.publicKey(), "SCOPE");
    const tx = new TransactionBuilder(source, {
      fee: BASE_FEE,
      networkPassphrase: TESTNET.networkPassphrase,
    })
      .addOperation(
        Operation.invokeHostFunction({
          func: xdr.HostFunction.fromXdr(request.func, "base64"),
          auth: [xdr.SorobanAuthorizationEntry.fromXdr(request.auth[0], "base64")],
        }),
      )
      .setTimeout(45)
      .build();
    const sim = await server.simulateTransaction(tx, undefined, "enforce");
    requireAccount(
      rpc.Api.isSimulationSuccess(sim) && sim.result && !rpc.Api.isSimulationRestore(sim),
      "SCOPE",
    );
    const prepared = rpc.assembleTransaction(tx, sim).build();
    const op = prepared.operations[0];
    requireAccount(
      prepared.source === feePayer.publicKey() &&
        prepared.sequence === tx.sequence &&
        prepared.timeBounds?.minTime === "0" &&
        prepared.timeBounds.maxTime === tx.timeBounds?.maxTime &&
        Number.isSafeInteger(Number(prepared.timeBounds.maxTime)) &&
        Number(prepared.timeBounds.maxTime) > 0 &&
        Number.isSafeInteger(sim.latestLedger) &&
        sim.latestLedger > 0 &&
        sim.latestLedger <= 0xffff_ffff &&
        prepared.operations.length === 1 &&
        op?.type === "invokeHostFunction" &&
        !op.source &&
        op.func.toXdr("base64") === request.func &&
        op.auth?.length === 1 &&
        op.auth[0]?.toXdr("base64") === request.auth[0],
      "SCOPE",
    );
    requireAccount(
      BigInt(prepared.fee) > 0n && BigInt(prepared.fee) <= BigInt(maxFeeStroops),
      "DISABLED",
    );
    prepared.sign(feePayer);
    const hash = xdr.encodeBytes(prepared.hash(), "hex");
    await request.recordHash(hash, {
      ledger: sim.latestLedger,
      maxTime: Number(prepared.timeBounds.maxTime),
      payer: prepared.source,
      sequence: prepared.sequence,
    });
    await kept.put({
      hash,
      sequence: prepared.sequence,
      maxTime: Number(prepared.timeBounds.maxTime),
    });
    const result = await server.sendTransaction(prepared);
    requireAccount(
      result.hash === hash && (result.status === "PENDING" || result.status === "DUPLICATE"),
      "PENDING",
    );
    const landed = await server.pollTransaction(hash, { attempts: 6 });
    if (landed.status === rpc.Api.GetTransactionStatus.NOT_FOUND) throw new AccountError("PENDING");
    return { hash };
  }

  return (request) => {
    const result = queue.then(() => send(request));
    queue = result.then(
      () => {},
      () => {},
    );
    return result;
  };
}
