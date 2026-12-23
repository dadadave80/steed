import { randomBytes } from "node:crypto";
import { NATIVE } from "@steed/chain";
import { digest } from "@steed/engine";
import {
  Address,
  hash,
  Keypair,
  rpc,
  SorobanDataBuilder,
  StrKey,
  Transaction,
  xdr,
} from "@stellar/stellar-sdk";
import type { Journal, JournalStore } from "../src/files";
import { accountKey, codeKey, instanceKey, storageKey } from "../src/health";
import type { ProvisionRpc } from "../src/provision";
import { PASSPHRASE } from "../src/release";

function memoryStore(): JournalStore {
  let value: Journal | undefined;
  return {
    get: () => structuredClone(value),
    save: (next) => {
      value = structuredClone(next);
    },
    publish: () => {},
  };
}

/** No RPC server or network transport is created. The ledger replays SDK XDR in memory. */
export function fixture(store = memoryStore()) {
  const state = {
    passphrase: String(PASSPHRASE),
    protocolVersion: 30 as number | string,
    ledger: 450000,
    closeTime: 1893000000,
    sequence: 500n,
    sponsor: "",
    networkReads: 0,
    ledgerReads: 0,
    seedCalls: 0,
    faucetCalls: 0,
    failFaucet: false,
    fault: "",
    premium: 1000,
    readFailure: "",
  };
  const entries = new Map<string, rpc.Api.LedgerEntryResult>();
  const sent: Transaction[] = [];
  const failed = new Set<string>();
  function put(key: xdr.LedgerKey, val: xdr.LedgerEntryData) {
    entries.set(key.toXdr("hex"), {
      key,
      val,
      liveUntilLedgerSeq: key.type === "account" ? undefined : 550000,
    });
  }
  function account(address: string, xlm: number) {
    put(
      accountKey(address),
      xdr.LedgerEntryData.account(
        new xdr.AccountEntry({
          accountId: Keypair.fromPublicKey(address).xdrAccountId(),
          balance: BigInt(xlm) * 10_000_000n,
          seqNum: state.sequence,
          numSubEntries: 0,
          flags: 0,
          homeDomain: "",
          inflationDest: null,
          thresholds: Buffer.from([1, 0, 0, 0]),
          signers: [],
          ext: xdr.AccountEntryExt.v0(),
        }),
      ),
    );
  }
  function deploy(address: string, executable: xdr.ContractExecutable, value?: xdr.ScVal, core = false) {
    const key = instanceKey(address);
    if (key.type !== "contractData") throw Error("Bad contract key");
    put(
      key,
      xdr.LedgerEntryData.contractData(
        new xdr.ContractDataEntry({
          ext: xdr.ExtensionPoint.v0(),
          contract: key.contractData.contract,
          key: key.contractData.key,
          durability: xdr.ContractDataDurability.persistent,
          val: xdr.ScVal.scvContractInstance(
            new xdr.ScContractInstance({
              executable,
              storage: value ? [new xdr.ScMapEntry({ key: storageKey(core), val: value })] : null,
            }),
          ),
        }),
      ),
    );
  }
  deploy(NATIVE, xdr.ContractExecutable.contractExecutableStellarAsset());
  function execute(func: xdr.HostFunction, commit = false) {
    const auth: xdr.SorobanAuthorizationEntry[] = [];
    if (func.type === "hostFunctionTypeUploadContractWasm") {
      const code = func.wasm;
      const sha = hash(code);
      if (commit)
        put(
          codeKey(digest(code)),
          xdr.LedgerEntryData.contractCode(
            new xdr.ContractCodeEntry({ ext: xdr.ContractCodeEntryExt.v0(), hash: sha, code }),
          ),
        );
      return { auth, retval: xdr.ScVal.scvBytes(sha) };
    }
    if (func.type !== "hostFunctionTypeCreateContractV2") throw Error("Unexpected function");
    const arg = func.createContractV2;
    if (arg.constructorArgs.length !== 1 || arg.executable.type !== "contractExecutableWasm")
      throw Error("Bad create");
    const pre = xdr.HashIdPreimage.envelopeTypeContractId(
      new xdr.HashIdPreimageContractId({
        networkId: hash(Buffer.from(PASSPHRASE)),
        contractIdPreimage: arg.contractIdPreimage,
      }),
    );
    const address = StrKey.encodeContract(hash(pre.toXdr()));
    const creator =
      xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeCreateContractV2HostFn(arg);
    const nested = new xdr.SorobanAuthorizedInvocation({ function: creator, subInvocations: [] });
    auth.push(
      new xdr.SorobanAuthorizationEntry({
        credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
        rootInvocation: new xdr.SorobanAuthorizedInvocation({
          function: creator,
          subInvocations: state.fault === "nested" ? [nested] : [],
        }),
      }),
    );
    const core =
      Buffer.from(arg.executable.wasmHash.toBytes()).toString("hex") === digest(artifacts.core);
    if (commit) deploy(address, arg.executable, arg.constructorArgs[0], core);
    return { auth, retval: Address.fromString(address).toScVal() };
  }

  const artifacts = { core: Buffer.from("synthetic-core"), verifier: Buffer.from("synthetic-verifier") };
  const server: ProvisionRpc = {
    getNetwork: async () => {
      state.networkReads++;
      if (state.readFailure) throw Error(state.readFailure);
      return {
        passphrase: state.passphrase,
        protocolVersion: state.protocolVersion,
      } as rpc.Api.GetNetworkResponse;
    },
    getLatestLedger: async () =>
      ({
        sequence: state.ledger,
        closeTime: String(state.closeTime),
      }) as rpc.Api.GetLatestLedgerResponse,
    getLedgerEntries: async (...keys) => {
      state.ledgerReads++;
      return {
        latestLedger: state.ledger,
        entries: keys.flatMap((k) => entries.get(k.toXdr("hex")) ?? []),
      };
    },
    getTransaction: async (txHash) =>
      ({
        status: failed.has(txHash)
          ? rpc.Api.GetTransactionStatus.FAILED
          : rpc.Api.GetTransactionStatus.NOT_FOUND,
        txHash,
        latestLedger: state.ledger,
        latestLedgerCloseTime: String(state.closeTime),
      }) as unknown as rpc.Api.GetTransactionResponse,
    simulateTransaction: async (tx) => {
      if (!(tx instanceof Transaction)) throw Error("Unexpected fee bump");
      const op = tx.operations[0];
      if (op?.type !== "invokeHostFunction" || tx.signatures.length) throw Error("Bad simulation");
      const result = execute(op.func);
      if (state.fault === "invalid-output") result.retval = xdr.ScVal.scvVoid();
      return {
        _parsed: true,
        id: "fixture",
        latestLedger: state.ledger,
        events: [],
        result,
        transactionData: new SorobanDataBuilder().setResourceFee(state.premium),
        minResourceFee: String(state.premium),
      };
    },
    sendTransaction: async (tx) => {
      if (!(tx instanceof Transaction)) throw Error("Unexpected fee bump");
      const hash = Buffer.from(tx.hash()).toString("hex");
      const intent = store.get()?.pending;
      const signature = tx.signatures[0]?.signature.toBytes();
      if (
        intent?.hash !== hash ||
        tx.timeBounds?.maxTime !== String(intent.deadline) ||
        tx.networkPassphrase !== PASSPHRASE ||
        tx.source !== state.sponsor ||
        !signature ||
        !Keypair.fromPublicKey(state.sponsor).verify(tx.hash(), signature) ||
        BigInt(tx.sequence) !== state.sequence + 1n
      )
        throw Error("Unexpected submission");
      sent.push(tx);
      if (state.fault === "before") throw Error("lost request");
      state.ledger++;
      state.closeTime += 5;
      state.sequence++;
      if (state.fault === "fail") failed.add(hash);
      else
        for (const op of tx.operations) {
          if (op.type === "createAccount") account(op.destination, Number(op.startingBalance));
          else if (op.type === "invokeHostFunction") execute(op.func, true);
          else throw Error("Unexpected call");
        }
      account(state.sponsor, 9000);
      if (state.fault === "after") throw Error("lost reply");
      return {
        hash,
        status: "PENDING",
        latestLedger: state.ledger,
        latestLedgerCloseTime: state.closeTime,
      };
    },
  };
  const options = {
    confirm: true,
    artifacts,
    server,
    store,
    createSeed: () => {
      state.seedCalls++;
      return randomBytes(32);
    },
    friendbot: async (sponsor: string) => {
      if (!store.get()?.faucet) throw Error("No saved faucet intent");
      state.faucetCalls++;
      state.sponsor = sponsor;
      if (state.failFaucet) throw Error("Lost response");
      account(sponsor, 10000);
    },
    sleep: async () => {},
  };
  return { options, server, state, sent, entries, store, deploy, account };
}
