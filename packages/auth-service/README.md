# Passkey sign-in and account lookup

On the original Steed Testnet site, open **Account and access** and choose **Sign in with a passkey**. If automatic credential lookup fails, expand **Recover on another device**, enter the smart account address beginning with `C`, and sign in with an enrolled owner passkey. Either owner has full control. A backup must have been enrolled before losing the original key.

An SDK client uses `accounts.signIn()` for credential discovery or `accounts.signIn({ address })` for account lookup. The latter reads active owners for that address and matches the exact credential returned by the authenticator. The challenge never lists the account’s credentials. It is single-use, expires after two minutes and is bound to the requesting session.

Both paths require a fresh WebAuthn assertion with user verification on the original relying party, the expected owner rule when supplied, a current on-chain owner check, and a successful counter update. Steed rechecks the verified owner record before upgrading the session.

Both lookup paths use the same authoritative SQL store. Providing the address can help when the credential lookup alone fails. It cannot restore a deleted or revoked owner, bypass the device’s passkey picker, recover across a Testnet reset, or sign in while the store or ledger check is unavailable.

Run `bun test packages/auth-service/test/address-login.test.ts` from the repository root to exercise both lookups with temporary credentials, in-memory SQLite and simulated ledger responses.

## Interrupted owner changes

Use **Check pending change** before retrying a backup, replacement or revocation. If prompted, sign in to the same account with a remaining owner passkey. Steed checks the original operation without resubmitting it.

If the request never reached the relay, check again after the two-minute challenge expires. For one hour after expiry, the service can confirm an unused challenge belongs to that account and workspace, retire it and report `UNSUBMITTED`. Only then can you start a fresh change. Expired challenges cannot authorize a relay. The next challenge issuance prunes records past the recovery window.

A missing challenge, a consumed challenge without a recorded operation or an unavailable store cannot establish that nothing was submitted. Keep the original operation ID for investigation. Run `bun test packages/auth-service/test/unsubmitted.test.ts` for the offline recovery checks.
