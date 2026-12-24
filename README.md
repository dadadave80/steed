# Steed

**Pay autonomous operators for the work they can prove.**

[Explore five Testnet receipts](https://usesteed.vercel.app/examples) · [Check a modified receipt](https://usesteed.vercel.app/verify#fee-check) · [Run both demos](#run-both-applications-locally) · [Use the SDK](packages/sdk/README.md)

A drone delivers a parcel across San Francisco Bay. It leaves the agreed corridor once. How much of the 100 XLM invoice should the dispatcher pay?

Steed releases **75 XLM for delivery** and holds the **25 XLM route bonus**. The receiving dock signs the simulated handoff. The flight record decides the bonus. The same Stellar contract settles a payment provider’s invoice by counting distinct transfers.

| [Bay delivery](https://usesteed.vercel.app/examples/delivery?revision=1)                                                                                                        | [Stipend payments](https://usesteed.vercel.app/examples/payments?revision=1)                                                                               |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [![A delivery drone crossing the bay between two loading docks](apps/web/public/exhibits/dispatch.webp)](https://usesteed.vercel.app/examples/delivery?revision=1)              | [![A payment agent matching invoices to transfers](apps/web/public/exhibits/disbursement.webp)](https://usesteed.vercel.app/examples/payments?revision=1)  |
| Sample 11 was 75 m off course. The corridor allowed 50 m. The operator kept 75 XLM and the sponsor [recovered the 25 XLM bonus](https://usesteed.vercel.app/examples/delivery). | Four invoice lines referenced three transfers. A fourth payment and a fresh proof [earned the final 1 XLM](https://usesteed.vercel.app/examples/payments). |

**Try it without a wallet.** Open the [fee check](https://usesteed.vercel.app/verify#fee-check) and select **Bay delivery**. Leave the copy at 100 XLM, then select **Check the copy**. The amounts still add up, but the proof only supports 75. Select **Use original fee** and check again.

The public site is read-only. This repository includes the complete applications, contracts, proof circuits and SDK. Run them locally or on **Stellar Testnet**. Flights, docks, beneficiaries and mandates are simulated. Testnet funds have no monetary value. Use synthetic data only.

## Verify a result in a minute

You need [Bun 1.5.0](https://bun.sh/) and Git. Install from the repository root. No account, faucet, RPC endpoint or wallet is required for the offline check.

```sh
bun install --frozen-lockfile
bun run verify check --pin apps/web/lib/samples/deployment.json --file apps/web/lib/samples/payments.json
```

The payment archive contains the original claim and its correction. Expect `proof` and `economics` to be `valid`. The total fee is 40,000,000 stroops (4 XLM), including a final increase of 10,000,000 stroops (1 XLM). Offline, `ledger` stays `unavailable` and `freshness` stays `unknown`.

For a second opinion, query Stellar with the read-only trace tool. It checks the ledger and tests altered copies locally. With `--network`, it also sends the public proof with both the original and modified inputs to Stellar RPC for unsigned verifier simulations. These checks submit no transactions and charge no fees.

```sh
bun scripts/quality/trace.ts --pin apps/web/lib/samples/deployment.json --receipt apps/web/lib/samples/delivery.json --network
```

A locally valid proof and a recent ledger confirmation are separate results. RPC providers can lose old history. A Testnet reset can retire the entire deployment. Pin the release from a trusted channel before verifying an unfamiliar receipt.

### Five receipts on one settlement contract

| Agreement                                                        | What changed                                                                                           | Stellar Testnet transaction                                                                                                   |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| [Bay delivery](apps/web/lib/samples/delivery.json), first claim  | The dock signed for the parcel. One sample went outside the corridor. 75 XLM paid, 25 held.            | [Ledger 6397025](https://stellar.expert/explorer/testnet/tx/0de09a91929aa5c89fbcb14aad9c06bbe6ff317cb156ab8c59d0f1329732fab7) |
| Same delivery, deadline passed                                   | 25 XLM returned to the sponsor. The operator kept the original 75.                                     | [Ledger 6397199](https://stellar.expert/explorer/testnet/tx/b35a921c4af4eaff774e205b967ba7c1320049d12560e5086caa1c5b62f1369c) |
| [Separate compliant delivery](apps/web/lib/samples/clean.json)   | The dock and route checks both passed. 100 XLM paid.                                                   | [Ledger 6397147](https://stellar.expert/explorer/testnet/tx/7b9bafea53c9048a19d6a481ba05817acf4880f321ca864ca4bbf7dd88669f5a) |
| [Four stipends](apps/web/lib/samples/payments.json), first claim | Invoice lines 03 and 04 referenced one payment. 30 XLM reached three recipients. 3 XLM earned, 1 held. | [Ledger 6397180](https://stellar.expert/explorer/testnet/tx/25d21c5c5e66be378b16859c6e82ed045200408e3b17fa70d69628a79d8a7830) |
| Same stipends, corrected                                         | The fourth recipient received 10 XLM. The agent earned 1 additional XLM.                               | [Ledger 6397184](https://stellar.expert/explorer/testnet/tx/fb42a70370156f83f20c402a413442fbe71123fe8405a854933de8002df18681) |

The [release manifest](apps/web/lib/samples/deployment.json) identifies both verifiers and core `CDEG76MOE44XJSM7TTW73JUEZG4MEPWFZBX3A4HPDPOWXUBS3J263CW2`. Its canonical deployment digest is `ba985cffdca020c11162a51371a76f15a2885d479ba7744dcca8e2b200baca7a`.

## Run both applications locally

Use a macOS or Linux development environment with Git, Bun 1.5.0, [rustup](https://rustup.rs/), a native build toolchain and [Stellar CLI 30.1.0](https://developers.stellar.org/docs/tools/cli/install-cli). The [Rust toolchain](rust-toolchain.toml) selects Rust 1.100.0 and the `wasm32v1-none` target. The first build downloads dependencies. The frozen proof artifacts are checked in. You can run the demo without Circom, Docker, PostgreSQL, a separate Node.js installation or an AI subscription.

```sh
bun install --frozen-lockfile
rustup show
bun run doctor --full
bun run demo
```

Open [localhost:4310](http://localhost:4310). The launcher builds the Wasm contracts and browser worker, starts a production Next.js build, then runs Hono and a worker with local SQLite. This rehearsal computes proofs and executes contracts locally with simulated authorization. It makes no Testnet payments.

1. **Dispatch a drone.** Choose **Off route at 11**, review the terms and fund the flight. To trigger the exception yourself, choose **Stay inside** instead and select **Introduce deviation** within 12 seconds of funding. The flight lasts 18 seconds. Inspect sample 11, prove the flight and open the receipt. Compare with a **Stay inside** flight without intervening.
2. **Run the payment agent.** Choose x402 or MPP under **Report via** before funding. Inspect the 40 XLM principal and 4 XLM fee reserve. Follow line 04 back to transfer 03 and prove the three earned fees. Pay recipient 04 before minute 10, then file the updated proof before minute 15 to earn the final 1 XLM. Both windows start at funding.
3. **Verify independently.** Download a receipt, open [the verifier](http://localhost:4310/verify) and check it against **Active deployment**. Use **Saved Testnet examples** for JSON from [the gallery](http://localhost:4310/examples). The [CLI guide](examples/verify-receipt/README.md#get-an-archive) explains how to save the matching local manifest for use on another machine.

**Resume a guest run.** Stop with Ctrl-C. Keep the private `.steed` directory, restart `bun run demo` in the same checkout and open the [execution desk](http://localhost:4310/app) in the original tab. Deadlines keep running. Guest sessions expire one hour after creation. Save public receipt links or JSON before signing out. A new guest gets a separate workspace.

**Check a refund.** The filing deadline makes the unused balance eligible for return. A worker must submit the close transaction. If the worker was asleep, reopen the original case from **Desk** and wait for the new receipt. The first receipt remains valid as a record of the earlier claim.

Override both ports with `STEED_WEB_PORT` and `STEED_API_PORT` if needed. Use separate checkouts for simultaneous builds. Each Next.js build binds its own API origin. The optional local timing display requires `STEED_LOCAL_DIAGNOSTICS=1 bun run demo` and a visit to `http://localhost:4310/?measure=1`.

## Try fresh Testnet settlement

Only run this section if you intend to create **public Testnet transactions**. Use a dedicated development machine and disposable project identities. The provisioner requests a Friendbot grant, creates the synthetic actors and deploys the verifiers and settlement contract. It stores signing material outside the repository under `~/.config/steed/testnet` by default. The following steps assume the dependencies above.

```sh
bun run contracts:build
bun run testnet:provision inspect
bun run testnet:provision provision --confirm-testnet-writes
bun run testnet:provision check
bun run testnet:demo --confirm-testnet-writes
```

Open [localhost:4320](http://localhost:4320) and use sponsored guest access. For an interrupted setup, reuse the same private directory and verify its state. Set `STEED_TESTNET_DIR` to select another private directory outside Git. Keep the journal, server environment and databases private. Only distribute approved public receipts, the public deployment manifest and digest, and the optional public funding manifest.

- **Accounts.** Smart Account Kit supports passkeys and a separately enrolled backup. Either owner can control the account. Test recovery and revoke a lost key while you still have a working owner. A passkey belongs to its relying party. External-wallet actions need a compatible wallet on Testnet.
- **Planner.** The agent can choose allowed tools. A separate executor validates the mandate, destination, amount, budget and expiry before signing. The interface identifies deterministic fallback. For an optional local model use `STEED_OLLAMA_MODEL` with an installed model, or run `bun run planner:build` on supported Apple hardware and set `STEED_APPLE_PLANNER=1` for the Testnet launch. Choose one.
- **Machine payments.** x402 and MPP Charge share Stellar SDK 17.5.0. A paid reconciliation report costs up to 0.01 Testnet XLM, separate from principal, earned fees and network charges. The local rehearsal previews it for free. Bun can report a blocked upstream MPP prepare script. Keep it blocked. The [workspace build](packages/paid-service/scripts/build-mpp.ts) checks the pinned source and compiles the required exports.
- **Network costs.** The Testnet contract relay uses the recent [Soroban inclusion fee at the 95th percentile](https://developers.stellar.org/docs/data/apis/rpc/api-reference/methods/getFeeStats). It offers 0.001 to 0.02 XLM for inclusion when the budget allows, using the lower bid if the quote is unavailable or stale. The [resource fee and inclusion bid](https://developers.stellar.org/docs/learn/fundamentals/fees-resource-limits-metering) together stay within the existing 0.1 XLM default limit per transaction. The relay refuses to sign if the simulated resource fee leaves less than the network minimum.
- **Unconfirmed claims and refunds.** Resume the original journal. A missing result, a timeout or the local clock cannot establish non-inclusion. For an expired claim or close, Steed checks the signed invocation, ledger time and history, unused payer sequence and the agreement before retiring the attempt. A fresh operation can then settle the refund. Funding, grants, beneficiary transfers and report purchases remain subject to their own reconciliation rules.
- **Alternate payment evidence.** The [observer example](examples/observer-run/README.md) uses ordinary Stellar payments with an independently signed observation. The agreement fixes its evidence source when funded. This example is available through the SDK and has a different trust assumption from contract-recorded transfers. Its optional mixed run adds an unrelated provider transfer so you can check that it earns no fee.

### Check a payment rail on Testnet

With the Testnet demo running, choose **one** command in a second terminal with the same checkout, private directory, ports and optional gateway pin. Each new rail and run-name pair funds a separate 44 Testnet XLM agreement, plus a 0.01 XLM report and network fees.

| Report     | Command                                                          |
| ---------- | ---------------------------------------------------------------- |
| x402       | `bun run test:testnet x402 review-x402 --confirm-testnet-writes` |
| MPP Charge | `bun run test:testnet mpp review-mpp --confirm-testnet-writes`   |

Both commands check the 3 XLM claim and 1 XLM correction. Add `--pause-after-claim` to inspect the first receipt. Resume without that flag before the ten-minute work deadline. After an interruption, reuse the same rail, name and directory so the CLI can look up the original command. The private checkpoint requires the original one-hour guest session. Save the exported `receipt-<id>.json` files and public deployment manifest for later verification.

To test competing claims and repairs, `bun --no-env-file scripts/quality/compete.ts race-01 --confirm-testnet-writes` funds a separate x402 agreement at the same cost. Reuse the original name to resume. The check verifies four transfers and two fee payments even when several requests compete for each revision.

### What happens if a worker stops mid-payment?

In a separate [restart exercise](scripts/quality/restart/README.md), the worker stopped as soon as Stellar Testnet accepted a claim, before it saved the result. Its replacement looked up the original hash with new submissions disabled. It confirmed [one 100 XLM payout in ledger 6410423](https://stellar.expert/explorer/testnet/tx/97481ba3ad83b2b46754a67d7fc7cac82b7eb7d2c6aadc02abf79f70d2facf7b) and a closed agreement at revision 1. The offline version also tests a delayed confirmation.

### What can change after funding?

A sponsor can use the [funding gateway](packages/provision/README.md) to change the admission rule for future agreements. The rule has no custody. Settlement and proof verification stay fixed for funded agreements. Direct sponsorship remains available.

In one Testnet run, the [first claim](https://stellar.expert/explorer/testnet/tx/8e5830d6cb59f23e901d6706029f1b486b8028a86aa415fb895b2a06f5ad4843) paid 3 XLM. Two separate Testnet keys [proposed](https://stellar.expert/explorer/testnet/tx/2ace0baa2f5cd7bc53b1cec59b3a1f0c98507132028e55eacc7e97eb777501af) and [activated](https://stellar.expert/explorer/testnet/tx/54704a7ea56d8be452a7ea4e681fdd0ee0008fcd6d266554079b6e5b76855a24) a stricter minimum filing period for new payments. The original agreement [paid its final 1 XLM](https://stellar.expert/explorer/testnet/tx/3ba22d14e0b20b2d13f21fdfc8640c2215f99802c0724e32e7cc92f7d0b12d79) after the fourth transfer, under its original terms.

The [policy change reader](examples/policy-change/README.md) checks all three proofs without a wallet. Add `--network` to independently verify the nine public transactions behind this example.

```sh
bun --no-env-file --no-install examples/policy-change/index.ts --network
```

## How the decision works

The [settlement contract](contracts/settlement) holds the reserve and pays only the increase in proven entitlement. It rejects a stale revision. After the claim window closes, the unearned balance can return to the sponsor. A correction can cover missing work. It cannot rewrite signed flight history.

The browser uses a [worker](packages/prover-worker) and [Groth16 circuits](circuits/README.md) to prove a policy result. The [Soroban verifier](contracts/verifier) checks the claim with its public inputs. The [receipt SDK](packages/sdk/README.md) lets a reviewer check the evidence without operating the app. The [receipt example](examples/verify-receipt/README.md) explains offline and network checks.

**Trust boundaries.** A proof checks the supplied evidence. A simulated dock signature only attests to the simulation. The observer introduces a trusted signer. Private views contain operational data such as the sampled route, roster and invoice mapping. The service processes that data. Receipt JSON omits those records. Public examples illustrate the route and invoice error with synthetic data. The proof checks 16 samples or counts matched tickets. It does not certify a continuous flight path or verify invoice rows. Stellar exposes addresses, amounts, timing, commitments and signatures. A `pay_once` call discloses the paid ticket index, recipient and salt. The observer example puts a ticket digest in a public memo. Paid tickets can be linked to recipients. The proof setup had a single local contributor and is for testing only. This code has no production security audit.

## Reproduce the checks

The [synthetic account exercise](examples/account-check/README.md) tests a backup passkey, replacement of the first owner and recovery of the same funded case. The default fixtures run offline. The optional Testnet exercise uses separate software credentials and a private retry journal.

| Command                                                             | Scope                                                                                                                         |
| ------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `bun run typecheck` · `bun run lint` · `bun test`                   | TypeScript, Biome and workspace tests                                                                                         |
| `bun run contracts:test`                                            | Rust unit tests and compiled Wasm against proof vectors                                                                       |
| [`bun run test:browser --check`](scripts/quality/browser/README.md) | Check browser-test setup without launching a browser. The full journeys require the compiled local app and browser binaries.  |
| `bun run test:host` then `bun run test:journeys`                    | Build the local host before testing concurrent sessions, recovery, privacy and accounting                                     |
| `bun --no-env-file scripts/quality/demo.ts`                         | Production build and both guest paths in a fresh checkout after `test:host`                                                   |
| `bun run test:postgres`                                             | Disposable PostgreSQL integration checks with local PostgreSQL 18 tools                                                       |
| `bun packages/prover-worker/scripts/browser.ts --bench --vectors`   | Run `bun run proofs:build` first. Open the [browser benchmark](circuits/README.md#run-the-frozen-release) at the printed URL. |

The [flight deadline checks](scripts/quality/window/README.md#file-a-delayed-handoff-or-leave-it-missing) allow 50 seconds for work and another 90 for filing. When the dock record never arrived, the [entire 100 XLM returned](https://stellar.expert/explorer/testnet/tx/b085071bc47e8faafe0ffd95d87ddf84b83c6f98818824c986ab5855431dc0df). In a second flight, the handoff occurred at 18 seconds. The sponsor [revoked future authority](https://stellar.expert/explorer/testnet/tx/c58739a4d8eb752441473e863fe7791164a8f482938fa5f2e63968888ff66f37) at 25 seconds. The [original handoff was filed](https://stellar.expert/explorer/testnet/tx/42484f79b1e09fe63523d594bf644a9ac9d27eda84571c3404b757d7cd3f49fd) at 60 seconds, earning the operator [75 XLM](https://stellar.expert/explorer/testnet/tx/fde721fe0bc2cec93b5a04d3b9bf4e6d5e6d303c221151a7e1b3702547907c9e). The route bonus of [25 XLM returned](https://stellar.expert/explorer/testnet/tx/ba2eaebb0e3236ce4472b48f676645c0245bc03ab962335073479c28fdaca293) after the filing window closed. Both checks use synthetic evidence and valueless Testnet funds.

The [short Testnet payment checks](scripts/quality/window/README.md) exercise two deadline outcomes. The [missing fourth transfer](https://stellar.expert/explorer/testnet/tx/19cd135c04b8473287e01d4946a8010c99653afc848e9cefcb15d69381bd555d) returned 10 XLM principal plus 1 XLM fee to the sponsor. When the [fourth transfer landed but its proof was never filed](https://stellar.expert/explorer/testnet/tx/1e3b0081ec7cc52114f9184b616ec7c8aaeb8f0d222dd6b4316302da4735053d), only 1 XLM returned. The test CLI uses 120 seconds for work and 60 for filing.

See the [hosting guide](infra/README.md) for the separate read-only web build, PostgreSQL service configuration and worker delivery. The [Bay scene notes](packages/bay-scene/README.md) describe the terrain and simulated sites. Run `bun examples/telemetry-run/index.ts` for a [synthetic MAVLink log](examples/telemetry-run/README.md) that exercises both outcomes and rejects a missing reading. The simulation provides no flight clearance or navigation advice.

## License

The independent core contracts and SDK use Apache-2.0. The app, proving code and other original work use GPL-3.0-only unless listed separately. See [component licenses](LICENSE), [third-party notices](THIRD_PARTY_NOTICES.md) and [dependency licenses](LICENSES/Dependencies.txt).
