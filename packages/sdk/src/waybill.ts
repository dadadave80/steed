// SPDX-License-Identifier: Apache-2.0
// One waybill on the frozen contract: its id, its calls and its state. Every call that moves money goes through
// this file. It holds no key. Each company signs with its own Signer.
import { hashParts, rawDigest, unsigned, XLM } from "@steed/schema";
import {
  Account,
  Address,
  authorizeEntry,
  hash,
  Keypair,
  nativeToScVal,
  Operation,
  StrKey,
  scValToNative,
  Transaction,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import { waybillABI } from "./waybill-spec";
import {
  type Act,
  type Answer,
  type Chain,
  type Landed,
  type Signer,
  WAYBILL_ERRORS,
  WAYBILL_PIN,
  type Waybill,
  type WaybillState,
  type WaybillTerms,
} from "./waybill-types";

const PASSPHRASE = WAYBILL_PIN.passphrase;
const NETWORK = rawDigest(hashParts(PASSPHRASE));
const hex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
function unhex(text: string, bytes: number) {
  if (text.length !== 2 * bytes || /[^a-f0-9]/.test(text)) throw Error("Invalid hex");
  return Uint8Array.from(text.match(/../g) ?? [], (pair) => Number.parseInt(pair, 16));
}
const base64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const unbase64 = (text: string) => Uint8Array.from(atob(text), (symbol) => symbol.charCodeAt(0));
const udt = (name: string) => xdr.ScSpecTypeDef.scSpecTypeUdt(new xdr.ScSpecTypeUdt({ name }));
const termsArg = (t: WaybillTerms) => ({ ...t, nonce: rawDigest(t.nonce), logger: rawDigest(t.logger) });

/** The id the contract gives these terms. The network and the contract's address are inside it. */
export function waybillId(terms: WaybillTerms, contract: string = WAYBILL_PIN.contract): string {
  const value = waybillABI.funcArgsToScVals("open", { terms: termsArg(terms) })[0]!;
  return hashParts("steed/waybill/1", NETWORK, new Address(contract).toScVal().toXdr(), value.toXdr());
}
/** When the 16 readings are taken. first is the pickup in Unix seconds. step is milliseconds, rounded down as the contract does. */
export function grid(pickedAt: number, deliveredAt: number): { first: number; step: number } {
  return { first: pickedAt, step: Math.floor(((deliveredAt - pickedAt) * 1000) / 15) };
}
/** The 102 bytes the logger signs. id and root are 64 hex digits, as in a Filing. */
export function recordMessage(id: string, root: string, first: number, step: number): Uint8Array {
  const message = new Uint8Array(102);
  message.set(new TextEncoder().encode("steed/waybill/record/1"));
  message.set(rawDigest(id), 22);
  message.set(rawDigest(root), 54);
  message.set(unsigned(first, 8), 86);
  message.set(unsigned(step, 8), 94);
  return message;
}
/** What a proof about that record is bound to: the SHA-256 of the signed bytes. */
export function recordContext(id: string, root: string, first: number, step: number): string {
  return hashParts("", recordMessage(id, root, first, step));
}
/** A signer that holds its own key: a Stellar secret (S...) or 32 bytes of seed in hex. For scripts and for seats played in one browser. */
export function keySigner(secret: string): Signer {
  const pair = /^[a-f0-9]{64}$/.test(secret)
    ? Keypair.fromRawEd25519Seed(rawDigest(secret))
    : Keypair.fromSecret(secret);
  return {
    address: pair.publicKey(),
    message: async (text) => base64(pair.signMessage(text)),
    authorize: async (preimage) => base64(pair.sign(hash(unbase64(preimage)))),
    async transaction(envelope) {
      const tx = TransactionBuilder.fromXDR(envelope, PASSPHRASE);
      tx.sign(pair);
      return tx.toXDR();
    },
  };
}

type Quiet = Extract<Answer<never>, { kind: "silent" }>;
type Certain = Extract<Answer<never>, { kind: "refused" | "failed" }>;
type Json = Record<string, unknown>;
type Reply = { result?: unknown; error?: { code?: unknown } };
/** No answer, or one that cannot be read. Never a refusal. */
class Silence extends Error {
  constructor(readonly why: Quiet["why"]) {
    super(why);
  }
}
/** A certain answer that ends the call before anything is sent. */
class Stop extends Error {
  constructor(readonly answer: Certain) {
    super(answer.kind);
  }
}
const fail = (why: Extract<Certain, { kind: "failed" }>["why"]): Certain => ({ kind: "failed", why });
const stop = (why: Parameters<typeof fail>[0]) => new Stop(fail(why));
/** A payer without money: the company's own, or the small account that pays the fees for it. */
type Empty = "funds" | "fee";
const quiet = (error: unknown): Quiet["why"] => (error instanceof Silence ? error.why : "down");
function unsent(error: unknown): Certain | Quiet {
  return error instanceof Stop ? error.answer : { kind: "silent", why: quiet(error) };
}
async function answer<T>(work: () => Promise<T>): Promise<Answer<T>> {
  try {
    return { kind: "ok", value: await work() };
  } catch (error) {
    return unsent(error);
  }
}
function text(value: unknown) {
  if (typeof value !== "string") throw Error("Malformed RPC answer");
  return value;
}
function whole(value: unknown) {
  const n = typeof value === "string" && /^\d{1,15}$/.test(value) ? Number(value) : value;
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0) throw Error("Malformed RPC answer");
  return n;
}
function list(value: unknown) {
  if (!Array.isArray(value)) throw Error("Malformed RPC answer");
  return value as Json[];
}

/**
 * What an error of the host means. Only the contract's own seven codes are a refusal. The asset contract's
 * code 10 is a balance too small to pay. A signature the host turns down has no code of ours at all.
 */
function verdict(kind: string, code?: number): Certain {
  if (kind === "Contract" && code !== undefined && Object.hasOwn(WAYBILL_ERRORS, code))
    return { kind: "refused", code: code as keyof typeof WAYBILL_ERRORS };
  if (kind === "Contract") return fail(code === 10 ? "funds" : "other");
  return fail(kind === "Auth" || kind === "Crypto" ? "signature" : "other");
}
function simulated(error: string): Certain {
  const found = /Error\((\w+), #?(\w+)\)/.exec(error);
  return found
    ? verdict(found[1]!, /^\d+$/.test(found[2]!) ? Number(found[2]) : undefined)
    : fail("other");
}
/** Why a transaction that is on the ledger failed, from the host's last word about it. */
function failedOnLedger(found: Json): Certain {
  try {
    for (const event of list(found.diagnosticEventsXdr ?? []).reverse()) {
      const [name, error] = xdr.DiagnosticEvent.fromXdr(text(event), "base64").event.body.v0.topics;
      if (name?.type !== "scvSymbol" || String(name.sym) !== "host_fn_failed") continue;
      if (error?.type !== "scvError") break;
      const cause = error.error;
      return verdict(cause.type.slice(3), cause.type === "sceContract" ? cause.contractCode : undefined);
    }
    const result = JSON.stringify(xdr.TransactionResult.fromXdr(text(found.resultXdr), "base64").result);
    if (result.includes("underfunded")) return fail("funds");
  } catch {}
  return fail("other");
}
/** Why the network would not take a transaction at all. empty: what it is called when its source cannot pay. */
function turnedAway(result: unknown, empty: Empty): Certain {
  try {
    const { type } = xdr.TransactionResult.fromXdr(text(result), "base64").result;
    if (type === "txInsufficientBalance" || type === "txNoAccount") return fail(empty);
    if (type === "txBadAuth" || type === "txBadAuthExtra") return fail("signature");
  } catch {}
  return fail("other");
}
/** The one address a permission is signed by. Null for the payer's own, and for a kind no company here signs. */
function signerOf(entry: xdr.SorobanAuthorizationEntry): string | null {
  const c = entry.credentials;
  const held =
    c.type === "sorobanCredentialsAddress"
      ? c.address
      : c.type === "sorobanCredentialsAddressV2"
        ? c.addressV2
        : null;
  return held && Address.fromScAddress(held.address).toString();
}

/**
 * What one company's half of a pickup is: who signed it, for which waybill, and the last ledger it is good for. Null
 * unless the whole entry is that and nothing more, on this contract. It does not check the signature: the ledger does.
 */
export function readHalf(
  entry: string,
  contract: string = WAYBILL_PIN.contract,
): { address: string; id: string; until: number } | null {
  try {
    const read = xdr.SorobanAuthorizationEntry.fromXdr(entry, "base64");
    const { function: called, subInvocations } = read.rootInvocation;
    if (
      read.toXdr("base64") !== entry ||
      read.credentials.type !== "sorobanCredentialsAddressV2" ||
      called.type !== "sorobanAuthorizedFunctionTypeContractFn" ||
      subInvocations.length
    )
      return null;
    const { contractAddress, functionName, args } = called.contractFn;
    const [id, ...more] = args;
    const { signature, signatureExpirationLedger: until } = read.credentials.addressV2;
    const address = signerOf(read);
    if (
      Address.fromScAddress(contractAddress).toString() !== contract ||
      String(functionName) !== "pickup" ||
      id?.type !== "scvBytes" ||
      id.bytes.value.length !== 32 ||
      more.length ||
      signature.type === "scvVoid" ||
      !address
    )
      return null;
    return { address, id: hex(id.bytes.value), until };
  } catch {
    return null;
  }
}
/** The company whose half came from another device. It can only give that half back, and signs nothing else. */
export function heldHalf(entry: string, contract?: string): Signer {
  const half = readHalf(entry, contract);
  if (!half) throw Error("This is not half of a pickup.");
  const never = () => Promise.reject(Error("This company signs on another device."));
  return {
    address: half.address,
    message: never,
    authorize: never,
    transaction: never,
    entry: async () => entry,
  };
}

const STATES: WaybillState[] = ["Open", "Moving", "Delivered", "Cold", "Warm", "Refunded"];
type Stored = {
  terms: Omit<WaybillTerms, "nonce" | "logger"> & { nonce: Uint8Array; logger: Uint8Array };
  state: number;
  picked_at: bigint;
  delivered_at: bigint;
  closed_at: bigint;
  root: Uint8Array | null;
};
function waybillOf(id: string, data: xdr.LedgerEntryData): Waybill {
  if (data.type !== "contractData") throw Error("Not a waybill");
  const value = data.contractData.val;
  const w = scValToNative(value) as Stored;
  const state = STATES[w.state];
  // The stored value must be exactly a Waybill: no other field, no other width.
  if (!state || !value.equals(waybillABI.nativeToScVal(w, udt("Waybill")))) throw Error("Not a waybill");
  return {
    id,
    terms: { ...w.terms, nonce: hex(w.terms.nonce), logger: hex(w.terms.logger) },
    state,
    picked_at: Number(w.picked_at),
    delivered_at: Number(w.delivered_at),
    closed_at: Number(w.closed_at),
    root: w.root ? hex(w.root) : null,
  };
}
const CONFIG = waybillABI.nativeToScVal(
  { asset: WAYBILL_PIN.asset, verifier: WAYBILL_PIN.verifier, policy: rawDigest(WAYBILL_PIN.policy) },
  udt("Config"),
);
/** The entry behind the address holds the pinned code and the pinned settings, and nothing else. */
function pinned(data: xdr.LedgerEntryData | undefined) {
  if (data?.type !== "contractData" || data.contractData.val.type !== "scvContractInstance")
    return false;
  const { executable, storage } = data.contractData.val.instance;
  return (
    executable.type === "contractExecutableWasm" &&
    executable.wasmHash.toXdr("hex") === WAYBILL_PIN.wasmSha256 &&
    storage?.length === 1 &&
    storage[0]!.key.equals(xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Config")])) &&
    storage[0]!.val.equals(CONFIG)
  );
}

// Stroops. The priority bid is 100 times the base fee, as in the rehearsal.
const INCLUSION = 10_000n;
// The most one call may cost its payer, bid and resources together. An open pays the waybill's rent.
const OPEN_CAP = 5n * XLM;
const CALL_CAP = XLM;
const ACCOUNT_FEE = 1_000n;
// Seconds a signed transaction can still land, on the ledger's clock.
const VALID = 300;
// Ledgers a signed permission stays good for: about eight minutes, a little longer than its transaction.
const EXPIRY = 100;
const NOBODY = StrKey.encodeEd25519PublicKey(new Uint8Array(32) as Buffer);
// The RPC reads 10,000 ledgers of events a request.
const SPAN = 10_000;
const PAGE = 200;
// Milliseconds one request may take, and the longest a sent transaction is offered for and then looked up for.
const PATIENCE = 12_000;
const MINUTE = 60_000;

// One account, one transaction at a time: a second one built before the first lands would reuse its sequence number.
const lanes = new Map<string, Promise<unknown>>();
function inLane<T>(address: string, work: () => Promise<T>): Promise<T> {
  const turn = (lanes.get(address) ?? Promise.resolve()).then(work);
  lanes.set(
    address,
    turn.catch(() => {}),
  );
  return turn;
}
// The newest ledger this page has seen through each RPC address: in an answer it took, or as the ledger one of
// its own calls landed in. A node behind it has not seen what the page has already shown.
const tips = new Map<string, number>();

export type ChainIo = {
  fetch?: (
    url: string,
    init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal },
  ) => Promise<Response>;
  /** cancel: the wait is called off, and its timer is dropped. */
  wait?: (ms: number, cancel?: AbortSignal) => Promise<void>;
  /** This device's clock, in milliseconds. It only measures how long a call has waited. */
  now?: () => number;
  /** A signal that ends one request after so many milliseconds. */
  timeout?: (ms: number) => AbortSignal;
};

/**
 * The frozen contract through one Stellar RPC. No answer is never a refusal: only the contract's codes 301 to 307
 * are. A call that was handed to the network and whose result is not known answers silent with its hash, and the
 * caller reads the waybill before it sends anything again.
 */
export function waybillChain(
  rpcUrl: string,
  contract: string = WAYBILL_PIN.contract,
  io: ChainIo = {},
): Chain {
  const post = io.fetch ?? ((url, init) => fetch(url, init));
  const wait =
    io.wait ??
    ((ms, cancel) =>
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, ms);
        cancel?.addEventListener("abort", () => clearTimeout(timer));
      }));
  const now = io.now ?? Date.now;
  const timeout = io.timeout ?? ((ms) => AbortSignal.timeout(ms));
  const place = new Address(contract).toScAddress();
  const dataKey = (key: xdr.ScVal) =>
    xdr.LedgerKey.contractData(
      new xdr.LedgerKeyContractData({
        contract: place,
        key,
        durability: xdr.ContractDataDurability.persistent,
      }),
    ).toXdr("base64");
  const instance = dataKey(xdr.ScVal.scvLedgerKeyContractInstance());
  const waybillKey = (id: string) =>
    dataKey(xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Waybill"), xdr.ScVal.scvBytes(rawDigest(id))]));

  /** One JSON-RPC request. A node that says it is busy is asked again for four seconds. by: when to give up, on now(). */
  async function call(method: string, params?: unknown, by = Number.POSITIVE_INFINITY): Promise<Json> {
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method, params });
    for (let tries = 0; ; tries++) {
      const left = Math.min(PATIENCE, by - now());
      if (left <= 0) throw new Silence("timeout");
      const { status, reply } = await post(rpcUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
        signal: timeout(left),
      })
        .then(async (response) => ({
          status: response.status,
          reply: response.status === 200 ? ((await response.json()) as Reply | null) : null,
        }))
        .catch((error: { name?: unknown } | null) => {
          throw new Silence(
            error?.name === "TimeoutError" || error?.name === "AbortError" ? "timeout" : "down",
          );
        });
      if (reply?.result && typeof reply.result === "object") return reply.result as Json;
      if (status !== 429 && reply?.error?.code !== -32004) throw new Silence("down");
      if (tries >= 8) throw new Silence("busy");
      await wait(500);
    }
  }
  /** The same, from a node that is not behind anything this page has read or sent. Each answer taken moves that mark. */
  async function current(method: string, params?: unknown): Promise<Json> {
    for (let tries = 0; ; tries++) {
      const result = await call(method, params);
      const ledger = whole(result.latestLedger);
      if (ledger >= (tips.get(rpcUrl) ?? 0)) {
        tips.set(rpcUrl, ledger);
        return result;
      }
      if (tries >= 20) throw new Silence("busy");
      await wait(250);
    }
  }
  // getHealth and not getLatestLedger, which answers with the whole ledger: up to 1.2 MB.
  async function clock() {
    const health = await current("getHealth");
    return { ledger: whole(health.latestLedger), at: whole(health.latestLedgerCloseTime), health };
  }
  /** The payer's sequence number. checked: the same request reads the contract's own entry, which must be the pinned one. */
  async function sequenceOf(address: string, checked = false, empty: Empty = "funds") {
    const key = xdr.LedgerKey.account(
      new xdr.LedgerKeyAccount({ accountId: Keypair.fromPublicKey(address).xdrAccountId() }),
    ).toXdr("base64");
    const result = await current("getLedgerEntries", { keys: checked ? [key, instance] : [key] });
    const read = (wanted: string) => {
      const entry = list(result.entries).find((each) => each.key === wanted);
      return entry && xdr.LedgerEntryData.fromXdr(text(entry.xdr), "base64");
    };
    // No money goes to other code or other settings than the pin's.
    if (checked && !pinned(read(instance))) throw stop("other");
    const data = read(key);
    // Stellar holds no such account, so it cannot pay for anything.
    if (!data) throw stop(empty);
    if (data.type !== "account") throw Error("Malformed RPC answer");
    return String(data.account.seqNum);
  }

  function callOf(act: Act) {
    const args =
      act.kind === "open"
        ? { terms: termsArg(act.terms) }
        : act.kind === "prove"
          ? {
              id: rawDigest(act.id),
              record: { root: rawDigest(act.root), signature: unhex(act.signature, 64) },
              cold: act.cold,
              binding: rawDigest(act.binding),
              proof: {
                a: unhex(act.proof.slice(0, 128), 64),
                b: unhex(act.proof.slice(128, 384), 128),
                c: unhex(act.proof.slice(384), 64),
              },
            }
          : { id: rawDigest(act.id) };
    return new xdr.InvokeContractArgs({
      contractAddress: place,
      functionName: act.kind,
      args: waybillABI.funcArgsToScVals(act.kind, args),
    });
  }
  /**
   * What the frozen contract asks a company to permit: the call itself and, for an open, the one transfer that
   * locks the whole amount. pickup, deliver and refund ask for nothing inside the call, and prove for nothing.
   */
  function permitted(act: Act, target: xdr.InvokeContractArgs) {
    const call = (to: xdr.InvokeContractArgs, inside: xdr.SorobanAuthorizedInvocation[] = []) =>
      new xdr.SorobanAuthorizedInvocation({
        function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(to),
        subInvocations: inside,
      });
    if (act.kind !== "open") return call(target).toXdr("base64");
    const { sponsor, pickup_fee, delivery_fee, bonus } = act.terms;
    const lock = new xdr.InvokeContractArgs({
      contractAddress: new Address(WAYBILL_PIN.asset).toScAddress(),
      functionName: "transfer",
      args: [
        new Address(sponsor).toScVal(),
        new Address(contract).toScVal(),
        nativeToScVal(pickup_fee + delivery_fee + bonus, { type: "i128" }),
      ],
    });
    return call(target, [call(lock)]).toXdr("base64");
  }
  const invoke = (target: xdr.InvokeContractArgs, auth: xdr.SorobanAuthorizationEntry[] = []) =>
    Operation.invokeHostFunction({
      func: xdr.HostFunction.hostFunctionTypeInvokeContract(target),
      auth,
    });
  /** fee is the bid for each operation. A contract call adds its resource fee from its limits. */
  function envelope(
    source: string,
    sequence: string,
    deadline: number,
    operations: xdr.Operation[],
    fee: bigint,
    limits?: string,
  ) {
    const builder = new TransactionBuilder(new Account(source, sequence), {
      fee: String(fee),
      networkPassphrase: PASSPHRASE,
      timebounds: { minTime: 0, maxTime: deadline },
    });
    for (const operation of operations) builder.addOperation(operation);
    if (limits !== undefined) builder.setSorobanData(limits);
    return builder.build();
  }

  /** Ask the network what the call would do. Sends nothing. A node behind what this page has seen is not believed. */
  async function simulate(tx: Transaction, enforce = false) {
    const result = await current("simulateTransaction", {
      transaction: tx.toXDR(),
      authMode: enforce ? "enforce" : undefined,
      useUpgradedAuth: true,
    });
    if (result.error !== undefined) throw new Stop(simulated(String(result.error)));
    // An archived entry would have to be paid back in first. Not built: nothing is sent.
    if (result.restorePreamble !== undefined) throw stop("other");
    const [returned, ...more] = list(result.results);
    if (!returned || more.length) throw Error("Malformed RPC answer");
    return {
      auth: list(returned.auth).map((entry) =>
        xdr.SorobanAuthorizationEntry.fromXdr(text(entry as unknown), "base64"),
      ),
      limits: text(result.transactionData),
      ledger: whole(result.latestLedger),
    };
  }
  /** A company's own signer gave the whole entry back. It is still the one that was asked for, or it is not used. */
  function handedBack(given: string, address: string, asked: string, until: number) {
    const entry = xdr.SorobanAuthorizationEntry.fromXdr(given, "base64");
    const c = entry.credentials;
    // The number that keeps an entry from being used twice may be another one: a half from another device has its own.
    if (
      c.type !== "sorobanCredentialsAddressV2" ||
      signerOf(entry) !== address ||
      entry.rootInvocation.toXdr("base64") !== asked ||
      c.addressV2.signature.type === "scvVoid" ||
      c.addressV2.signatureExpirationLedger <= until - EXPIRY ||
      c.addressV2.signatureExpirationLedger > until
    )
      throw stop("signature");
    return entry;
  }
  /**
   * Each company named by the call signs its own permission. The payer's is covered by the transaction it signs.
   * The entries come from the node, so all of them are compared with the call this file built before any key is
   * asked: the same call with the same parts inside, one entry an address, and no address but the signers'.
   * asked: what the contract asks for, as permitted() gives it. until: the last ledger a signature is good for.
   * source: the account that signs the transaction. Where it is not the payer itself it is no company of the call,
   * so a permission that its signature would cover is refused.
   */
  async function permit(
    entries: xdr.SorobanAuthorizationEntry[],
    asked: string,
    payer: Signer,
    signers: Signer[],
    until: number,
    source: string,
  ) {
    const all = [payer, ...signers];
    let names: (string | null)[];
    try {
      names = entries.map((entry) =>
        entry.credentials.type === "sorobanCredentialsSourceAccount" ? source : signerOf(entry),
      );
    } catch {
      throw stop("signature");
    }
    const ours = entries.every(
      (entry, n) =>
        entry.rootInvocation.toXdr("base64") === asked &&
        all.some((each) => each.address === names[n]) &&
        names.indexOf(names[n]!) === n,
    );
    if (!ours) throw stop("signature");
    const signed: xdr.SorobanAuthorizationEntry[] = [];
    for (const [n, entry] of entries.entries()) {
      const signer = all.find((each) => each.address === names[n])!;
      if (entry.credentials.type === "sorobanCredentialsSourceAccount") signed.push(entry);
      else
        try {
          signed.push(
            signer.entry
              ? handedBack(
                  await walletSaid(signer.entry(entry.toXdr("base64"), until)),
                  signer.address,
                  asked,
                  until,
                )
              : await authorizeEntry(
                  entry,
                  async (preimage) => {
                    return unbase64(await walletSaid(signer.authorize(preimage.toXdr("base64"))));
                  },
                  until,
                  PASSPHRASE,
                ),
          );
        } catch (error) {
          // A signature that is missing, malformed or from another key.
          throw error instanceof Stop ? error : stop("signature");
        }
    }
    return signed;
  }
  /**
   * A wallet's answer. A wallet that says no is a closed wallet. So is one that says nothing for as long as the
   * transaction could land: some never answer once their window is closed, and the payer's next call waits here.
   */
  async function walletSaid(answer: Promise<string>) {
    const over = new AbortController();
    const closed = () => {
      throw stop("wallet");
    };
    try {
      return await Promise.race([answer.catch(closed), wait(VALID * 1000, over.signal).then(closed)]);
    } finally {
      over.abort();
    }
  }
  function capped(limits: string, cap: bigint) {
    let resources: bigint;
    try {
      resources = xdr.SorobanTransactionData.fromXdr(limits, "base64").resourceFee;
    } catch {
      throw stop("other");
    }
    if (resources < 0n || resources + INCLUSION > cap) throw stop("other");
  }
  /** The payer's wallet signs. What comes back must be this transaction, signed by the account it is from. */
  async function signedBy(payer: Signer, tx: Transaction) {
    const said = await walletSaid(payer.transaction(tx.toXDR()));
    try {
      const signed = TransactionBuilder.fromXDR(said, PASSPHRASE);
      const key = Keypair.fromPublicKey(tx.source);
      if (
        signed instanceof Transaction &&
        hex(signed.hash()) === hex(tx.hash()) &&
        signed.signatures.some((each) => key.verify(tx.hash(), each.signature))
      )
        return signed;
    } catch {}
    throw stop("signature");
  }
  /**
   * Hand a signed transaction to the network and wait for the ledger's word. From here on the hash is known, and
   * every answer that is not certain carries it. The transaction is offered again only after a node said it had
   * no room for it. It is never built or signed twice. record: the call is a lie that is meant to fail, and
   * only the contract's own 307 is its success.
   */
  async function land(tx: Transaction, record = false, empty: Empty = "funds"): Promise<Answer<Landed>> {
    const id = hex(tx.hash());
    const lost = (why: Quiet["why"]): Quiet => ({ kind: "silent", why, hash: id });
    const offerBy = now() + MINUTE;
    try {
      for (let tries = 0; ; tries++) {
        const { status, errorResultXdr } = await call(
          "sendTransaction",
          { transaction: tx.toXDR() },
          offerBy,
        );
        if (status === "ERROR") return turnedAway(errorResultXdr, empty);
        if (status === "PENDING" || status === "DUPLICATE") break;
        if (status !== "TRY_AGAIN_LATER") return lost("down");
        if (tries >= 10 || now() >= offerBy) return lost("busy");
        await wait(1000);
      }
    } catch (error) {
      return lost(quiet(error));
    }
    // One minute on this device's clock, however slowly the node answers. The payer's next call waits behind
    // this one, and a Testnet ledger closes about every five seconds.
    const until = now() + MINUTE;
    for (;;) {
      await wait(500);
      if (now() >= until) return lost("timeout");
      try {
        const found = await call("getTransaction", { hash: id }, until);
        if (found.status !== "SUCCESS" && found.status !== "FAILED") continue;
        const landed = { hash: id, ledger: whole(found.ledger), at: whole(found.createdAt) };
        tips.set(rpcUrl, Math.max(tips.get(rpcUrl) ?? 0, landed.ledger));
        const ok = { kind: "ok", value: landed } as const;
        if (!record) return found.status === "SUCCESS" ? ok : failedOnLedger(found);
        // A recorded refusal is a transaction the contract itself failed with 307. One it accepted, or one that
        // failed for another reason, shows no refused lie.
        if (found.status === "SUCCESS") return fail("other");
        const why = failedOnLedger(found);
        return why.kind === "refused" && why.code === 307 ? ok : why;
      } catch {}
    }
  }
  /** limits: resources taken from an earlier ask. Without them the call is asked first, and nothing refused is sent. */
  async function submit(
    act: Act,
    by: { payer: Signer; signers: Signer[]; limits?: string },
    record = false,
  ): Promise<Answer<Landed>> {
    const empty = by.payer.feePayer ? "fee" : "funds";
    let source = by.payer.address;
    if (by.payer.feePayer)
      try {
        source = await by.payer.feePayer();
      } catch {
        return fail("fee");
      }
    let target: xdr.InvokeContractArgs;
    let asked: string;
    try {
      if (!StrKey.isValidEd25519PublicKey(source)) throw Error("Invalid payer");
      // An account that only pays fees must not be able to permit anything in the call.
      if (by.payer.feePayer && [by.payer, ...by.signers].some((each) => each.address === source))
        throw Error("A company in the call pays its fees as another");
      target = callOf(act);
      asked = permitted(act, target);
    } catch {
      return fail("other");
    }
    return inLane(source, async () => {
      let tx: Transaction;
      try {
        const [sequence, { at, ledger }] = await Promise.all([
          sequenceOf(source, act.kind === "open", empty),
          clock(),
        ]);
        const draft = (auth: xdr.SorobanAuthorizationEntry[], limits?: string) =>
          envelope(source, sequence, at + VALID, [invoke(target, auth)], INCLUSION, limits);
        let auth: xdr.SorobanAuthorizationEntry[] = [];
        let limits = by.limits;
        if (limits === undefined) {
          const recorded = await simulate(draft([]));
          // The expiry is counted from the clock read above, not from this answer. A node whose two answers
          // are that far apart is not believed.
          if (recorded.ledger > ledger + EXPIRY) throw stop("signature");
          auth = await permit(recorded.auth, asked, by.payer, by.signers, ledger + EXPIRY, source);
          // Checking a signature costs resources the first answer did not count.
          limits = auth.some(signerOf) ? (await simulate(draft(auth), true)).limits : recorded.limits;
        }
        capped(limits, act.kind === "open" ? OPEN_CAP : CALL_CAP);
        tx = await signedBy(by.payer, draft(auth, limits));
      } catch (error) {
        return unsent(error);
      }
      return land(tx, record, empty);
    });
  }

  return {
    time: () => answer(async () => (({ ledger, at }) => ({ ledger, at }))(await clock())),
    async read(ids) {
      let keys: string[];
      try {
        keys = ids.map(waybillKey);
      } catch {
        return fail("other");
      }
      if (!keys.length) return { kind: "ok", value: [] };
      return answer(async () => {
        const wanted = [...new Set(keys)];
        const found = new Map<string, xdr.LedgerEntryData>();
        const parts: string[][] = [];
        // The RPC takes 200 keys a request. Each request also carries the contract's own entry.
        for (let n = 0; n < wanted.length; n += 199) parts.push(wanted.slice(n, n + 199));
        await Promise.all(
          parts.map(async (part) => {
            const result = await current("getLedgerEntries", { keys: [instance, ...part] });
            const here = new Map(
              list(result.entries).map((entry) => [
                text(entry.key),
                xdr.LedgerEntryData.fromXdr(text(entry.xdr), "base64"),
              ]),
            );
            if (!pinned(here.get(instance))) throw stop("other");
            for (const [key, data] of here) found.set(key, data);
          }),
        );
        return keys.map((key, n) => {
          const data = found.get(key);
          return data ? waybillOf(ids[n]!, data) : null;
        });
      });
    },
    async ask(act) {
      let target: xdr.InvokeContractArgs;
      try {
        target = callOf(act);
      } catch {
        return fail("other");
      }
      return answer(async () => {
        const { limits } = await simulate(envelope(NOBODY, "0", 0, [invoke(target)], INCLUSION));
        return { limits };
      });
    },
    // Only a proof is sent on limits taken earlier: nobody has to sign for it. Every other call is asked again.
    send: (act, by) => submit(act, { ...by, limits: act.kind === "prove" ? by.limits : undefined }),
    async half(act, signer) {
      if (act.kind !== "pickup") return fail("other");
      let target: xdr.InvokeContractArgs;
      try {
        target = callOf(act);
      } catch {
        return fail("other");
      }
      return answer(async () => {
        const { ledger } = await clock();
        const until = ledger + EXPIRY;
        const recorded = await simulate(envelope(NOBODY, "0", 0, [invoke(target)], INCLUSION));
        if (recorded.ledger > until) throw stop("signature");
        const own = recorded.auth.filter((entry) => {
          try {
            return signerOf(entry) === signer.address;
          } catch {
            return false;
          }
        });
        const asked = permitted(act, target);
        const [signed] = own.length === 1 ? await permit(own, asked, signer, [], until, NOBODY) : [];
        const entry = signed?.toXdr("base64") ?? "";
        // Only an entry that names its signer can be handed on. The other company's page reads it in the same way.
        if (!readHalf(entry, contract)) throw stop("signature");
        return { entry, until };
      });
    },
    // The call is sent as it is, with no permission but the payer's own transaction. Only a proof needs no more.
    // ok means the ledger holds a transaction that the contract failed with 307. A failure for another reason
    // answers with that reason. failed with "other" can also mean the contract accepted the proof: read the waybill.
    async recordRefusal(act, by) {
      if (act.kind !== "prove") return fail("other");
      return submit(act, { payer: by.payer, signers: [], limits: by.limits }, true);
    },
    async opened(sponsor) {
      if (!StrKey.isValidEd25519PublicKey(sponsor) && !StrKey.isValidContract(sponsor))
        return fail("other");
      const name = xdr.ScVal.scvSymbol("opened").toXdr("base64");
      const who = new Address(sponsor).toScVal().toXdr("base64");
      const filters = [{ type: "contract", contractIds: [contract], topics: [[name, "*", who, "*"]] }];
      return answer(async () => {
        const { ledger: latest, health } = await clock();
        // The window moves on while we ask, so start a little inside it.
        const starts: number[] = [];
        for (let from = Math.min(whole(health.oldestLedger) + 20, latest); from <= latest; from += SPAN)
          starts.push(from);
        const ranges = await Promise.all(
          starts.map(async (from) => {
            const last = Math.min(from + SPAN - 1, latest);
            const ids: string[] = [];
            let cursor: string | undefined;
            try {
              // A page can be empty and still not be the end, and a full page can stop inside a ledger.
              // A range is read only when its cursor has passed its last ledger.
              for (let pages = 0; pages < 100; pages++) {
                const page = await call("getEvents", {
                  ...(cursor ? {} : { startLedger: from, endLedger: last + 1 }),
                  filters,
                  pagination: cursor ? { limit: PAGE, cursor } : { limit: PAGE },
                });
                const events = list(page.events);
                for (const event of events) {
                  const topic = Array.isArray(event.topic) ? (event.topic as unknown[]) : [];
                  const mine =
                    event.type === "contract" &&
                    event.contractId === contract &&
                    event.inSuccessfulContractCall !== false &&
                    whole(event.ledger) <= last &&
                    topic.length === 4 &&
                    topic[0] === name &&
                    topic[2] === who;
                  if (!mine) continue;
                  const id = xdr.ScVal.fromXdr(text(topic[1]), "base64");
                  if (id.type === "scvBytes" && id.bytes.value.length === 32)
                    ids.push(hex(id.bytes.value));
                }
                const next = text(page.cursor);
                const reached = Number(BigInt(next.split("-")[0]!) >> 32n);
                if (reached > last || (reached === last && events.length < PAGE))
                  return { ids, read: true, why: null };
                if (next === cursor) break;
                cursor = next;
              }
              return { ids, read: false, why: null };
            } catch (error) {
              return { ids, read: false, why: quiet(error) };
            }
          }),
        );
        const silent = ranges.every((range) => range.why !== null) && ranges[0]?.why;
        if (silent) throw new Silence(silent);
        return {
          ids: [...new Set(ranges.flatMap((range) => range.ids))],
          complete: ranges.every((range) => range.read),
        };
      });
    },
    createAccounts(payer, addresses, each) {
      const valid =
        StrKey.isValidEd25519PublicKey(payer.address) &&
        addresses.length >= 1 &&
        addresses.length <= 100 &&
        addresses.every((address) => StrKey.isValidEd25519PublicKey(address)) &&
        each > 0n;
      if (!valid) return Promise.resolve(fail("other"));
      const startingBalance = `${each / XLM}.${String(each % XLM).padStart(7, "0")}`;
      return inLane(payer.address, async () => {
        let tx: Transaction;
        try {
          const [sequence, { at }] = await Promise.all([sequenceOf(payer.address), clock()]);
          const operations = addresses.map((destination) =>
            Operation.createAccount({ destination, startingBalance }),
          );
          tx = await signedBy(
            payer,
            envelope(payer.address, sequence, at + VALID, operations, ACCOUNT_FEE),
          );
        } catch (error) {
          return unsent(error);
        }
        return land(tx);
      });
    },
  };
}
