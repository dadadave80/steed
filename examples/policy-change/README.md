# Review the change from admission v1 to v2

A Testnet sponsor funded a four-payment agreement under v1. The operator earned 3 XLM. The proposer cancelled the first attempt to replace the funding policy. A separate approver activated the second proposal 80 seconds after it was made. The existing agreement then paid exactly 1 more XLM, and a new simulated delivery funded under v2 earned 100 XLM.

Run from a trusted checkout with Bun 1.5.0. Install the workspace dependencies once with `bun install --frozen-lockfile`. The reviewer needs no wallet, signing keys, contract build, app server or environment file.

```sh
bun --no-env-file --no-install examples/policy-change/index.ts
bun --no-env-file --no-install examples/policy-change/index.ts --network
```

## What the two checks establish

**Offline** checks the pinned public files, verifies three Groth16 proofs with the committed verification keys, and checks receipt continuity, amounts and the recorded chronology. `ledger: "unchecked"` means gateway admission, signatures, transaction timestamps and transfers still require independent ledger evidence.

**With `--network`** the command makes read-only calls to Stellar Testnet RPC. The `networkScope` field describes the nine transactions it looks up. Only `ledger: "confirmed"` means all nine checks passed.

- **Two funding transactions** moved 44 XLM from the sponsor under v1 and 100 XLM under v2. The reviewer checks the fixed gateway code, the child's executable reference and each funding transaction's own expected policy hash.
- **Four governance actions** cover the first proposal, its cancellation, the second proposal and its activation. The reviewer checks the proposer and approver signatures, exact contract calls, events, updated state, activation window and tag change.
- **Three fee claims** paid the provider 3 XLM and then 1 XLM, and the delivery operator 100 XLM. The SDK checks the core, verifiers, revisions and token effects for those claims.

**Beneficiary principal** rose from 30 to 40 XLM. `payment.principalSource` tells you where the figures came from. Offline, the reviewer checks the counts and amounts in the receipts. With ledger confirmation, the SDK also compares both settlement rows against the [contract registry](../../contracts/settlement/src/lib.rs), which recorded three payments and then four at 10 XLM each. The reviewer does not fetch the individual `pay_once` transactions or independently check each recipient. `chargedStroops` covers network charges for the nine listed transactions only.

To inspect continuity in the [payment archive](fixtures/gateway-payment-2.json), compare `history[0].agreement` with `receipt.agreement`. The ID, terms hash, policy root, verifier and deadlines stay identical across activation.

| Public record                                                                                                                   | What to check                                                                                                                   |
| ------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| [Funding under v1](https://stellar.expert/explorer/testnet/tx/e6dff9e29fe24804d082c111078f6eadfcfdbaa8aa1ac7bc3a6f55b40efcef59) | Sponsor to core, 40 XLM principal and 4 XLM fee reserve                                                                         |
| [Payment receipts](fixtures/gateway-payment-2.json)                                                                             | Ledger 6399043 paid 3 XLM in fees. Ledger 6399071 added 1 XLM on the same agreement                                             |
| [Policy history](fixtures/history.json)                                                                                         | Revision 1 was cancelled. Revision 2 went from proposal at ledger 6399048 to activation at 6399064, after the 60-second minimum |
| [Funding under v2](https://stellar.expert/explorer/testnet/tx/b54eeb90f5567c29ca2ae1577fcd76632f6349c072e620bd5e3f234f8ec416db) | Sponsor to core, 100 XLM fee reserve                                                                                            |
| [Delivery receipt](fixtures/gateway-mission.json)                                                                               | Ledger 6399085 paid 100 XLM after a compliant simulated flight                                                                  |

The [gateway pin](fixtures/funding-gateway.json) fixes the three public roles, addresses and Wasm hashes independently of the receipts. The [settlement pin](fixtures/deployment.json) identifies the core and its two verifiers. The [child policy](../../contracts/admission-v2/src/lib.rs) raises the minimum payment filing window to 60 seconds. Both recorded agreements use 300 seconds for filing. These transactions demonstrate continuity across activation. The [gateway tests](../../contracts/gateway/src/test.rs) exercise the shorter filing boundary.

The setup is test-only. Public RPC history can expire and Testnet can reset. Exit 0 means the requested checks passed. Exit 1 indicates a mismatch or invalid local material. Exit 2 means required history or RPC data was unavailable and the ledger result remains unconfirmed. Exit 64 means invalid arguments. The reviewer never submits, simulates or retries a transaction.

Run the offline tests with `bun --no-env-file --no-install test examples/policy-change`. The tests use disposable local signers and mock ledger responses for governance and fee checks.
