// SPDX-License-Identifier: GPL-3.0-only
import {
  Account,
  Address,
  BASE_FEE,
  Contract,
  type Keypair,
  Operation,
  rpc,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import { check, ProvisionError } from "../errors";
import { rpcInteger } from "../health";
import { PASSPHRASE } from "../release";
import {
  type Admission,
  type Artifact,
  type Artifacts,
  asAddress,
  asHash,
  type Gateway,
} from "./artifacts";

export type Change =
  | { step: "roles" | "deploy" }
  | { step: "upload"; build: Artifact }
  | { step: "propose" | "execute" | "cancel"; target: Admission; revision: number };
export type RecordHash = { intent: string; hash: string; deadline: number };
export const intent = (action: Change) =>
  action.step === "upload"
    ? "upload-" + action.build
    : "target" in action
      ? [action.step, action.target, action.revision].join("-")
      : action.step;

export function role(action: Change) {
  if (action.step === "execute") return "approver";
  if (action.step === "propose" || action.step === "cancel") return "proposer";
  return "sponsor";
}
const unit = 10_000_000n;
type Prepare = {
  spec: Gateway;
  files: Artifacts;
  action: Change;
  payer: Keypair;
  account: xdr.AccountEntry;
  checkpoint: number;
  now: number;
  version: number;
  server: Pick<rpc.Server, "simulateTransaction">;
};
function verifyAuth(op: xdr.HostFunction, auth: xdr.SorobanAuthorizationEntry[]) {
  if (op.type === "hostFunctionTypeUploadContractWasm") return check(auth.length === 0, "MISMATCH");
  const fn =
    op.type === "hostFunctionTypeCreateContractV2"
      ? xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeCreateContractV2HostFn(
          op.createContractV2,
        )
      : op.type === "hostFunctionTypeInvokeContract"
        ? xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(op.invokeContract)
        : null;
  const entry = auth[0];
  check(
    fn &&
      auth.length === 1 &&
      entry &&
      entry.credentials.type === "sorobanCredentialsSourceAccount" &&
      !entry.rootInvocation.subInvocations.length &&
      entry.rootInvocation.function.equals(fn),
    "MISMATCH",
  );
}
export async function prepareGateway({
  spec,
  files,
  action,
  payer,
  account,
  checkpoint,
  now,
  version,
  server,
}: Prepare) {
  const who = spec.owners[role(action)];
  check(payer.publicKey() === who && account.accountId.equals(payer.xdrAccountId()), "CONFIG");
  const deadline = now + 100;
  const source = new Account(who, account.seqNum.toString());
  const builder = new TransactionBuilder(source, {
    fee: BASE_FEE,
    networkPassphrase: PASSPHRASE,
    timebounds: { minTime: 0, maxTime: deadline },
  });
  let expected: xdr.ScVal | undefined;
  let grant = 0n;
  if (action.step === "roles") {
    for (const address of [spec.owners.proposer, spec.owners.approver]) {
      builder.addOperation(Operation.createAccount({ destination: address, startingBalance: "5" }));
      grant += 5n * unit;
    }
  } else if (action.step === "upload") {
    builder.addOperation(Operation.uploadContractWasm({ wasm: files[action.build] }));
    expected = asHash(spec.hashes[action.build]);
  } else if (action.step === "deploy") {
    builder.addOperation(
      Operation.createCustomContract({
        address: Address.fromString(who),
        wasmHash: Buffer.from(spec.hashes.gateway, "hex"),
        salt: spec.salt,
        constructorArgs: spec.args,
      }),
    );
    expected = asAddress(spec.address);
  } else if ("target" in action) {
    const args: xdr.ScVal[] = [asHash(spec.hashes[action.target])];
    if (action.step !== "propose") args.push(xdr.ScVal.scvU32(action.revision));
    builder.addOperation(new Contract(spec.address).call(action.step, ...args));
    if (action.step === "cancel") expected = xdr.ScVal.scvVoid();
    if (action.step === "execute") expected = xdr.ScVal.scvU32(version + 1);
  }
  const raw = builder.build();
  let tx = raw;
  const maxFee =
    action.step === "deploy"
      ? 10n * unit
      : action.step === "roles"
        ? 1000n
        : role(action) === "sponsor"
          ? 5n * unit
          : unit;
  if (action.step !== "roles") {
    const sim = await server.simulateTransaction(raw);
    check(
      rpc.Api.isSimulationSuccess(sim) &&
        !rpc.Api.isSimulationRestore(sim) &&
        sim.latestLedger >= checkpoint &&
        sim.result,
      "MISMATCH",
    );
    const { auth, retval } = sim.result;
    if (action.step === "propose") {
      check(
        retval.type === "scvU64" && retval.u64 >= BigInt(now + 60) && retval.u64 < BigInt(deadline + 60),
        "MISMATCH",
      );
    } else check(expected && retval.equals(expected), "MISMATCH");
    check(/^\d+$/.test(sim.minResourceFee) && BigInt(sim.minResourceFee) <= maxFee, "QUOTA");
    const initial = raw.operations[0];
    check(initial?.type === "invokeHostFunction", "MISMATCH");
    verifyAuth(initial.func, auth);
    tx = rpc.assembleTransaction(raw, sim).build();
    const assembled = tx.operations[0];
    check(
      tx.operations.length === 1 &&
        assembled?.type === "invokeHostFunction" &&
        !assembled.source &&
        assembled.func.equals(initial.func) &&
        (assembled.auth ?? []).length === auth.length &&
        auth.every((a, i) => a.equals(assembled.auth![i]!)),
      "MISMATCH",
    );
  }
  check(
    tx.source === who &&
      tx.sequence === raw.sequence &&
      tx.networkPassphrase === PASSPHRASE &&
      tx.timeBounds?.minTime === "0" &&
      tx.timeBounds.maxTime === String(deadline) &&
      !tx.signatures.length &&
      tx.memo.type === "none",
    "MISMATCH",
  );
  const fee = BigInt(tx.fee);
  check(fee >= BigInt(BASE_FEE) && fee <= maxFee && account.balance >= grant + 2n * unit + fee, "QUOTA");
  tx.sign(payer);
  const record: RecordHash = {
    intent: intent(action),
    hash: Buffer.from(tx.hash()).toString("hex"),
    deadline,
  };
  return { tx, record };
}

/** A missing reply is never permission to sign or send a replacement. */
export async function resolveGateway(
  record: RecordHash,
  server: Pick<rpc.Server, "getTransaction">,
  sleep: () => Promise<void> = () => Bun.sleep(1700),
  checks = 20,
) {
  for (let attempt = 0; attempt < checks; attempt++) {
    if (attempt) await sleep();
    const res = await server.getTransaction(record.hash);
    if (res.txHash) check(res.txHash === record.hash, "MISMATCH");
    if (res.status === rpc.Api.GetTransactionStatus.SUCCESS) {
      check(
        res.txHash === record.hash && !res.feeBump && res.resultXdr.result.type === "txSuccess",
        "MISMATCH",
      );
      return {
        ledger: rpcInteger(res.ledger),
        at: rpcInteger(res.createdAt),
        hash: record.hash,
        intent: record.intent,
      };
    }
    if (res.status === rpc.Api.GetTransactionStatus.FAILED)
      throw new ProvisionError("FAILED", record.hash);
    if (rpcInteger(res.latestLedgerCloseTime) > record.deadline) {
      if (rpcInteger(res.oldestLedgerCloseTime) <= record.deadline - 100)
        throw new ProvisionError("DROPPED", record.hash);
      break;
    }
  }
  throw new ProvisionError("PENDING", record.hash);
}
