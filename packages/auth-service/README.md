# Passkey sign-in and account lookup

On the original Steed Testnet site, open **Account and access** and choose **Sign in with a passkey**. If automatic credential lookup fails, expand **Recover on another device**, enter the smart account address beginning with `C`, and sign in with an enrolled owner passkey. Either owner has full control. A backup must have been enrolled before losing the original key.

An SDK client uses `accounts.signIn()` for credential discovery or `accounts.signIn({ address })` for account lookup. The latter reads active owners for that address and matches the exact credential returned by the authenticator. The challenge never lists the account’s credentials. It is single-use, expires after two minutes and is bound to the requesting session.

Both paths require a fresh WebAuthn assertion with user verification on the original relying party, the expected owner rule when supplied, a current on-chain owner check, and a successful counter update. Steed rechecks the verified owner record before upgrading the session.

Both lookup paths use the same authoritative SQL store. Providing the address can help when the credential lookup alone fails. It cannot restore a deleted or revoked owner, bypass the device’s passkey picker, recover across a Testnet reset, or sign in while the store or ledger check is unavailable.

Run `bun test packages/auth-service/test/address-login.test.ts` from the repository root to exercise both lookups with temporary credentials, in-memory SQLite and simulated ledger responses.

## Interrupted passkey requests

Open account access and choose **Check pending change**. Steed looks up the original operation. It never automatically submits a replacement. The tab retains only a request ID scoped to the Testnet release, workspace and account. A reload can restore that reminder. Closing the tab or blocking session storage can lose it.

Initial setup requires the original guest session. A backup, replacement or removal requires the same account and workspace. If the previous session expired, sign in with a surviving owner passkey.

When Steed is too busy to send a new account, it answers `BUSY` and nothing was sent. The device has made its passkey by then. `createSteedAccounts` keeps that passkey in memory and uses it on the next call: the service remembers the checked registration for an hour, for the same workspace only, and the device answers a fresh challenge once. No second passkey is made. Pass the same `unsent` object to share it between controllers. A page that was closed loses it, and the next try makes a new passkey.

An unused or interrupted challenge can be retired after two minutes. The service retains the challenge for one hour after expiry. A reservation that stalled before recording its transaction hash can also be retired after two minutes. A database write prevents the stalled sender from broadcasting later. The original sponsorship quota remains charged. Start a new change only after the service confirms `UNSUBMITTED`.

Once a hash is recorded, the service checks the original signed Testnet transaction and result. A missing result can establish non-inclusion only after expiry, with complete history across the submission interval and an unchanged fee-source sequence. A missing challenge, incomplete historical records, a legacy reservation with insufficient evidence or a network failure can leave the request unresolved. Keep the original operation ID for investigation. Run `bun test packages/auth-service/test/unsubmitted.test.ts` for offline checks.

## Daily limits

`DEFAULT_LIMITS` allows 48 passkey changes a day for everybody, of which 32 may be new accounts, 12 for one network address and 8 in one workspace. Three can be sent at the same time. The router asks `network` for a digest of the caller's address. Without that option, or without an address, only the other limits count. The answer of `/auth/capabilities` says whether a new account has room today, so nobody makes a passkey for nothing. Run `bun test packages/auth-service/test/quota.test.ts packages/auth-service/test/busy.test.ts` for offline checks.
