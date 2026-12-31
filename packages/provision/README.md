# Sponsor admission on Stellar Testnet

The [gateway](../../contracts/gateway/src/lib.rs) checks whether a sponsor is willing to fund a **new** agreement. A sponsor opts in by configuring the gateway on the service that signs its funding transactions. Other sponsors and standalone SDK integrations can call settlement directly.

The sponsor signs the exact agreement and expected policy hash. The gateway calls the fixed settlement contract. The Stellar Asset Contract moves XLM directly from the sponsor to settlement. The gateway never holds reserves and never receives an escrow signing key. Subsequent work, claims, revocations, corrections, closes and receipt checks go to the original contracts.

Only [the admission rule](../../contracts/admission/src/policy.rs) can change. It receives an evidence source identifier and two durations in seconds. Stellar [executable references](https://github.com/stellar/stellar-protocol/blob/master/core/cap-0085.md) resolve the child's `admission` tag to a Wasm hash controlled by the fixed gateway. The gateway checks the actual resolved code and original settlement code before and after the call. The gateway and child keep their addresses.

| Testnet policy | Work     | Flight filing | Contract and observer payment filing |
| -------------- | -------- | ------------- | ------------------------------------ |
| v1             | 10–600 s | 10–300 s      | 10–300 s                             |
| v2             | 10–600 s | 10–300 s      | 60–300 s                             |

The app's windows pass both versions. Flights have 90 seconds to work and 150 to file. Payments have 600 and 300. A 30-second payment filing window passes v1 and fails v2. The change does not amend any funded agreement.

## Check an actual upgrade without signing

From a trusted checkout with dependencies installed, use the [public example](../../examples/policy-change/README.md). The first command checks the saved proofs. The second reads Testnet to verify the signed funding transactions, governance history, delays and settlements. Neither reads a private profile.

```sh
bun --no-env-file --no-install examples/policy-change/index.ts
bun --no-env-file --no-install examples/policy-change/index.ts --network
```

## Inspect before signing

Use the [full checkout and Testnet prerequisites](../../EARLIER-DEMOS.md#try-fresh-testnet-settlement). From the repository root, build the pinned Rust release and inspect its public entry points and exact hashes.

```sh
bun run contracts:build
bun run testnet:gateway inspect
bun run contracts:test
```

`inspect` uses local files. `status` and `probe` accept a reviewed public `funding-gateway.json` from a provisioned release. Compare the address, role keys, deployment digest and code with a source you trust. The checks read Testnet state and use unsigned simulations. They need neither the governance keys nor a wallet.

```sh
bun run testnet:gateway status --public /absolute/path/to/funding-gateway.json
bun run testnet:gateway probe --public /absolute/path/to/funding-gateway.json
```

The output shows the active policy, version, latest proposal number, any pending target and the nearest observed expiry ledger. A missing entry, a network reset or a changed build needs investigation. Old transactions can also age out of RPC history.

## Set up a disposable sponsor

These actions publish transactions with valueless **Testnet XLM**. Use the same owner-only test directory throughout. The default is the local provisioned directory under `~/.config/steed/testnet`. Override it with `STEED_TESTNET_DIR` or `--directory`. The gateway CLI ignores dotenv files. Stop other processes that could spend from the same sponsor during deployment.

```sh
bun run testnet:provision check
bun run testnet:gateway deploy --confirm-testnet-writes
bun run testnet:gateway probe
```

Deployment creates two disposable keys with 5 Testnet XLM each from the project sponsor, uploads missing Wasm builds and creates the gateway at v1. Network fees are additional. The CLI writes a public `funding-gateway.json` and private local credentials and activity journal. **Never publish the directory, journals, environment files, databases or secrets.** On interruption, repeat the exact command with the same directory. The tool checks the submitted hash before attempting any next step. A pending transaction requires reconciliation.

After comparing `fundingPin` with the independent build and intended release, pass the approved value to the API and worker. Use the same public value in terminals that start a new CLI journey. The CLI compares its value to the configured service before opening a fresh agreement.

```sh
export STEED_FUNDING_GATEWAY="GATEWAY_ADDRESS:GATEWAY_WASM_SHA256:POLICY_WASM_SHA256"
bun run testnet:demo --confirm-testnet-writes
```

Replace all three placeholders. A missing setting selects direct funding. Do not remove the pin to work around a failed policy check. The web client, payment agent and receipt never select the funding route. The standalone classic-payment observer example uses direct funding with its own journal.

## Propose, cancel or activate a policy

The Testnet CLI accepts the two reviewed hashes from `inspect`. Set `NEXT` to the exact target hash, and `REV` to the next proposal number from the current status. The first proposal is 1.

```sh
bun run testnet:gateway propose --hash "$NEXT" --revision "$REV" --confirm-testnet-writes
bun run testnet:gateway status
```

The proposer can cancel the exact pending hash and revision even if the candidate Wasm has expired on Testnet. Cancellation leaves the previous rule active. A replacement proposal always uses a new number, even with the same target. Fresh proposals and activations require the candidate code on Testnet.

```sh
bun run testnet:gateway cancel --hash "$NEXT" --revision "$REV" --confirm-testnet-writes
```

For a pending proposal, the separate approver can activate the exact target once the ledger reaches `readyAt`, before `expiresAt`. These fields use Unix seconds. The delay is 60 seconds and the proposal expires 24 hours after submission. Execution checks all three standard source configurations in one transaction. A failure rolls the change back. Those three calls are compatibility checks. They cannot establish that an arbitrary future build is safe or stateless.

```sh
bun run testnet:gateway execute --hash "$NEXT" --revision "$REV" --confirm-testnet-writes
bun run testnet:gateway probe
```

Activation does not update the signing service. A stale pin stops new gateway funding. Review the new hash, then update both service roles. Returning to a previous build requires a fresh proposal, delay and approval. No upgrade reverses a payment.

**Operational boundary.** Drain pre-upgrade starts and roll out route-aware workers before enabling a pinned API. The encrypted start command records the original route separately from the client's idempotency key. A changed worker can reconcile an already-submitted transaction or recover its confirmed result using the original route. It cannot sign a fresh transaction or send an unsent preparation on a different route. New starts require consistent settings. A revoked, closed or already paid job cannot be reopened by changing policy.

**Testnet limitations.** The two keys in this demonstration are separate identities on the same machine. Anyone who controls both can exercise both roles. The short delay is for testing. The gateway fixes its role keys, sponsor and settlement deployment at creation. Loss or replacement of a role can require a newly reviewed gateway for future funding. Existing settlement remains independent. Neither governance key belongs on the app host.

## Reproduce a change across an open payment

Use a fresh directory, the new gateway at v1 and the loopback service pinned to v1. Run the following in another terminal with the **same** v1 `STEED_FUNDING_GATEWAY`. This opens one agreement for 40 XLM principal and 4 XLM operator fees. A separate x402 report costs 0.01 Testnet XLM.

```sh
bun run test:testnet x402 policy-check --pause-after-claim --confirm-testnet-writes
```

Once the first proof releases 3 XLM, propose and activate v2 as above. Resume before the original work deadline. Keep the original pin in the verification terminal so the checker verifies the exact historical funding envelope.

```sh
bun run test:testnet x402 policy-check --confirm-testnet-writes
```

Expect the same funding transaction, a fourth 10 XLM stipend and a second claim paying exactly 1 additional XLM. The paid report hash stays the same. Re-pin the service and the verification terminal to the approved v2 value for a new agreement.

```sh
bun run test:testnet clean policy-flight --confirm-testnet-writes
```

The in-corridor flight earns 100 Testnet XLM on the same settlement deployment.
