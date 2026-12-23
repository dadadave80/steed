import {
  Account,
  Address,
  BASE_FEE,
  Operation,
  rpc,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import { check } from "./errors";
import type { Step, snapshot } from "./health";
import { type Artifacts, instances, PASSPHRASE, type TestnetRelease } from "./release";

const XLM = 10_000_000n;

type Snapshot = Awaited<ReturnType<typeof snapshot>>;
type Action = Exclude<Step, "friendbot">;

/** All operations and recipients originate here. RPC supplies fees, footprint and evidence only. */
export async function prepare(
  step: Action,
  release: TestnetRelease,
  artifacts: Artifacts,
  state: Snapshot,
  deadline: number,
  server: Pick<rpc.Server, "simulateTransaction">,
) {
  const { deployment: d, accounts, keys } = release;
  // Extending the larger settlement instance and code costs more rent than the two verifiers.
  const maxFee = (step === "core" ? 10n : 5n) * XLM;
  check(state.sponsor, "MISSING");
  const source = new Account(d.sponsor, state.sponsor.seqNum.toString());
  const builder = new TransactionBuilder(source, {
    fee: BASE_FEE,
    networkPassphrase: PASSPHRASE,
    timebounds: { minTime: 0, maxTime: deadline },
  });
  let expected: xdr.ScVal | undefined;
  let grant = 0n;
  if (step === "roles") {
    check(state.missing.length > 0, "MISMATCH");
    for (const { address, xlm } of state.missing) {
      builder.addOperation(
        Operation.createAccount({ destination: address, startingBalance: String(xlm) }),
      );
      grant += BigInt(xlm) * XLM;
    }
  } else if (step === "core-code" || step === "verifier-code") {
    const core = step === "core-code";
    builder.addOperation(
      Operation.uploadContractWasm({ wasm: core ? artifacts.core : artifacts.verifier }),
    );
    expected = xdr.ScVal.scvBytes(Buffer.from(core ? d.coreHash : d.verifierHash, "hex"));
  } else {
    const instance = instances(d, keys)[step];
    builder.addOperation(
      Operation.createCustomContract({
        address: Address.fromString(d.sponsor),
        wasmHash: Buffer.from(instance.code, "hex"),
        salt: instance.salt,
        constructorArgs: [instance.arg],
      }),
    );
    expected = Address.fromString(instance.address).toScVal();
  }
  const raw = builder.build();
  let tx = raw;
  if (expected) {
    const sim = await server.simulateTransaction(raw);
    check(
      rpc.Api.isSimulationSuccess(sim) &&
        !rpc.Api.isSimulationRestore(sim) &&
        sim.latestLedger >= state.ledger &&
        sim.result?.retval.toXdr("hex") === expected.toXdr("hex"),
      "MISMATCH",
    );
    check(/^\d+$/.test(sim.minResourceFee) && BigInt(sim.minResourceFee) <= maxFee, "QUOTA");
    tx = rpc.assembleTransaction(raw, sim).build();
    const op = tx.operations[0];
    const initial = raw.operations[0];
    check(
      tx.operations.length === 1 &&
        op?.type === "invokeHostFunction" &&
        !op.source &&
        initial?.type === "invokeHostFunction" &&
        op.func.toXdr("hex") === initial.func.toXdr("hex"),
      "MISMATCH",
    );
    const auth = op.auth ?? [];
    check(auth.length <= 1, "MISMATCH");
    for (const entry of auth) {
      const root = entry.rootInvocation;
      check(
        entry.credentials.type === "sorobanCredentialsSourceAccount" &&
          !root.subInvocations.length &&
          op.func.type === "hostFunctionTypeCreateContractV2" &&
          root.function.toXdr("hex") ===
            xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeCreateContractV2HostFn(
              op.func.createContractV2,
            ).toXdr("hex"),
        "MISMATCH",
      );
    }
  }
  check(
    tx.source === d.sponsor &&
      tx.sequence === raw.sequence &&
      tx.networkPassphrase === PASSPHRASE &&
      tx.timeBounds?.minTime === "0" &&
      tx.timeBounds.maxTime === String(deadline) &&
      !tx.signatures.length &&
      tx.memo.type === "none",
    "MISMATCH",
  );
  const fee = BigInt(tx.fee);
  check(
    fee >= BigInt(BASE_FEE) && fee <= maxFee && state.sponsor.balance >= grant + 2n * XLM + fee,
    "QUOTA",
  );
  tx.sign(accounts.sponsor);
  return tx;
}
