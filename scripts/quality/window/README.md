# Short payment deadlines on Stellar Testnet

This integration check uses the same settlement contract as the app. Only the local synthetic guest harness sets a shorter payment window. It allows 120 seconds for work and 60 more seconds for filing. The app keeps its standard 600 and 300 seconds. The check uses actual Testnet time and valueless native XLM.

| Case      | Principal delivered | Fees earned | Principal returned | Fees returned |
| --------- | ------------------: | ----------: | -----------------: | ------------: |
| `partial` |                  30 |           3 |                 10 |             1 |
| `unfiled` |                  40 |           3 |                  0 |             1 |

Both cases require a provisioned, disposable [Testnet release](../../../README.md#try-fresh-testnet-settlement). Each reserves 44 Testnet XLM, pays one 0.01 XLM report and incurs network fees. They use an isolated local database per case. Run one at a time with the same private directory and the same sponsor configuration. Leave competing jobs on the same project identities idle. To use an [admission policy](../../../packages/provision/README.md), set the reviewed `STEED_FUNDING_GATEWAY` before starting.

## Recover an interrupted submission

The first command intentionally exits with code 75 right after the RPC accepts the funding submission. Run the second command immediately. The worker reopens the encrypted journal and waits for its previous lease to expire. It checks the exact submitted hash and refuses a second funding broadcast.

```sh
bun --no-env-file scripts/quality/window/index.ts partial --confirm-testnet-writes --stop-after-submit
bun --no-env-file scripts/quality/window/index.ts partial --confirm-testnet-writes
```

Three transfers earn three fees. The Hono transport drops the first successful x402 response after the seller records payment. The worker recovers the original report. The checker requests the same report again, tests a repeat claim by unsigned simulation, then lets the work and filing windows expire. It checks the return of 10 XLM principal and 1 XLM fees and reads the final job state.

## Deliver the fourth payment without claiming its fee

```sh
bun --no-env-file scripts/quality/window/index.ts unfiled --confirm-testnet-writes
```

The payment agent uses MPP Charge. After the first three transfers and their claim, it completes the fourth transfer and refreshes its reconciliation report. The harness deliberately omits the final proof. The operator keeps the first 3 XLM, the fourth recipient keeps the final 10 XLM and the sponsor recovers the unearned 1 XLM. Each report read must refer to the original debit.

With `STEED_APPLE_PLANNER=1` and the local Apple planner built, each agent phase offers the first choice to the device model. The next choice simulates a provider outage. The output distinguishes live decisions from deterministic fallback in the committed state. Recovery can rebuild a partial run using only confirmed operations.

## Inspect evidence

Each case writes `payment-window-CASE.json` and `payment-window-CASE-summary.json` in the private Testnet directory. Use the first file as the receipt archive. The second records public transaction hashes and local observations, including status codes, presence of challenge and authorization headers, dropped results and replay simulation. It omits header values, signers’ secrets, roster and invoice details. HTTP instrumentation is local evidence. Only transactions and their effects can be rechecked on Stellar.

```sh
bun --no-env-file scripts/quality/trace.ts --pin "$STEED_TESTNET_DIR/deployment.json" \
  --receipt "$STEED_TESTNET_DIR/payment-window-partial.json" --network
```

Set `STEED_TESTNET_DIR` to the original directory before running the example above. Each case has a fixed identity in this directory. Repeating a completed command checks it again. If a connection drops, repeat the original case in place. Keep the local session and journal private. Do not remove them to force another attempt.
