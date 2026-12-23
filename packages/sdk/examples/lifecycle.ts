import {
  agreementActions,
  type Deployment,
  type JobSpec,
  type ProofBundle,
  toInvocation,
} from "@steed/sdk";
import { type LedgerReader, ledgerTimestamp, testnetRpc } from "@steed/sdk/rpc";

/** Supply a trusted latest ledger time and read-only connection. No app or signing dependencies. */
export async function inspect(
  endpoint: string | LedgerReader,
  pin: Deployment,
  plan: JobSpec,
  latestCloseTime: number | string,
) {
  const client = testnetRpc(endpoint, pin);
  const agreement = agreementActions(pin, plan);
  const state = agreement.at(await client.readJob(agreement.id), ledgerTimestamp(latestCloseTime));
  return {
    agreement: state.agreement,
    fees: state.fees,
    principal: state.principal,
    revision: state.revision,
    context: state.context,
    prepareClaim: (bundle: ProofBundle) => toInvocation(state.claim(bundle)),
    prepareRefund: () => toInvocation(state.close()),
    readReceipt: (revision: number) => client.readReceipt(agreement.id, revision),
  };
}
