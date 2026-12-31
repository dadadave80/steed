# Short deadlines on Stellar Testnet

This integration check uses the same settlement contract as the app. Only the local synthetic guest harness sets shorter windows. Flights allow 50 seconds for work and 90 more for filing. Payments allow 120 and 60 seconds. The app gives flights 90 and 150 seconds, and payments 600 and 300. The check uses actual Testnet time and valueless native XLM.

| Case                                               | Principal delivered | Fees earned | Principal returned | Fees returned |
| -------------------------------------------------- | ------------------: | ----------: | -----------------: | ------------: |
| `missing-dock`                                     |                   — |           0 |                  — |           100 |
| `late-dock`                                        |                   — |          75 |                  — |            25 |
| `partial`                                          |                  30 |           3 |                 10 |             1 |
| `unfiled`                                          |                  40 |           3 |                  0 |             1 |
| `external-close` with a confirmed claim            |                  30 |           3 |                 10 |             1 |
| `external-close` with a definitively expired claim |                  30 |           0 |                 10 |             4 |
| `external-after-claim`                             |                  30 |           3 |                 10 |             1 |

All cases require a provisioned, disposable [Testnet release](../../../EARLIER-DEMOS.md#try-fresh-testnet-settlement). A flight reserves 100 Testnet XLM. A payment case reserves 44 and pays for a 0.01 XLM report. Each case incurs network fees. They use an isolated local database per case. Run one at a time with the same private directory and the same sponsor configuration. Leave competing jobs on the same project identities idle. To use an [admission policy](../../../packages/provision/README.md), set the reviewed `STEED_FUNDING_GATEWAY` before starting.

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

To resume the original independent close, keep its private directory and repeat its command.

```sh
bun --no-env-file scripts/quality/window/index.ts external-close --confirm-testnet-writes
```

The harness uses the original `payment-window-external-close.sqlite` journal. It looks up any existing claim by the guest, run, command key and saved proof input. It can resume that exact operation. It never files a replacement claim. After a confirmed 3 XLM claim the sponsor gets 11 XLM back, comprising 10 XLM of unspent principal and 1 XLM of unearned fees.

There is one other valid result for this case. The relay may have confirmed that a signed claim expired with its source sequence unused. Recovery requires the same attempt hash, the encrypted `EXPIRED_UNUSED_SEQUENCE` decision, a terminal `PROCESSING_FAILED` claim and a matching agreement with three confirmed transfers and no fees paid. A timeout or a missing transaction alone cannot authorize this path. The sponsor recovers 10 XLM of principal and all 4 XLM of fees. The only receipt is revision 1, a refund with no prior claim or proof. The private summary records the expired attempt separately. It is absent from the public receipt.

To exercise the confirmed-claim path on a separate agreement, explicitly start the following case.

```sh
bun --no-env-file scripts/quality/window/index.ts external-after-claim --confirm-testnet-writes
```

This second command has its own `payment-window-external-after-claim.sqlite` identity and reserve. It requires a confirmed 3 XLM claim followed by an 11 XLM refund. Neither command starts the other case.

Both cases use three stipends and the paid x402 report. Keep all competing uses of project accounts idle. At the filing deadline the harness checks the latest Testnet ledger with the application worker paused. The normally idle `mppPayer` signs a direct permissionless `close` and pays its network fee. No MPP purchase occurs. The command checks the signature, transaction hash, fee, account sequences and exact sponsor credit.

The command reopens SQLite and starts a fresh worker with transaction construction and submission blocked. Recovery requires the same transaction hash, the correct receipt history, one refund event and an idle worker on retry. Balances, sequence numbers and report requests must remain unchanged during recovery. The summary’s `adoption` field reports the confirmation and fee in stroops. The account checks are local observations. Ledger effects can be verified independently.

After interruption, repeat the same command in place. An uncertain external send is reconciled only by its original hash. The QA process prints a locally computed transaction hash and a fixed response code after each submission. A submission response alone cannot confirm an effect. Missing or ambiguous history prevents a successful result. A restart after the deadline may leave `repeat` null if the unsigned claim simulation never completed.

For these two cases only, the independent payer may sign **one replacement close** after the relay verifies that the original signed close expired with its source sequence unused. The encrypted journal must contain the exact original hash, signed expiry and `EXPIRED_UNUSED_SEQUENCE` decision after both deadlines. The harness rechecks the same open agreement, balances and sequences of all eight project accounts against the original snapshot. It retains the first decision across restarts and records its hash, reason, ledger and time in the private summary under `adoption.expiredClose`. The public receipt contains the confirmed refund alone. Timeouts, ordinary rejections, incomplete records and a second expiry cannot authorize a new signature. No claim is replaced.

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

Set `STEED_TESTNET_DIR` to the original directory before running the example above. Each case has a fixed identity in that directory. If a connection drops, repeat the original case promptly. Work and filing deadlines keep running.

These short-window checks use a private guest session that expires 24 hours after creation. Until then, repeating a completed command checks the same agreement. After expiry, use the saved receipt JSON and matching deployment manifest with the trace command above. Omit `--network` to check the archive offline. Keep the private session and journal intact. A separately provisioned directory starts a new case.
