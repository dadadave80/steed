# Receipt recovery

Steed serves exact receipt revisions from `steed_receipt`. Migration 6 adds `steed_receipt_log` in the same database. A successful job writes the serving row and appends its recovery record in the same transaction. An ID collision rolls the transaction back. Services built for earlier migrations refuse to reopen the upgraded database.

The log stores the public bundle and its original serving coordinates in an authenticated, encrypted record. The deployment epoch, public ID, hashed run key, service revision and checksum support lookup and integrity checks. The service revision orders committed commands. The settlement revision stays inside the original public bundle. The log contains no private witness, raw route, roster, authorization, request body or session.

## Worker behavior

The local and hosted workers scan up to 20 IDs per maintenance pass. They checkpoint the last inspected ID in the same transaction as the page, resume after a restart and wrap at the end. A backlog gets another pass after a second. Idle workers revisit the index after a minute. A saturated pool defers recovery. An API-only process does not run maintenance.

For each ID, the worker checks the record and bundle digests. Before backfilling a legacy receipt, the runtime checks its original digest, strict public schema, deployment fields and derived current and previous public IDs. Recovery inserts missing serving rows only if the original run still exists. It leaves private evidence, command status, authorizations and the outbox unchanged. It performs no RPC reads, signing, proving or transfers.

While recovery is in progress a missing ID can return `NOT_FOUND`. If a newer logged revision is missing from the index, a latest lookup on a logged earlier revision returns `SERVICE_UNAVAILABLE`. A conflicting projection or invalid record is left intact. The worker logs a count without the IDs or bundle contents. Investigate persistent conflicts against a trusted database backup and independently verified receipt archive.

## Limits

The log recovers a missing serving row only. It cannot recreate a deleted database, lost encryption key, missing run, missing proof or an agreement settled outside the worker. If both the original row and recovery record are absent, there is no local source to replay. Keep independent backups. The log does not replace independent verification of the proof and transaction.

Terminal private run data disappears from authenticated queries 24 hours after the terminal update. Maintenance purges private run state, private events and completed effect material for the active epoch. Public receipt versions and their recovery records survive. Unresolved authorizations, including quarantined report attempts, remain available for reconciliation.

## Late machine payments

A trusted operator calls `reconcileCharge({ caseId, hash })` on the buyer’s paid service with its original store and deployment configuration. This in-process method has no HTTP endpoint. For an unresolved charge it checks the Testnet transaction, signed authorization and transfer event. A previously verified merchant receipt can be reused for the same hash. If neither source confirms the charge, the signed attempt stays in quarantine.

After the original case, signature and expiry match, the store replaces the quarantined attempt with a confirmed effect and immediately clears the signed material. The effect’s encrypted result follows the original terminal cutoff. Reconciliation never restarts that clock or restores expired data. The unique authorization reference, operation identity and confirmed phase remain for deduplication, along with the independently sealed merchant receipt. Repeating the same call after an interruption never issues another payment. Existing quarantines require explicit reconciliation in their own deployment.

## Expired fee claims

A missing transaction alone leaves its broadcast pending. The Testnet relay must establish non-inclusion and an unused source sequence before reporting `EXPIRED_UNUSED_SEQUENCE`. The journal checks the current lease, claim revision, original transaction hash, signed time limit and filing deadline against the reported ledger and local clock. A mismatch leaves the broadcast intact.

If the worker stops after persisting that rejection, its next lease finishes the failed command without rerunning the claim. This shortcut applies only when that claim is the operation’s sole effect. The scheduler can immediately process the due refund under a fresh command, including a separately verified external close. The original command key returns the same failed outcome while the run remains visible. Its transaction hash stays reserved after private data expires.

## Expired refund transactions

A Testnet refund remains due even if its signed transaction expires. Only a verified `EXPIRED_UNUSED_SEQUENCE` decision on the original close can retire an unused envelope. The observed ledger must be later than its signed time limit and the filing deadline. An unknown outcome keeps the original operation pending.

On failure the store archives the rejected transaction under its original operation ID and keeps its hash reserved. A restart after that decision completes the failure without submitting anything. After 30 seconds the scheduler can issue a fresh close under a separate operation. A second verified expiry on that run stops automatic close attempts. The run stays open until an authenticated caller explicitly requests a new close. If another payer has already closed the agreement, the service verifies and adopts that refund without a new signature. Otherwise an explicit close can submit a new transaction. Matched Stellar transaction failures retain their separate retry behavior.
