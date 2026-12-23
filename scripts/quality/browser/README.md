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

| Command                         | What runs                                                                                                                                                  |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bun run test:browser --check`  | Before building, check the loopback rewrite guard, synthetic planner response, server-rendered control labels and saved receipt parsing. No browser opens. |
| `bun run test:browser`          | Chromium runs the mobile controls followed by both local proof and settlement flows, guest isolation, public receipts and JSON import checks.              |
| `bun run test:browser --webkit` | WebKit runs the touch and layout checks, including guest sign-out, explicit re-entry and review before funding.                                            |

Each run uses disposable browser contexts, a temporary SQLite store, a controlled clock and the local Soroban host with simulated authorization. The planner fixture chooses one allowed action and then returns malformed data to trigger fallback. A read-only capability fixture exercises the unsupported-passkey message. Public receipt downloads stay in the temporary profile. Browser requests outside the test origin are blocked, including the simulated Testnet RPC outage. No external account or model is required.

The layout pass checks 360, 390, 768, 1280, 1440 and 1920 CSS pixels. At 640 pixels it checks reflow equivalent to halving a 1280-pixel viewport. Verify actual browser zoom, screen readers, physical touch devices, real passkeys and wallet prompts separately. Live network confirmation and model behavior require their own checks.
