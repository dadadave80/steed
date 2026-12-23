# A classic Stellar payment run

A provider sends three ordinary 10 XLM payments to synthetic beneficiaries. A read-only observer checks each confirmed operation and signs the cumulative record. The sponsor’s agreement releases 3 XLM of its 4 XLM service fee. The separate repair command authorizes only the missing fourth payment, proves all four records and releases the final 1 XLM.

The contract holds the fee reserve. The provider controls its own principal, so receipt `principal` is `null`. An unspent transfer stays with the provider. A payment already sent remains final even when the filing window closes.

## Try it offline

From the repository root with the pinned Bun release, run

```sh
bun install --frozen-lockfile
bun test examples/observer-run
bun examples/observer-run/index.ts --help
```

The tests use disposable local keys, real signed envelopes, observer statements, Groth16 proofs and a separate receipt verifier process. RPC responses are simulated. No faucet, existing credential or network access is needed to run the installed tests.

## Connect an authorized Testnet release

Use the private directory from the Steed provisioner, outside a Git checkout and accessible only to its owner. Use one durable copy of the journal per release. Avoid concurrent use of the same signing accounts by other services, which can compete for account sequence numbers. A separate synthetic release works well for this example.

If the project already has an approved release, set `STEED_TESTNET_DIR` to its directory and run the read-only check.

```sh
export STEED_TESTNET_DIR="$HOME/.config/steed/observer-example"
bun packages/provision/src/cli.ts check
```

If you need a new release, the following commands build and inspect local Wasm, provision disposable accounts and contracts on **public Stellar Testnet**, then check the resulting deployment. Provisioning writes to Testnet and requests faucet funding. It requires the Stellar CLI and the project’s Rust toolchain.

```sh
bun run contracts:build
bun packages/provision/src/cli.ts inspect
bun packages/provision/src/cli.ts provision --confirm-testnet-writes
bun packages/provision/src/cli.ts check
```

Compare `deployment.sha256` with the trusted release digest. You can set `STEED_TESTNET_PIN` to that public digest to require a particular release. The local loader validates the journal, public deployment manifest and saved pin. An explicit `--directory` selects a local packet.

For a server packet, provide `STEED_TESTNET_CONFIG` through the operator’s secret manager and `STEED_TESTNET_PIN` through a trusted release channel. Use `STEED_TESTNET_DIR` for persistent private state and omit `--directory`. The packet grants signing authority. Keep it out of source control, browser environments, command arguments and logs. The provisioner’s `export` command writes `server.env` privately. Receipt verification needs neither that file nor signing access.

## Make the payments

All changes require `--confirm-testnet-writes`. Use the same run name and directory for the whole agreement. Each new name with `initial` starts a new budget. The default name is `demo`.

```sh
bun examples/observer-run/index.ts initial --run case-01 --confirm-testnet-writes
bun examples/observer-run/index.ts status --run case-01
bun examples/observer-run/index.ts repair --run case-01 --confirm-testnet-writes
```

| Command   | Provider transfers to date | Fees released | Fees held |
| --------- | -------------------------: | ------------: | --------: |
| `initial` |                     30 XLM |         3 XLM |     1 XLM |
| `repair`  |                     40 XLM |         4 XLM |     0 XLM |

All amounts are Testnet XLM. Network fees are additional. The operator gets the current settlement hash and the saved archive filename. New claims require a matching pinned release, valid observer signatures and proof, matching fee deltas, a confirmed transaction and the latest ledger revision. The independent SDK checks every earlier claim in the archive. `status` reruns proof and accounting checks offline and restores the latest export. It reports ledger availability and freshness as unknown or unavailable.

The work window is ten minutes from funding. Filing remains open for another five minutes. `workEnd` and `claimEnd` use Unix seconds. To return a held fee after filing ends, use

```sh
bun examples/observer-run/index.ts close --run case-01 --confirm-testnet-writes
```

## Include an unrelated payment

Use `--mixed` and a fresh explicit run name to authorize **one additional 0.1 Testnet XLM transfer** on `initial`. Its network fee is extra. The provider sends it from its own worker account to the provisioned synthetic report-buyer account between stipends two and three. This is an ordinary native transfer. It does not purchase a report, call a machine-payment service or use the sponsor’s fee reserve.

```sh
bun examples/observer-run/index.ts initial --mixed --run mixed-01 --confirm-testnet-writes
bun examples/observer-run/index.ts status --mixed --run mixed-01
bun examples/observer-run/index.ts repair --mixed --run mixed-01 --confirm-testnet-writes
```

| Command   | Confirmed records | Stipends matched | Stipend principal | Other principal | Total provider payments | New service fee | Fee held |
| --------- | ----------------: | ---------------: | ----------------: | --------------: | ----------------------: | --------------: | -------: |
| `initial` |                 4 |                3 |            30 XLM |         0.1 XLM |                30.1 XLM |           3 XLM |    1 XLM |
| `repair`  |                 5 |                4 |            40 XLM |         0.1 XLM |                40.1 XLM |           1 XLM |    0 XLM |

The totals exclude network fees. In a normal mixed run, initial funding, four classic payments, observation and settlement take seven transactions. Repair takes three more for the last stipend, observation and settlement. The contract reserves 4 XLM for service fees. It never holds provider principal.

The observer checks each confirmed operation and signs all the records in ledger order. The proof compares those records with the original four stipend tickets. Compare `claimedRecords` with `matchedRecords` and `latestDeltaXlm` in the command output. The extra transfer earns 0 XLM. Portable receipts disclose the evidence count, outcome and fee amounts. Payment references, destination, amounts for individual provider transfers and the roster stay out of the export. Stellar transactions remain public.

Keep the same name, directory and `--mixed` flag on retries, status checks and close. The journal rejects attempts to switch modes. A pending transfer appears under `pending` and stays out of the confirmed totals until its original hash resolves. If the work window ends early, only completed eligible stipends can earn fees. After filing ends use `bun examples/observer-run/index.ts close --mixed --run mixed-01 --confirm-testnet-writes` to return the unearned fee balance.

## Audit a completed payment run

The local operator can reconcile a completed `initial` and `repair` run against Stellar Testnet. Stop other commands using this journal first. Use the original private provisioning directory and the same run name and mode.

```sh
bun --no-env-file --no-install examples/observer-run/audit.ts \
  --directory "$STEED_TESTNET_DIR" --run mixed-01 --mixed --network
```

For the four-stipend example, omit `--mixed` and use its original name. The command requires `--network` and a local directory. It loads the local test release to unlock the journal and check the provisioned roles. It opens SQLite read-only and never signs, submits, simulates, retries payments or writes an archive. Testnet RPC receives public lookup identifiers, including transaction hashes. Those queries can be correlated. Neither the private roster nor ticket openings are sent to RPC.

The checker validates the observer's signed cumulative record and both receipt proofs, then compares the two claims and all referenced payments with the funded agreement and ledger results. It checks the worker signature, memo, recipient, native amount, operation identity, ordering, time limits and both account balance changes. The report contains aggregate totals only.

| Check          | Mixed run result in Testnet XLM                                              |
| -------------- | ---------------------------------------------------------------------------- |
| First claim    | 4 observed, 3 matched, 30 in stipends and 3 earned                           |
| Final claim    | 5 observed, 4 matched, 40 in stipends and 1 additional fee                   |
| Provider debit | 40 in stipends plus 0.1 unrelated plus actual fees for five classic payments |

`paymentFeesStroops` sums the five transaction results in mixed mode or four in standard mode. `totalDebitXlm` covers those payments and their network fees only. Sponsor funding, contract calls and unrelated account activity fall outside this total. The audit covers the signed records for this run. It cannot establish that the provider never sent any other transfer.

Exit 0 with `ledger: "confirmed"` means the checks passed. Exit 1 means an incomplete, busy, inconsistent or unreadable run. Exit 2 means RPC or transaction history was unavailable. Exit 64 indicates unsupported options. On failure the stage identifies the local journal, provider payments or settlement claims without revealing a payment reference. Use the existing public receipt verifier for proof-only checks when ledger history expires.

## Resume and verify

After interruption, repeat the same command and name. A reclaimed lease can take up to 45 seconds after a crash. Pending transactions back off for up to 120 seconds. The encrypted journal saves the proof and exact payment intent before submission. A lost reply is reconciled by the original transaction hash. An unresolved transfer blocks a replacement and the refund until its outcome can be checked. Keep the journal and avoid switching directories or run names to retry.

If work expired during a partial run, repeat the interrupted command while filing remains open. The observer can still submit the timely prefix. After filing ends, use `close` to return unearned fees. A lost funding response must first be reconciled with `initial`. Network history can expire, so preserve receipts and verify promptly.

The portable file is under `<private directory>/observer/<pin>/<archive>`. Only the receipt archive and the public deployment manifest are needed for [independent verification](../verify-receipt/README.md). Obtain the trusted manifest separately. With `RECEIPT` and `PUBLIC_MANIFEST` set to those file paths, run either check.

```sh
bun examples/verify-receipt/index.ts check --file "$RECEIPT" --pin "$PUBLIC_MANIFEST"
bun examples/verify-receipt/index.ts check --file "$RECEIPT" --pin "$PUBLIC_MANIFEST" \
  --rpc https://soroban-testnet.stellar.org
```

The archive excludes the private roster, ticket openings, payment references, witness and signing material. Stellar still exposes the classic transfers, addresses, amounts, memo commitments and timestamps. This example trusts the registered observer for payment facts. The observer, payer and relayer use distinct keys under one disposable operator packet. The proofs use the project’s test-only setup.
