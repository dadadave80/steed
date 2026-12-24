// Synthetic Testnet-only addresses already published with the example deployments.
import example from "../../../examples/dispatch-budget/report.json";
import samples from "./samples/deployment.json";
export function sampleRecipients() {
  return {
    operator: example.final.plans[0]!.operator,
    recipients: [samples.sponsor, samples.payee, samples.worker, example.dispatcher],
  };
}
