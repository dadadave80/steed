import { createHash } from "node:crypto";
import { NATIVE } from "@steed/chain";
import { ServiceError } from "@steed/db";
import { TERMS } from "@steed/schema";
import { confirmedInvocation, ledgerTimestamp } from "@steed/sdk/rpc";
import {
  Address,
  buildAuthorizationEntryPreimage,
  hash,
  Keypair,
  Networks,
  nativeToScVal,
  type rpc,
  scValToNative,
  Transaction,
  xdr,
} from "@stellar/stellar-sdk";
import { PRICE, PROVIDER, type Rail, type ServiceReceipt } from "./receipt.ts";

export const NETWORK = "stellar:testnet";
export const TTL = 60;
export const now = () => Math.floor(Date.now() / 1000);
export const digest = (value: string) => createHash("sha256").update(value).digest("hex");

export function requirePayment(condition: unknown): asserts condition {
  if (!condition) throw new ServiceError("NOT_AUTHORIZED");
}

export interface Parties {
  from: string;
  to: string;
}
export interface SignedCharge {
  rail: Rail;
  credential: string;
  authHash: string;
  expires: number;
}
export interface SubmittedCharge {
  rail: Rail;
  authHash: string;
  started: number;
  hash: string;
}

export async function checkNetwork(server: rpc.Server) {
  const network = await server.getNetwork();
  if (network.passphrase !== Networks.TESTNET || !(Number(network.protocolVersion) >= 30))
    throw new ServiceError("WRONG_NETWORK");
}

function exactTransfer(fn: xdr.InvokeContractArgs, parties: Parties) {
  const [from, to, amount] = fn.args;
  requirePayment(
    Address.fromScAddress(fn.contractAddress).toString() === NATIVE &&
      fn.functionName.toString() === "transfer" &&
      fn.args.length === 3 &&
      from &&
      to &&
      amount &&
      Address.fromScVal(from).toString() === parties.from &&
      Address.fromScVal(to).toString() === parties.to &&
      amount.toXdr("base64") === nativeToScVal(TERMS.maxTool, { type: "i128" }).toXdr("base64"),
  );
}

export function verifyEntry(entry: xdr.SorobanAuthorizationEntry, parties: Parties, signed: boolean) {
  const root = entry.rootInvocation;
  const variant = entry.credentials;
  requirePayment(
    variant.type === "sorobanCredentialsAddress" || variant.type === "sorobanCredentialsAddressV2",
  );
  const credentials = variant.value;
  requirePayment(
    Address.fromScAddress(credentials.address).toString() === parties.from &&
      root.subInvocations.length === 0 &&
      root.function.type === "sorobanAuthorizedFunctionTypeContractFn" &&
      (credentials.signature.type === "scvVoid") !== signed,
  );
  exactTransfer(root.function.contractFn, parties);
  if (signed) {
    const signatures: unknown = scValToNative(credentials.signature);
    requirePayment(Array.isArray(signatures) && signatures.length === 1);
    const signedBy = signatures[0];
    const buyer = Keypair.fromPublicKey(parties.from);
    const expires = credentials.signatureExpirationLedger;
    const preimage = buildAuthorizationEntryPreimage(entry, expires, Networks.TESTNET);
    requirePayment(
      expires > 0 &&
        signedBy?.public_key instanceof Uint8Array &&
        signedBy.signature instanceof Uint8Array &&
        Buffer.from(signedBy.public_key).equals(buyer.rawPublicKey()) &&
        buyer.verify(hash(preimage.toXdr()), signedBy.signature),
    );
  }
  return credentials.signatureExpirationLedger;
}

/** Only an address-bound, single-transfer authorization may leave the buyer. */
export function inspect(tx: Transaction, parties: Parties, latestLedger?: number) {
  const op = tx.operations[0];
  requirePayment(
    tx.memo.type === "none" &&
      tx.operations.length === 1 &&
      op?.type === "invokeHostFunction" &&
      !op.source &&
      op.func.type === "hostFunctionTypeInvokeContract" &&
      op.auth?.length === 1 &&
      op.auth[0],
  );
  exactTransfer(op.func.invokeContract, parties);
  const expires = verifyEntry(op.auth[0], parties, true);
  if (latestLedger !== undefined) {
    requirePayment(
      tx.signatures.length === 0 && expires > latestLedger && expires <= latestLedger + TTL + 10,
    );
  }
  return { authHash: digest(op.auth[0].toXdr("base64")), expires };
}

export async function confirmTransfer(
  server: rpc.Server,
  parties: Parties,
  submitted: SubmittedCharge,
): Promise<ServiceReceipt> {
  await checkNetwork(server);
  const { hash, rail } = submitted;
  requirePayment(/^[0-9a-f]{64}$/.test(hash));
  const result = await server.getTransaction(hash);
  if (result.status !== "SUCCESS") throw new ServiceError("PENDING_CHAIN");
  const closedAt = ledgerTimestamp(result.createdAt);
  requirePayment(
    result.txHash === hash &&
      Number.isSafeInteger(result.ledger) &&
      result.ledger > 0 &&
      closedAt >= submitted.started - 30 &&
      closedAt <= submitted.started + TTL + 30,
  );
  let tx: Transaction;
  try {
    tx = confirmedInvocation(result).inner;
  } catch {
    throw new ServiceError("NOT_AUTHORIZED");
  }
  const { authHash, expires } = inspect(tx, parties);
  requirePayment(submitted.authHash === authHash && result.ledger <= expires);
  const events = result.events.contractEventsXdr.flat().filter((e) => e.type.name === "contract");
  const event = events[0];
  requirePayment(
    events.length === 1 &&
      event?.contractId &&
      Address.fromScAddress(xdr.ScAddress.scAddressTypeContract(event.contractId)).toString() === NATIVE,
  );
  const { topics, data } = event.body.v0;
  const [action, from, to] = topics;
  requirePayment(
    action?.type === "scvSymbol" &&
      action.sym.toString() === "transfer" &&
      from &&
      to &&
      Address.fromScVal(from).toString() === parties.from &&
      Address.fromScVal(to).toString() === parties.to &&
      data.type === "scvI128" &&
      scValToNative(data) === TERMS.maxTool,
  );
  return {
    status: "confirmed",
    rail,
    provider: PROVIDER,
    asset: "XLM",
    priceStroops: PRICE,
    chargedStroops: PRICE,
    hash,
    ledger: result.ledger,
  };
}

// Historical checks authenticate a sealed attempt without issuing an expired credential.
export type AuthorizationWindow = { ledger: number } | { storedExpiry: number };
export function inspectXdr(material: unknown, parties: Parties, window: AuthorizationWindow) {
  requirePayment(typeof material === "string" && material.length <= 32768);
  const tx = new Transaction(material, Networks.TESTNET);
  requirePayment(tx.signatures.length === 0);
  if ("ledger" in window) requirePayment(Number.isSafeInteger(window.ledger) && window.ledger > 0);
  return inspect(tx, parties, "ledger" in window ? window.ledger : undefined);
}
