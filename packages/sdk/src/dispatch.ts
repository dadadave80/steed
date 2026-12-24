// SPDX-License-Identifier: Apache-2.0
import { asHex, type ChainJob, type JobSpec } from "@steed/chain";
import { type Deployment, digest, hashParts, rawDigest, TESTNET, XLM } from "@steed/schema";
import {
  Account,
  Address,
  BASE_FEE,
  hash,
  Operation,
  rpc,
  StrKey,
  Transaction,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import {
  type DispatchPin,
  type DispatchSnapshot,
  dispatchRelease,
  input,
  readDispatch,
} from "./dispatch-read";
import { DISPATCH_WASM_SHA256, dispatchABI } from "./dispatch-spec";
import { limit, proposal, verifyWalletBody } from "./dispatch-wallet";
import { confirmedInvocation, ledgerTimestamp } from "./effects";
import { LedgerError, requireMatch } from "./pins";
import { checkedSnapshot, dataKey, decode, jobKey, planFor, releaseKeys } from "./storage";

export { type JobSpec, jobId, termsHash } from "@steed/chain";
export function testnetWalletAddress(value: unknown): value is string {
  return typeof value === "string" && StrKey.isValidEd25519PublicKey(value);
}
export {
  type DispatchPin,
  type DispatchSnapshot,
  dispatchReserve,
  NoActiveBudget,
} from "./dispatch-read";
export { DISPATCH_WASM_SHA256 } from "./dispatch-spec";

export type DispatchAction =
  | { method: "deploy" }
  | { method: "topUp"; amount: string }
  | {
      method: "grant";
      expected: number;
      dispatcher: string;
      expiresAt: number;
      cap: string;
      plans: JobSpec[];
    }
  | { method: "launch"; generation: number; slot: number }
  | { method: "stop"; id: string }
  | { method: "cancel"; generation: number }
  | { method: "withdraw"; generation: number; amount: string };

export type PreparedDispatch = Readonly<{
  signer: string;
  address: string;
  action: DispatchAction;
  summary: string;
  hash: string;
  xdr: string;
  expiresAt: number;
  feeStroops: string;
}>;
export type DispatchReport = {
  network: "testnet";
  budget: DispatchPin;
  core: string;
  dispatcher: string;
  planIds: string[];
  transactions: { method: string; hash: string; ledger: number; stroops: string }[];
  controls: { name: string; code: number }[];
  final: DispatchSnapshot;
};

const now = () => Math.floor(Date.now() / 1000);

function instanceSalt(d: Deployment, owner: string) {
  return rawDigest(
    hashParts(
      "steed/dispatch/1",
      rawDigest(d.networkId),
      new Address(owner).toScVal().toXdr(),
      new Address(d.core).toScVal().toXdr(),
      rawDigest(DISPATCH_WASM_SHA256),
    ),
  );
}

/** One deterministic budget for this owner and pinned core. No salt or account secrets required. */
export function dispatchAddress(deployment: Deployment, owner: string): DispatchPin {
  input(StrKey.isValidEd25519PublicKey(owner));
  const contractIdPreimage = xdr.ContractIdPreimage.contractIdPreimageFromAddress(
    new xdr.ContractIdPreimageFromAddress({
      address: new Address(owner).toScAddress(),
      salt: instanceSalt(deployment, owner),
    }),
  );
  const preimage = xdr.HashIdPreimage.envelopeTypeContractId(
    new xdr.HashIdPreimageContractId({
      networkId: rawDigest(deployment.networkId),
      contractIdPreimage,
    }),
  );
  const address = StrKey.encodeContract(hash(preimage.toXdr()));
  return dispatchRelease(deployment, { address, owner, wasmHash: DISPATCH_WASM_SHA256 }).pin;
}

async function deploymentRequest(server: Server, release: Deployment, pin: DispatchPin, signer: string) {
  input(signer === pin.owner && dispatchAddress(release, signer).address === pin.address);
  requireMatch((await server.getNetwork()).passphrase === TESTNET, "WRONG_NETWORK");
  const code = xdr.LedgerKey.contractCode(
    new xdr.LedgerKeyContractCode({ hash: rawDigest(pin.wasmHash) }),
  );
  const keys = [...releaseKeys(release), code];
  const state = checkedSnapshot(await server.getLedgerEntries(...keys), keys, release);
  const latest = await server.getLatestLedger();
  requireMatch(latest.sequence >= state.latestLedger, "HISTORY_UNAVAILABLE");
  const op = Operation.createCustomContract({
    address: new Address(signer),
    wasmHash: rawDigest(pin.wasmHash),
    salt: instanceSalt(release, signer),
    constructorArgs: dispatchABI.funcArgsToScVals("__constructor", {
      core: release.core,
      owner: signer,
    }),
  });
  return {
    op,
    expected: new Address(pin.address).toScVal(),
    ledger: state.latestLedger,
    expiresAt: ledgerTimestamp(latest.closeTime) + limit,
    summary: `Create budget ${pin.address} for owner ${signer} on core ${release.core}. No deposit.`,
  };
}

async function checkStop(
  server: Server,
  release: Deployment,
  pin: DispatchPin,
  id: string,
  minLedger: number,
) {
  const key = jobKey(id);
  const keys = [...releaseKeys(release), dataKey(release.core, key)];
  const snapshot = checkedSnapshot(await server.getLedgerEntries(...keys), keys, release);
  requireMatch(snapshot.latestLedger >= minLedger, "HISTORY_UNAVAILABLE");
  const job = decode<ChainJob>(snapshot.read(key), "Job");
  input(
    job.plan.owner === pin.address && job.plan.sponsor === pin.address && !job.closed && !job.revoked,
  );
  planFor(
    { ...release, sponsor: pin.address, worker: job.plan.worker, payee: job.plan.operator },
    id,
    job,
  );
}
function freeze<T>(v: T): T {
  if (v && typeof v === "object" && !Object.isFrozen(v)) {
    Object.freeze(v);
    for (const item of Object.values(v)) freeze(item);
  }
  return v;
}

type Server = Pick<
  rpc.Server,
  | "getNetwork"
  | "getLatestLedger"
  | "getLedgerEntries"
  | "getAccount"
  | "simulateTransaction"
  | "sendTransaction"
  | "getTransaction"
>;
type Review = { tx: Transaction; deployment: string; broadcast: boolean };
const approved = new WeakMap<PreparedDispatch, Review>();

export class DispatchPending extends Error {
  constructor(readonly hash: string) {
    super("Confirmation is pending. Check this hash before preparing another action.");
    this.name = "DispatchPending";
  }
}

const testnet = () =>
  new rpc.Server("https://soroban-testnet.stellar.org", {
    allowHttp: false,
    timeout: 12000,
  });

/** Recheck the original hash without signing or resubmitting. Missing history cannot prove failure. */
export async function transactionState(
  hash: string,
  server: Pick<Server, "getNetwork" | "getTransaction"> = testnet(),
): Promise<"confirmed" | "failed" | "unknown"> {
  input(digest.safeParse(hash).success);
  const unavailable = () => {
    throw new LedgerError("RPC_UNAVAILABLE");
  };
  const network = await server.getNetwork().catch(unavailable);
  requireMatch(network.passphrase === TESTNET, "WRONG_NETWORK");
  const result = await server.getTransaction(hash).catch(unavailable);
  requireMatch(result.txHash === hash);
  if (result.status === rpc.Api.GetTransactionStatus.NOT_FOUND) return "unknown";
  const tx = TransactionBuilder.fromXDR(result.envelopeXdr, TESTNET);
  requireMatch(result.feeBump === false && tx instanceof Transaction && asHex(tx.hash()) === hash);
  if (result.status === rpc.Api.GetTransactionStatus.SUCCESS) {
    requireMatch(result.resultXdr.result.type === "txSuccess");
    return "confirmed";
  }
  requireMatch(
    result.status === rpc.Api.GetTransactionStatus.FAILED && result.resultXdr.result.type === "txFailed",
  );
  return "failed";
}

/** Testnet only. No secret or signer is held here. Wallet approval and submission are separate user actions. */
export function dispatchBudget(
  deployment: Deployment,
  supplied: DispatchPin,
  server: Server = testnet(),
) {
  const { release, pin } = dispatchRelease(deployment, supplied);
  const identity = JSON.stringify([release, pin]);
  const read = () => readDispatch(server, release, pin);
  async function prepare(signer: string, action: DispatchAction): Promise<PreparedDispatch> {
    const copy = freeze(structuredClone(action));
    const request = async () => {
      if (copy.method === "deploy") {
        input(Object.keys(copy).join() === "method");
        return deploymentRequest(server, release, pin, signer);
      }
      const s = await read();
      const intent = proposal(release, pin, s, signer, copy);
      if (copy.method === "stop") await checkStop(server, release, pin, copy.id, s.ledger);
      return { ...intent, ledger: s.ledger };
    };
    const { op, expected, expiresAt, summary, ledger } = await request();
    const account = await server.getAccount(signer);
    requireMatch(account.accountId() === signer);
    const raw = new TransactionBuilder(new Account(signer, account.sequenceNumber()), {
      networkPassphrase: TESTNET,
      fee: BASE_FEE,
      timebounds: { minTime: 0, maxTime: expiresAt },
    })
      .addOperation(op)
      .build();
    // Initial contract rent costs more than ordinary calls. Show the exact fee to the wallet.
    const maxFee = copy.method === "deploy" ? 10n * XLM : XLM;
    const sim = await server.simulateTransaction(raw);
    requireMatch(
      rpc.Api.isSimulationSuccess(sim) &&
        !rpc.Api.isSimulationRestore(sim) &&
        sim.latestLedger >= ledger &&
        sim.result?.retval.equals(expected) &&
        /^[0-9]{1,10}$/.test(sim.minResourceFee) &&
        BigInt(sim.minResourceFee) <= maxFee,
    );
    const tx = rpc.assembleTransaction(raw, sim).build();
    const initial = raw.operations[0];
    const committed = tx.operations[0];
    requireMatch(
      tx.source === signer &&
        tx.sequence === raw.sequence &&
        tx.networkPassphrase === TESTNET &&
        tx.timeBounds?.minTime === "0" &&
        tx.timeBounds.maxTime === String(expiresAt) &&
        expiresAt > now() &&
        expiresAt <= now() + limit + 10 &&
        tx.memo.type === "none" &&
        tx.signatures.length === 0 &&
        tx.operations.length === 1 &&
        initial?.type === "invokeHostFunction" &&
        committed?.type === "invokeHostFunction" &&
        !committed.source &&
        committed.func.equals(initial.func) &&
        BigInt(tx.fee) >= BigInt(BASE_FEE) &&
        BigInt(tx.fee) <= maxFee,
    );
    const entry = committed.auth?.[0];
    const fn = initial.func;
    const root =
      fn.type === "hostFunctionTypeCreateContractV2"
        ? xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeCreateContractV2HostFn(
            fn.createContractV2,
          )
        : fn.type === "hostFunctionTypeInvokeContract"
          ? xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(fn.invokeContract)
          : null;
    requireMatch(
      root &&
        committed.auth?.length === 1 &&
        entry &&
        entry.credentials.type === "sorobanCredentialsSourceAccount" &&
        entry.rootInvocation.subInvocations.length === 0 &&
        entry.rootInvocation.function.equals(root),
    );
    const result = freeze({
      address: pin.address,
      signer,
      action: copy,
      summary,
      hash: asHex(tx.hash()),
      xdr: tx.toXDR(),
      expiresAt,
      feeStroops: tx.fee,
    });
    approved.set(result, { tx, deployment: identity, broadcast: false });
    return result;
  }

  function signed(prepared: PreparedDispatch, signedXdr: string) {
    const review = approved.get(prepared);
    input(
      review &&
        !review.broadcast &&
        review.deployment === identity &&
        prepared.expiresAt > now() &&
        typeof signedXdr === "string" &&
        signedXdr.length <= 65536,
    );
    const tx = verifyWalletBody(review.tx, prepared, signedXdr);
    return { tx, review };
  }
  function checkSigned(prepared: PreparedDispatch, signedXdr: string) {
    return asHex(signed(prepared, signedXdr).tx.hash());
  }
  async function submit(prepared: PreparedDispatch, signedXdr: string) {
    const { tx, review } = signed(prepared, signedXdr);
    review.broadcast = true;
    const hash = prepared.hash;
    const sent = await server.sendTransaction(tx).catch(() => {
      throw new DispatchPending(hash);
    });
    requireMatch(sent.hash === hash);
    if (sent.status === "TRY_AGAIN_LATER") throw new DispatchPending(hash);
    requireMatch(sent.status === "PENDING" || sent.status === "DUPLICATE");
    for (let i = 0; i < 22; i++) {
      await new Promise((resolve) => setTimeout(resolve, 1500));
      const res = await server.getTransaction(hash).catch(() => null);
      if (!res || res.status === rpc.Api.GetTransactionStatus.NOT_FOUND) continue;
      requireMatch(
        res.status === rpc.Api.GetTransactionStatus.SUCCESS && res.txHash === hash && !res.feeBump,
      );
      if (prepared.action.method === "deploy") {
        requireMatch(
          res.resultXdr.result.type === "txSuccess" &&
            res.returnValue?.equals(new Address(pin.address).toScVal()) &&
            TransactionBuilder.fromXDR(res.envelopeXdr, TESTNET).toXDR() === signedXdr,
        );
        await read();
      } else requireMatch(confirmedInvocation(res).inner.toXDR() === signedXdr);
      return hash;
    }
    throw new DispatchPending(hash);
  }
  return { read, prepare, checkSigned, submit };
}
