# Passkey sign-in and account lookup

On the original Steed Testnet site, open **Account and access** and choose **Sign in with a passkey**. If automatic credential lookup fails, expand **Recover on another device**, enter the smart account address beginning with `C`, and sign in with an enrolled owner passkey. Either owner has full control. A backup must have been enrolled before losing the original key.

An SDK client uses `accounts.signIn()` for credential discovery or `accounts.signIn({ address })` for account lookup. The latter reads active owners for that address and matches the exact credential returned by the authenticator. The challenge never lists the account’s credentials. It is single-use, expires after two minutes and is bound to the requesting session.

Both paths require a fresh WebAuthn assertion with user verification on the original relying party, the expected owner rule when supplied, a current on-chain owner check, and a successful counter update. Steed rechecks the verified owner record before upgrading the session.

Both lookup paths use the same authoritative SQL store. Providing the address can help when the credential lookup alone fails. It cannot restore a deleted or revoked owner, bypass the device’s passkey picker, recover across a Testnet reset, or sign in while the store or ledger check is unavailable.

Run `bun test packages/auth-service/test/address-login.test.ts` from the repository root to exercise both lookups with temporary credentials, in-memory SQLite and simulated ledger responses.
