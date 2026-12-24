# Offline browser journeys

Run from the repository root with the [local toolchain](../../../README.md#run-both-applications-locally) and Bun 1.5.0. The runner uses the locked Playwright library directly. Browser binaries and the local build must already exist before an offline run.

## Prepare once

The first installation and build may download tools. Install WebKit only if you plan to use the optional mobile check.

```sh
bun install --frozen-lockfile
bun --bun playwright install chromium
bun --bun playwright install webkit
bun run contracts:build
bun run contracts:host
bun run build
```

Use a clean local build without web environment files. Stop the demo first. The suite starts Next.js on a free loopback port and binds Hono to the API port in that build, normally 4311. To reserve a different API port for this suite, build with `STEED_API_PORT=4511 bun run build`.

## Run

| Command                         | What runs                                                                                                                                                                 |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bun run test:browser --check`  | Before building, check the loopback rewrite, synthetic planner, rendered labels, receipt parsing and offline SDK reads for one budget and four refunds. No browser opens. |
| `bun run test:browser`          | Chromium runs mobile controls, public examples, both local proof and settlement flows, guest isolation, public receipts and JSON imports.                                 |
| `bun run test:browser --webkit` | WebKit runs touch and layout checks, guest re-entry, review before funding and the public examples at 360 CSS pixels.                                                     |

Each run uses disposable browser contexts, a temporary SQLite store, a controlled clock and the local Soroban host with simulated authorization. The planner fixture chooses one allowed action and then returns malformed data to trigger fallback. A read-only capability fixture exercises the unsupported-passkey message. Public receipt downloads stay in the temporary profile. Browser requests outside the test origin are blocked, including the simulated Testnet RPC outage. No external account or model is required.

## Public examples

Both browsers delay the app scripts and check that interactive controls remain disabled until their event handlers are ready. They generate four synthetic proofs at 50 and 51 metres and with three and four recorded payments. The runner downloads each proof, checks it against the pinned verification key, changes the public result and checks that verification fails. It also checks all ten budget balances and spending limits, an RPC outage, and the 25, 11, 100 and 1 XLM refund examples. A different signed transaction substituted for the first refund must fail before a retry succeeds.

`testnet-read.json` contains public responses for the saved examples at Stellar Testnet ledger 6421463 and the four historical closes. It includes the contract code and records used by the SDK. The latest ledger metadata keeps its public header with empty transaction, upgrade and consensus lists to exclude unrelated activity. Historical transfer verification uses the actual signed envelopes and committed effects. The fixture omits diagnostic events. Only the listed reads are replayed in memory. Unknown methods, ledger keys, event filters and transaction hashes fail the test. The fixture never contacts Stellar or requires a wallet.

The layout pass checks 360, 390, 768, 1280, 1440 and 1920 CSS pixels. At 640 pixels it checks reflow equivalent to halving a 1280-pixel viewport. Verify actual browser zoom, screen readers, physical touch devices, real passkeys and wallet prompts separately. Live network confirmation and model behavior require their own checks.
