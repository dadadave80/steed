# Dispatch a job from a capped budget

The owner specifies up to four exact jobs, a dispatcher, a gross spending limit and a deadline. The dispatcher chooses a slot. The contract supplies the approved terms, operator and payment commitments to the existing settlement contract. Only the owner can cancel future launches, stop work on a funded job or withdraw available funds. Every withdrawal goes to that owner.

## Verify the public run

From the repository root with the frozen Bun dependencies installed, run the following read-only check.

```sh
bun --no-env-file --no-install examples/dispatch-budget/index.ts --check
```

The [public report](report.json) lists ten transactions. The checker derives the budget address, reads the contract instances, checks the code and verifier keys, verifies the signed calls, matches both settlement rows and checks the native transfers against events and balance changes. This requires a Testnet RPC retaining those ledgers. A reset, expired state or missing history can prevent verification.

| Action                           | Movement in Testnet XLM                                       |
| -------------------------------- | ------------------------------------------------------------- |
| Deposit                          | Owner to budget, 144                                          |
| Grant                            | Gross limit of 100 across three choices worth 44, 100 and 44  |
| Launch slot 0                    | Budget to settlement, 44                                      |
| Pay one beneficiary              | Settlement to beneficiary, 10                                 |
| Prove one payment                | Settlement to operator, 1                                     |
| Stop work and close after filing | Settlement to budget, 30 unused principal and 3 unearned fees |
| Cancel and withdraw              | Budget to owner, 133                                          |

The budget held 133 XLM after the refund. Its gross commitment remained 44 XLM, leaving 56 under the cap. The 100 XLM flight was ineligible even with enough funds on hand. The 44 XLM payment job remained eligible until cancellation. Network fees are separate.

The four control results are **unsigned simulations** recorded during the exercise. Duplicate slot (208), changed recipient (7), excess commitment after refund (209) and cancelled grant (206) produced no submitted transactions. The read-only check verifies the transaction history and checks the recorded codes. A fresh exercise reproduces those simulations at the relevant points in the lifecycle.

## Create a budget with a Testnet wallet

Use a funded, single-signature Testnet account. The wallet keeps its secret. The SDK accepts a public G-address and asks for a single signature over exactly the reviewed Testnet transaction. The pinned dispatch Wasm must already be installed on Testnet.

```ts
import { deployment } from "@steed/schema";
import { dispatchAddress, dispatchBudget } from "@steed/sdk/dispatch";
import manifest from "../../apps/web/lib/samples/deployment.json";

const release = deployment.parse(manifest);
const pin = dispatchAddress(release, ownerPublicKey);
const client = dispatchBudget(release, pin);
const review = await client.prepare(ownerPublicKey, { method: "deploy" });
```

Use the independently published [Testnet deployment](../../apps/web/lib/samples/deployment.json) for the release. Show the predicted `pin.address`, owner, core, `review.summary`, `review.feeStroops`, hash and expiry. After explicit approval, ask the wallet to sign `review.xdr` on Stellar Testnet with the specified owner key. Request a signed envelope only. Keep the original review object in memory.

```ts
const hash = client.checkSigned(review, signedXdr);
// After the user confirms submission of this hash
const confirmed = await client.submit(review, signedXdr);
const state = await client.read();
```

A review expires in at most two minutes of ledger time. The SDK checks the signature, signer, exact transaction body and network before submission. If confirmation is uncertain, call `transactionState(hash)` from `@steed/sdk/dispatch` to check the original transaction. An `unknown` result can mean missing history. Keep the hash and reconcile the budget before retrying. Returning owners can derive the same address and call `read()` directly.

Use the same review and approval steps for each action. Deposit via `{ method: "topUp", amount: "440000000" }` for 44 Testnet XLM. Supply canonical decimal **stroops** strings, ledger timestamps in seconds, and the current generation in every generation-bound action. A grant takes `expected`, `dispatcher`, `expiresAt`, `cap` and complete `plans`. Each plan binds `owner` and `sponsor` to the budget, never to a wallet. Derive fresh agreement IDs and payment commitments for that budget. [The exercise](index.ts) demonstrates the full plan construction.

## Run a new synthetic example

Build the contract with the pinned toolchain from the repository root. The example checks its Wasm hash and ABI against the SDK before requesting funds.

```sh
stellar contract build --locked
bun --no-env-file --no-install examples/dispatch-budget/index.ts --confirm-testnet-writes
```

The write command uses one new Friendbot grant and disposable in-memory identities. It uploads the pinned code if absent, executes the ten actions, then prints a new public JSON report. It never overwrites the saved report. It cannot resume an interrupted run. Rerunning creates a separate budget. Only use synthetic data and valueless Testnet funds. On-chain arguments are public, including the opening and recipient of the paid ticket.
