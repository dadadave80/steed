# Recover a payout after a worker exits

From the repository root with the pinned Bun and dependencies installed, run the offline regression first.

```sh
bun --no-install --no-env-file test scripts/quality/restart/index.test.ts
```

This starts real child processes, signs synthetic transactions, generates the mission proof and exercises both immediate and delayed confirmation. A local fixture substitutes for Stellar RPC. The test makes no external requests.

## Optional Stellar Testnet exercise

Use a [completed disposable release](../../../packages/provision/README.md) reserved for this test. Stop every other process using its signers and resolve any pending transactions first. The provisioner lock coordinates cooperating local tools only. Never use a release shared with a running service.

Export `STEED_TESTNET_DIR` as the absolute path of the owner-only provisioning directory outside Git. Export `STEED_TESTNET_PIN` as its independently verified deployment digest. Leave hosted settings, the encoded configuration and the optional funding gateway unset. This test funds directly on the pinned core.

The following command authorizes one simulated clean delivery with a **100 Testnet XLM** reserve and three public transactions. Allow up to 0.1 Testnet XLM in network fees per transaction. It starts no server, creates no accounts and uses no faucet.

```sh
bun --no-env-file --no-install scripts/quality/restart/index.ts delivery-one --confirm-testnet-writes
```

The worker funds the delivery, seals the handoff and files the proof. When RPC accepts the signed claim as `PENDING` with its exact hash, that worker sends the hash to its parent and immediately kills itself with `SIGKILL`. The parent checks for a leased, broadcast claim without a saved result. The next worker opens the same private SQLite checkpoint, waits for the lease to expire and looks up the original transaction. Simulation and submission are disabled during claim recovery.

**Success** requires the original claim hash, ledger effects, a valid proof, a closed agreement and one 100 XLM payout at revision 1. The JSON summary includes the three public transaction hashes. An unverified interruption exits nonzero even if the original payment was confirmed.

If interrupted or pending, repeat the exact command promptly with the same directory, pin and name. Keep the private `restart-clean` directory intact. It holds the guest session, encrypted worker journal, checkpoint and receipt. A different name is rejected. The guest session lasts one hour and the usual filing deadline still applies. Never delete or replace a checkpoint to retry an uncertain payment.
