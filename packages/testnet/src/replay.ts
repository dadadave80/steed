import { scValue, toInvocation } from "@steed/chain";
import { ServiceError } from "@steed/db";
import { type Deployment, type Receipt, TESTNET } from "@steed/schema";
import { type LedgerReader, testnetPin, testnetRpc } from "@steed/sdk/rpc";
import { Account, BASE_FEE, Contract, rpc, StrKey, TransactionBuilder } from "@stellar/stellar-sdk";

type Reader = LedgerReader & Pick<rpc.Server, "getAccount" | "simulateTransaction">;

// Require the top-level contract error. Nested diagnostic text or an arbitrary
// failed simulation is not evidence of rejection by the revision check.
function stale(result: rpc.Api.SimulateTransactionResponse, core: string) {
  if (
    !rpc.Api.isSimulationError(result) ||
    typeof result.error !== "string" ||
    !/^(?:HostError: )?Error\(Contract, #9\)(?:\r?\n|$)/.test(result.error) ||
    "result" in result ||
    "restorePreamble" in result
  )
    return false;
  for (const { event } of result.events) {
    const { topics } = event.body.value;
    if (topics[0]?.type !== "scvSymbol" || topics[0].sym.toString() !== "error") continue;
    const diagnostic = topics[1];
    if (
      diagnostic?.type !== "scvError" ||
      diagnostic.value.type !== "sceContract" ||
      diagnostic.value.value !== 9 ||
      (event.contractId && StrKey.encodeContract(event.contractId.toXdr()) !== core)
    )
      return false;
  }
  return true;
}

/** A single unsigned claim simulation. This reader has no signing or submission API. */
export async function simulateRepeat(server: Reader, deployment: Deployment, r: Receipt) {
  const pin = testnetPin(deployment);
  if (
    !r.confirmed ||
    !r.proof ||
    r.action !== "claim" ||
    r.agreement.source !== "contract" ||
    r.agreement.kind !== "payments" ||
    !StrKey.isValidEd25519PublicKey(pin.worker)
  )
    throw new ServiceError("UNTRUSTED_EVIDENCE");
  // Checks the release, immutable row, actual invocation including proof bytes, and transfer.
  const checked = await testnetRpc(server, pin).settlement(r, pin);
  // A stored row matches the amounts but cannot show which proof bytes were submitted.
  if (checked.result === "unavailable" || checked.result === "recorded")
    throw new ServiceError("HISTORY_UNAVAILABLE");
  if (checked.result !== "confirmed") throw new ServiceError("UNTRUSTED_EVIDENCE");
  if (checked.latest !== r.revision) throw new ServiceError("STALE_REVISION");
  const source = await server.getAccount(pin.worker);
  if (source.accountId() !== pin.worker) throw new ServiceError("UNTRUSTED_EVIDENCE");
  const call = toInvocation({
    method: "claim",
    id: r.agreement.id,
    prior: r.revision - 1,
    bundle: r.proof,
  });
  const tx = new TransactionBuilder(new Account(pin.worker, source.sequenceNumber()), {
    fee: BASE_FEE,
    networkPassphrase: TESTNET,
  })
    .addOperation(new Contract(pin.core).call("claim", ...call.args.map(scValue)))
    .setTimeout(60)
    .build();
  const response = await server.simulateTransaction(tx, undefined, "enforce");
  if (
    !Number.isSafeInteger(response.latestLedger) ||
    response.latestLedger < r.confirmed.ledger ||
    !stale(response, pin.core)
  )
    throw new ServiceError("SERVICE_UNAVAILABLE");
  return { error: 9 as const, ledger: response.latestLedger };
}
