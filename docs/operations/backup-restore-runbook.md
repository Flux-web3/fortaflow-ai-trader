# Runbook: backup and restore

**Never run on a hosted project so far.** Production is on the free plan, which has no managed
backup. Each run on production needs its own approval. No recovery time or recovery point is
promised.

`scripts/ops/restore-drill.sh` rehearses this on the local stack in CI: it restores into an empty
database and compares every customer table by content and every policy, trigger, constraint, index,
function and grant by definition.

## Back up

1. Run `scripts/ops/backup-gate/backup-gate.sh --production`. It dumps, restores locally, checks and
   encrypts. What it covers and leaves out is in its `README.md`.
2. Copy the `journal-images` bucket separately. **A database dump holds only its index, not the
   images.**
3. Encrypt the images too, store both off the machine, and note the date, the migration and the row counts.

A backup holds everyone's data. Limit who can open it, and delete it when it is no longer needed.

## Restore

1. Declare the incident and stop writes: pause the sync schedule. The app has no maintenance switch, so tell people not to
   enter new work.
2. **Export `account_deletion_receipts` from the current database.** They are lost otherwise, and
   people who deleted their account would come back.
3. Dump the damaged database too. It may be needed.
4. Restore into a **new, empty** database, never over the damaged one: `pg_restore -d <new>`. In a new
   Supabase project first clear the default grants on `public`, as the script does; otherwise functions
   are open to more people than before.
5. Read every error. Only the `ensure_rls` event trigger is expected to fail.
6. Run `scripts/ops/after-restore.sql` as `postgres`. It puts that trigger back.
7. Run `scripts/ops/state-fingerprint.sql` on both, if the old one can still be read, and compare.
8. Import the receipts from step 2. Run `select * from public.accounts_due_for_redeletion();` and
   delete each account again, files included.
9. Restore the images, then point the app at the new database and run the smoke test in
   `release-readiness.md`.
10. Rotate the provider keys if the cause was a compromise. Record what was lost.
