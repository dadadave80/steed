# Steed SDK

This Apache-2.0 workspace package exposes unsigned contract actions and independent receipt checks. Use Bun 1.5.0 with the repository lockfile. The three exports are browser-compatible TypeScript ESM. A bundler resolves their workspace dependencies.

| Import             | Use                                                                           |
| ------------------ | ----------------------------------------------------------------------------- |
| `@steed/sdk`       | Agreement actions, public reader, contract ABI and verifier interfaces        |
| `@steed/sdk/check` | Bounded archive parsing and independent proof, accounting and ledger outcomes |
| `@steed/sdk/rpc`   | Read-only Stellar Testnet job, deployment and transaction checks              |

| Wallet import              | Use                                                                                 |
| -------------------------- | ----------------------------------------------------------------------------------- |
| `@steed/sdk/dispatch`      | Derive a budget, read state, review actions and check a pending transaction         |
| `@steed/sdk/dispatch-work` | Check a budget job, pay a ticket or claim a proven fee                              |
| `@steed/sdk/direct-close`  | Return unearned funds to the agreement’s original sponsor after the filing deadline |

## Read a receipt

Set `origin` to the running service's web origin, such as `http://localhost:4310`, without a trailing slash. Set `publicId` from a receipt that service issued at `/r/<publicId>`. Use the parsed JSON object from an independently trusted deployment manifest as `pin`. For a saved gallery example, use [the JSON file check](../../README.md#verify-a-result-in-a-minute). A fresh service has no record of those IDs.

```ts
import { reader } from "@steed/sdk";
import { checkArchive } from "@steed/sdk/check";
import { testnetRpc } from "@steed/sdk/rpc";

const archive = await reader(origin).archive(publicId);
const settlement =
  pin.network === "testnet"
    ? testnetRpc("https://soroban-testnet.stellar.org", pin).settlement
    : undefined;
const checks = await checkArchive(archive, { pin, settlement });
console.log(checks);
```

The rehearsal reports `ledger: "local"`. A Testnet pin enables read-only RPC checks of each revision and identifies superseded claims as historical. Both paths report a claim's proof as unavailable until you pass a `proof` callback. The [Bun example](../../examples/verify-receipt/README.md) supplies the GPL-3.0-only adapter. If you have only a later revision, `parseArchive` accepts it by itself and `checkArchive` reports incomplete accounting when it requires an earlier claim.

## Build an agreement action

Use the funded plan, including its original nonce, sponsor, owner, operator, worker, source, policy commitment and windows. Ticket commitments are empty for a mission and contain four unique digests for payments. All reserves and transfers use integer stroops. A payment recorded by the contract reserves principal separately. A payment observed outside it leaves principal with its provider.

```ts
import { agreementActions, toInvocation } from "@steed/sdk";
import { ledgerTimestamp, testnetRpc } from "@steed/sdk/rpc";
import { rpc } from "@stellar/stellar-sdk";

const server = new rpc.Server("https://soroban-testnet.stellar.org");
const ledger = testnetRpc(server, pin);
const job = agreementActions(pin, plan);
const snapshot = await ledger.readJob(job.id);
const now = ledgerTimestamp((await server.getLatestLedger()).closeTime);
const state = job.at(snapshot, now);

const action = state.claim(proofBundle);
const { method, args } = toInvocation(action);
```

The last two lines check the public statement and prepare a contract invocation. A caller must still verify the proof and obtain any necessary authorization. Only a successful contract transaction can change balances. Use `await state.proveClaim(adapter, input)` to produce and verify a new proof before encoding it. Reload the job after every transition. The [typed example](examples/lifecycle.ts) needs only a read connection, pinned manifest, funded plan and ledger close time.

| Method                                          | Purpose                                                                                                             |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `job.approve(expires, now)`, `job.fund()`       | Approve the exact terms, then fund from the sponsor. Use a separate approval if the owner differs from the sponsor. |
| `state.seal({ root, at, sensor, dock })`        | Attach signed simulated flight and handoff evidence once.                                                           |
| `state.payOnce(index, to, salt)`                | Open a zero-based ticket against its funded commitment. A duplicate or substituted destination is rejected.         |
| `state.observe({ root, at, count, signature })` | Advance a separately attested observation. The source is fixed at funding.                                          |
| `state.claim(bundle)`                           | Prepare a claim for this context and revision. The contract derives the amount.                                     |
| `state.revoke()`, `state.close()`               | Revoke new work or return unearned reserves after the filing deadline.                                              |
| `job.get()`, `job.receipt(revision)`            | Encode read calls. The RPC reader can also read persistent slots without an account.                                |

Catch `ActionError` for input and state problems. Its stable `code` and short message identify a recovery step. `contractError(code)` maps known Rust errors after the caller identifies the settlement contract as their source. Unknown codes remain unmapped. On stale state, reload before preparing another action. On uncertain transaction status, query the original hash and the current job before attempting another payment.

## Verify a known transaction

`ledger.confirmSettlement(hash, action)` returns the exact stored row, current job and confirmed transaction coordinates. It validates the Testnet network ID, native asset, core and verifier Wasm bytes, immutable settings, both deployed verification keys, job terms, and receipt revision. It checks the transaction hash, direct invocation, success preimage, committed metadata, job transition, stored result, settlement event, native transfer and both operation-level balance changes. For a fee bump supply the outer hash. The event index is zero-based within the sole operation’s event array.

Verification trusts the independently selected RPC for ledger data and the caller’s pinned deployment for contract identities and code digests. RPC outages, resets and gaps in retained history produce an unavailable status.

Testnet’s public RPC keeps transactions for about seven days. After that, `ledger.settlement(receipt, pin)` compares the receipt with the row and job the contract still stores. A full match returns `recorded`, never `confirmed`. It covers the amounts, outcome, evidence root, terms, revision, ledger and close time. It cannot cover the transaction hash, the event index or the submitted proof. Show users that the hash was not checked. Pass a `proof` callback too, because `recorded` with `proof: "unavailable"` says nothing about the proof in the file. Any stored field that disagrees returns `mismatch`. `checkReceipt` reports the weakest result in the chain. `confirmSettlement` still requires the transaction. Contract storage also expires unless someone extends it. Archived or restored storage leaves the status unavailable.

A lookup must never choose its RPC or release from an untrusted archive. See Stellar’s [transaction lookup](https://developers.stellar.org/docs/data/apis/rpc/api-reference/methods/getTransaction), [ledger entries](https://developers.stellar.org/docs/data/apis/rpc/api-reference/methods/getLedgerEntries) and [asset events](https://github.com/stellar/stellar-protocol/blob/master/core/cap-0067.md).

## Review a budget action

Use the Testnet deployment pin you independently trust and the owner’s public G address. This example simulates a 44 XLM deposit to an existing budget. It stops before signing. Amounts are integer strings in stroops, with 10,000,000 stroops per XLM.

```ts
import { dispatchAddress, dispatchBudget } from "@steed/sdk/dispatch";

const budget = dispatchAddress(pin, owner);
const desk = dispatchBudget(pin, budget);
const snapshot = await desk.read();
const request = await desk.prepare(owner, { method: "topUp", amount: "440000000" });
console.log(snapshot.balance, request.address, request.summary, request.feeStroops, request.expiresAt);
```

The owner can deploy, deposit, grant, stop, cancel and withdraw. A grant fixes the dispatcher, job plans, expiry and gross spending cap. The dispatcher launches a named slot in that generation. Refunding a job never replenishes its grant. See the [runnable budget example](../../examples/dispatch-budget) for the complete sequence.

Show the action, Testnet network, wallet, destination, amount, fee and expiry before asking a wallet to sign `request.xdr`. Keep the original request in memory. Call `desk.checkSigned(request, signedXdr)` and let the user explicitly confirm `desk.submit(request, signedXdr)` once. Save only the transaction hash for reconciliation. If a response is lost, use `transactionState(hash)` from the same import. Treat `"unknown"` as unresolved. Re-read the job and budget to verify effects before preparing any further action.

Use `budgetWork(pin, budget.address)` to read a job and prepare its `pay_once` or `claim` action. Keep recipient salts and private plans off public services. To close an expired job without the Steed worker, call `directClose(pin)` for a release job or `directCloseForBudget(pin, budget.address)` for a budget job. Supply the expected budget independently. Call `read(id)` first, then `prepare(signer, id)` when eligible. The same review, signature and submission steps apply. The caller pays the network fee and cannot redirect the refund.

## Exercise an extension

[inspection-policy.ts](examples/inspection-policy.ts) demonstrates a third policy for three temperature checkpoints. The exercise uses a transparent report and runs entirely off-chain. The generic `evaluatePolicy(expected, adapter, input, context)` checks the expected registration, binds the context and invokes the adapter’s verification function. A test also attempts to use that registration with a funded v1 job and checks that it fails before the adapter sees any private input.

**Version 1 accepts only the registered mission and payment verifiers.** A genuinely new predicate needs a reviewed verifier, an approved deployment registration and a newly funded agreement. Calling an adapter cannot grant that authority.

```sh
bun run --bun tsc -p packages/sdk/tsconfig.json
bun test packages/sdk examples/verify-receipt
```

The package tests build all six browser exports, inspect the resulting package metadata, exercise both applications and check altered XDR responses locally. The GPL example adds real proof generation and verification in a fresh Bun process. No test in these directories sends a transaction.
