# Verify a Steed receipt

This read-only Bun example checks public receipts without an API session, account or signing key. It combines the independent Apache-2.0 SDK with the GPL-3.0-only proof adapter in this directory. The committed Groth16 release uses a test-only setup.

## Run the self-test

Use Bun 1.5.0 at the repository root. The first command requires registry access. The tests use local files, newly generated proofs and simulated RPC responses. They make no Stellar transactions.

```sh
bun install --frozen-lockfile
bun test packages/sdk examples/verify-receipt
bun examples/verify-receipt/index.ts --help
```

The test starts a second Bun process from an empty temporary directory. It verifies a real mission proof, changes its public binding and changes the payout. It also proves that adding one unrelated provider record leaves three qualifying obligations. Only the missing fourth payment earns the last 10,000,000 stroops.

## Get an archive

Copy the public ID from the end of a receipt link. Either use the app’s JSON export or run the command below. Set `ORIGIN` to the web origin without a trailing slash. It may use local HTTP on loopback. The reader sends no session cookies and follows no redirects.

```sh
ORIGIN=http://localhost:4310
PUBLIC_ID=replace_with_a_receipt_id
bun examples/verify-receipt/index.ts export --origin "$ORIGIN" --id "$PUBLIC_ID" > /tmp/steed-receipt.json
```

For a local rehearsal, the local service can supply a matching demonstration manifest.

```sh
curl --fail --silent --show-error "$ORIGIN/api/v1/public/deployments/current" > /tmp/steed-pin.json
```

For independent Testnet verification, obtain the deployment manifest for the receipt’s epoch through a trusted release channel. Save it separately as `/tmp/steed-pin.json`. Trusting two files delivered by the same unverified source lets that source choose its own contract addresses and code. The active deployment can change after a Testnet reset.

## Check the file offline

```sh
bun examples/verify-receipt/index.ts check --pin /tmp/steed-pin.json --file /tmp/steed-receipt.json
```

The checker loads the exact release manifest and public verification keys in `circuits/release`. It verifies the agreement binding, source commitment, six ordered public signals, proof and cumulative accounting. A refund carries no new proof. Its archive links the earlier claim when one exists.

The output separates `source`, `proof`, `economics`, `ledger` and `freshness`. A fresh process cannot infer ledger finality from a file. For an offline Testnet file, even a valid proof leaves `ledger` unavailable and `freshness` unknown. A rehearsal reports `ledger: local`. A bare later revision without its predecessors reports incomplete economics.

## Check against Stellar Testnet

Use a trusted provider independent of the receipt service. The following command reads from the [public SDF Testnet RPC](https://developers.stellar.org/docs/data/apis/rpc/providers). It refuses a local manifest or any other network.

```sh
bun examples/verify-receipt/index.ts check --file /tmp/steed-receipt.json \
  --pin /tmp/steed-pin.json --rpc https://soroban-testnet.stellar.org
```

To retrieve a public archive and check it in one process, replace `--file /tmp/steed-receipt.json` with `--origin "$ORIGIN" --id "$PUBLIC_ID"`.

Each linked revision is checked against its own stored row, successful transaction, settlement event, native token movement and operation-level balance changes. The latest job revision distinguishes an older valid receipt from the current one. [RPC transaction history is bounded](https://developers.stellar.org/docs/data/apis/rpc/api-reference/methods/getTransaction). After a transaction leaves that history, the checker compares the receipt with the contract’s stored row and job. A match reports `ledger: recorded` and a `note` that the transaction hash and event were not checked. Outages and archived contract storage leave the ledger status unavailable. A conflicting transaction or stored record gives a mismatch.

The observer’s signature attests to the payment records. The commitment only counts matching tickets. Public Stellar transfers can disclose destinations, amounts and times. Simulator signatures establish the source of simulated evidence. Neither type of proof validates physical hardware.

| Exit | Meaning                                                                                                                                                |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 0    | Requested checks passed, or the requested export succeeded. An offline check makes no ledger claim. Read `ledger` to tell `confirmed` from `recorded`. |
| 1    | Invalid file, release conflict, altered proof, accounting error or ledger mismatch.                                                                    |
| 2    | A required check could not finish, including an RPC outage, archived contract storage or an incomplete archive.                                        |
| 64   | Invalid command options.                                                                                                                               |
