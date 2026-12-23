# Short deadlines on Stellar Testnet

This integration check uses the same settlement contract as the app. Only the local synthetic guest harness sets shorter windows. Flights allow 50 seconds for work and 90 more for filing. Payments allow 120 and 60 seconds. The app keeps its standard 600 and 300 seconds. The check uses actual Testnet time and valueless native XLM.

| Case             | Principal delivered | Fees earned | Principal returned | Fees returned |
| ---------------- | ------------------: | ----------: | -----------------: | ------------: |
| `missing-dock`   |                   — |           0 |                  — |           100 |
| `late-dock`      |                   — |          75 |                  — |            25 |
| `partial`        |                  30 |           3 |                 10 |             1 |
| `unfiled`        |                  40 |           3 |                  0 |             1 |
| `external-close` |                  30 |           3 |                 10 |             1 |

All cases require a provisioned, disposable [Testnet release](../../../README.md#try-fresh-testnet-settlement). A flight reserves 100 Testnet XLM. A payment case reserves 44 and pays for a 0.01 XLM report. Each case incurs network fees. They use an isolated local database per case. Run one at a time with the same private directory and the same sponsor configuration. Leave competing jobs on the same project identities idle. To use an [admission policy](../../../packages/provision/README.md), set the reviewed `STEED_FUNDING_GATEWAY` before starting.

## File a delayed handoff or leave it missing

```sh
bun --no-env-file scripts/quality/window/index.ts missing-dock --confirm-testnet-writes
bun --no-env-file scripts/quality/window/index.ts late-dock --confirm-testnet-writes
```

Both flights use the same simulated deviation and distinct agreements. In the first case the dock record never arrives. Without an accepted handoff the operator earns nothing. Two simultaneous worker calls try to close the job. Only one can lease it and the sponsor recovers all 100 XLM.

In the second case the synthetic dock records a handoff 18 seconds after opening. The sponsor revokes future authority and the harness withholds filing until the work window has closed. A record carrying the earlier observation is still admissible. The harness proves delivery, sends the same claim twice to the local queue and attempts a competing claim with another key. The duplicate resolves to the same operation. The competing request is refused while that operation is pending. The operator earns the delivery fee. At the deadline two workers race to return only the unearned route bonus.

The CLI reports unsigned RPC simulations separately from confirmed transactions. It checks the precise failure of an incomplete record, a new observation at revocation, a signature from the wrong dock, a clean route submitted to replace the first record, a proof from a different flight, and a repeated close. A timeout or an unrelated RPC error cannot count as a rejection. The comparison proof is the separately saved clean Testnet example. All accepted operations use the regular ledger and proof checks.

## Recover an interrupted submission

The first command intentionally exits with code 75 right after the RPC accepts the funding submission. Run the second command immediately. The worker reopens the encrypted journal and waits for its previous lease to expire. It checks the exact submitted hash and refuses a second funding broadcast.

```sh
bun --no-env-file scripts/quality/window/index.ts partial --confirm-testnet-writes --stop-after-submit
bun --no-env-file scripts/quality/window/index.ts partial --confirm-testnet-writes
```

Three transfers earn three fees. The Hono transport drops the first successful x402 response after the seller records payment. The worker recovers the original report. The checker requests the same report again, tests a repeat claim by unsigned simulation, then lets the work and filing windows expire. It checks the return of 10 XLM principal and 1 XLM fees and reads the final job state.

## Recover a refund made by a different fee payer

```sh
bun --no-env-file scripts/quality/window/index.ts external-close --confirm-testnet-writes
```

This creates a separate `payment-window-external-close.sqlite` journal. Keep the other project processes idle until the command finishes. It uses the same three stipends and paid x402 report as `partial`. After confirming the 3 XLM claim, the harness pauses the worker until both the local clock and the latest Testnet ledger reach the filing deadline.

The provisioned `mppPayer` account is idle during x402. It signs a direct permissionless `close` on the pinned settlement contract and pays the Stellar network fee. This uses no MPP purchase. The harness checks the signature, transaction hash, fee, account sequences and the sponsor’s 11 XLM credit. The refund consists of 10 XLM in unspent principal and 1 XLM in unearned fees.

The command closes and reopens SQLite, then starts a fresh worker with transaction construction and submission blocked. The worker discovers the refund through the settlement event. The check requires the precise original hash, an unchanged first claim, a single second receipt and a single refund event. A further worker pass must find no work. Project balances, sequence numbers and report requests must remain unchanged across adoption and retry. The summary’s `adoption` field contains the external confirmation and the fee in stroops. The account checks are local observations. The archive and ledger effects can be verified independently.

After interruption, repeat the same command with the original private directory. The external payer records its signed attempt before submission. An uncertain send is reconciled by its original hash only. Missing or ambiguous transaction history prevents a successful result. Keep the journal for reconciliation. A restart after the deadline may leave `repeat` null if the unsigned claim simulation was interrupted.

## Deliver the fourth payment without claiming its fee

```sh
bun --no-env-file scripts/quality/window/index.ts unfiled --confirm-testnet-writes
```

The payment agent uses MPP Charge. After the first three transfers and their claim, it completes the fourth transfer and refreshes its reconciliation report. The harness deliberately omits the final proof. The operator keeps the first 3 XLM, the fourth recipient keeps the final 10 XLM and the sponsor recovers the unearned 1 XLM. Each report read must refer to the original debit.

With `STEED_APPLE_PLANNER=1` and the local Apple planner built, each agent phase offers the first choice to the device model. The next choice simulates a provider outage. The output distinguishes live decisions from deterministic fallback in the committed state. Recovery can rebuild a partial run using only confirmed operations.

## Inspect evidence

Each case writes `flight-window-CASE.json` and `flight-window-CASE-summary.json` for flights, or `payment-window-CASE.json` and `payment-window-CASE-summary.json` for payments in the private Testnet directory. Use the first file as the receipt archive. The second records public transaction hashes and local observations, including unsigned control results for flights or HTTP status codes, presence of challenge and authorization headers, dropped responses and replay simulation for payments. It omits header values, signers’ secrets, roster and invoice details. HTTP instrumentation is local evidence. Only transactions and their effects can be rechecked on Stellar.

```sh
bun --no-env-file scripts/quality/trace.ts --pin "$STEED_TESTNET_DIR/deployment.json" \
  --receipt "$STEED_TESTNET_DIR/payment-window-partial.json" --network
```

Set `STEED_TESTNET_DIR` to the original directory before running the example above. Each case has a fixed identity in this directory. Repeating a completed command checks it again. If a connection drops, repeat the original case in place. Keep the local session and journal private. Do not remove them to force another attempt.
