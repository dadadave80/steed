# Synthetic account recovery

Run the offline fixtures from the repository root with Bun 1.5.0.

```sh
bun --no-env-file --no-install test examples/account-check/index.test.ts examples/wallet-check/index.test.ts
```

The commands below **write to Stellar Testnet**. They require Steed’s local Testnet API at `http://127.0.0.1:4321`, origin `http://localhost:4320`, passkey sponsorship, and the matching public deployment and pin in the project’s default provisioning directory. Each synthetic owner uses a separate generated software credential. This exercises the account protocol without a personal authenticator, browser or wallet.

For a new funded case with a gateway, export the independently reviewed `STEED_FUNDING_GATEWAY` in the calling shell as `contract-address:gateway-wasm-hash:policy-hash`. Use the operator’s approved pin. Never copy it from the API response. Leave the variable unset for direct sponsorship. The command checks the original transaction against the saved route after a rollout and reports `mission.sponsorPolicyHash` (`null` for direct funding). An accepted case needs no new pin to close.

```sh
# Check owner changes only.
bun --no-env-file --no-install examples/account-check/index.ts --confirm-testnet-writes

# Check owner changes and one sponsored 100 XLM delivery agreement.
bun --no-env-file --no-install examples/account-check/index.ts --confirm-testnet-writes --with-funded-case recovery
```

Choose one command. Each funded name starts a separate account and case. Keep the same checkout, name, deployment, database and private journal for retries. The journal under `~/.config/steed/testnet/` contains synthetic keys, signed requests and temporary session data. Keep it private and outside Git.

If a passkey request is interrupted, rerun the same command with its original private journal. The check tries the saved request ID first. A request that never reached submission stays pending until the service can retire it. A confirmed retirement stops the command without issuing another request. Rerun it explicitly for a new approval. Keep the original guest session for initial setup.

The funded check signs and revokes the mission with the original owner, then replaces that key. It checks that the retired key cannot sign in, its guest cannot open the private case and the previous session is rejected. Both surviving owners must independently reopen the same case. A stale session reported as `expired` was checked too late to establish early invalidation.

On `awaiting-refund`, rerun the identical command after the printed deadline, normally 15 minutes from funding. The replacement owner requests closure if needed. The check verifies the existing or new receipt against Testnet for a full 100 XLM refund and zero payout. Run within 24 hours of closure while the private case is retained. The normal funded path has four owner changes and four settlement transactions. The sponsor covers Testnet network fees separately.
