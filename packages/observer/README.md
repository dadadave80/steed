# Stellar payment observer

Run `bun test packages/observer` from the workspace root. The offline suite creates temporary signing keys and signs native Stellar payment transactions with the Testnet passphrase. It simulates RPC responses, checks both cumulative observations and exercises refusal and recovery paths. No key or network connection is required.

## Integrating the SDK example

Use a trusted Testnet deployment manifest and an encrypted store pinned to the same epoch. The classic source is the manifest’s `worker` account. The observer owns only its dedicated attestation key and read access. These roles must be distinct from each other, the operator and the sponsor.

```ts
import { createObserverPlan, createClassicPayer, createObserver } from "@steed/observer";
import { runObserverPhase } from "@steed/observer/example";

const plan = createObserverPlan(deployment, recipients);
const payer = createClassicPayer({ deployment, source, server, store });
const observer = createObserver({ deployment, signer, server: readOnlyRpc, store });
const initial = await runObserverPhase({
  phase: "initial",
  plan,
  payer,
  observer,
  effects,
  submit,
  prove,
});
```

The caller supplies four distinct, funded G-addresses. Preserve the private plan before funding. The `submit` adapter must wait for each confirmed settlement-contract effect and deduplicate retries. The `prove` adapter receives a private payment witness. Keep the witness and roster openings out of logs, public receipts and the payment relay. Use `collectObserverPhase` to pause after recording the signed evidence when the proof belongs in a separate client.

After an accepted three-payment claim and explicit approval, use `phase: "repair"`, `previous: initial.references` and `judgeApproved: true` with the same plan, signer identities, run and durable store. Each worker invocation needs its current leased effect journal. The fourth transaction extends the authenticated set. The second claim requests only the remaining fee.

Each stipend contains one native operation and the funded ticket digest in its memo. Fee-bumped, multi-operation and multisignature payment envelopes are outside this example. A missing transaction stays unresolved. No replacement is signed on a timeout.

The observer verifies transaction signatures, operation results, parties, amount, native asset, reference and ledger time. The contract trusts the pinned observer to report the facts faithfully. The separate audit signature covers ledger positions and the expected claim revision. The observer cannot hide public transaction data or establish the independence of its operator.

## Mixed provider records

The [optional mixed run](../../examples/observer-run/README.md#include-an-unrelated-payment) adds a single 0.1 Testnet XLM payment outside the stipend roster. The CLI supplies the provisioned synthetic report-buyer account. The payer sends a native transfer with a separate memo after the first two stipends. It does not buy a report. Initial provider transfers total 30.1 XLM, then 40.1 XLM after repair. Network fees are extra.

To use the phase helper, pass the same trusted `mixed` configuration to both the payer and the observer. Derive `mixed.reportBuyer` from `release.accounts.reportBuyer.publicKey()` in the private provisioned release. Never use a destination supplied by a request or planner. Only the public address goes to the observer. The sponsor's four fee tickets stay fixed.

- Supply `mixed: { approved: true }` to `runObserverPhase` or `collectObserverPhase` for the initial phase. This explicitly approves the extra payment. Preserve `initial.unrelated` in private storage alongside `initial.references`.
- On repair, use `previous: initial.references`, `judgeApproved: true` and `mixed: { previous: initial.unrelated! }`. The payer checks that exact prior transfer against its journal. It can only add the fourth stipend.
- Verify either private snapshot with `verifyObservation(snapshot, deployment, mixed)`. The signed evidence covers four records initially and five after repair. The proof earns three fees first, then one more. The extra transfer adds no fee.
