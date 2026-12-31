# Run and check a whole shipment from code

This example is Steed's own sample. One script plays the shipper, three carriers and four stops with new keys on Stellar Testnet. The companies, goods, boxes, seals and loggers are made up. The money is free test XLM and is worth nothing. The contract is not audited, and the proving key comes from a test setup.

The shipper locks 235 XLM in three waybills. The box stays sealed on trips 1 and 3. On trip 2 it is opened half way. Carrier B then claims the bonus anyway, in two ways: it changes the answer, and it proves invented readings. The contract must refuse both with error 307. The real proof then sends that bonus back to the shipper.

| Trip | Carrier | Pickup | Delivery | Bonus | Ends                          | Carrier gets |
| ---- | ------- | -----: | -------: | ----: | ----------------------------- | -----------: |
| 1    | A       |     10 |       50 |    20 | Proven sealed and cold        |           80 |
| 2    | B       |     15 |       70 |    30 | Proven opened or out of range |           85 |
| 3    | C       |      5 |       25 |    10 | Proven sealed and cold        |           40 |

## Look without sending

Use Bun 1.5.0 at the repository root, after `bun install --frozen-lockfile`. The tests use no network.

```sh
bun --no-env-file test examples/shipment
bun --no-env-file examples/shipment/index.ts --check
```

`--check` reads the contract from the public Testnet RPC and makes both proofs of trip 2 on your machine. It sends nothing.

## Run it

This sends 15 transactions to Stellar Testnet and asks the public faucet for money once. Two of the 15 are the false claims, and they fail on purpose. Everything sent is public.

```sh
bun --no-env-file examples/shipment/index.ts --confirm-testnet-writes --dir "$HOME/steed-example"
```

The folder must be outside Git. The script creates it for you only, and keeps the new keys there. Do not share it.

If the run stops, use the same command with the same folder. Every transaction's hash is written to disk before it is sent, so the script looks up what it sent first. It sends a step again only when the ledger shows that the earlier one can no longer land. Each pickup, delivery and proof has an hour or more. After that, a stopped run may need a new folder.

The run ends with the amounts it read from the ledger, which must be these:

```
A 80, B 85, C 40, shipper 30, contract 0
```

Then it prints the shipment's link and how long Stellar keeps the waybills.

## Check a link

```sh
bun --no-env-file examples/shipment/index.ts --link '<link>'
```

This asks Stellar and no Steed server. It uses `checkShipment` from [the SDK](../../packages/sdk/src/shipment-check.ts), as the shipment page does. Exit code 0 means that the shipment arrived and every answer holds.

- **The link holds one secret on purpose:** the shipment's own key, which shows that the waybills belong together. It moves no money. The link has no account key, logger key or reading in it.
- **The link stops working one day.** The contract keeps a finished waybill for about 30 days. The command prints the last ledger and an estimated date. A Testnet reset ends it sooner.
- **After about seven days one answer changes.** The public RPC forgets old events, so `hidden` becomes `cannot-check`. That row says whether the link left a waybill out.
- **Names and goods are not in the link.** It carries the hash of the order file. The order text in `index.ts` says that this is our own sample.

A proof covers the record, not the box. Nothing here shows that a real logger told the truth, and no record covers a box while it sits at a stop.
