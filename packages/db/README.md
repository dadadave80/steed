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
