# Runbook: backup and restore

**Never run on a hosted project so far.** Production is on the free plan, which has no managed
backup. Each run on production needs its own approval. No recovery time or recovery point is
promised.

`scripts/ops/restore-drill.sh` rehearses this on the local stack in CI: it restores into an empty
database and compares every customer table by content and every policy, trigger, constraint, index,
function and grant by definition. `scripts/ops/replay-drill.ts` rehearses repeating deletions after a restore.

## Back up

1. Run `scripts/ops/backup-gate/backup-gate.sh --production`. It dumps, restores locally, checks and
   encrypts. What it covers and leaves out is in its `README.md`.
2. Copy the `journal-images` bucket separately. **A database dump holds only its index, not the
   images.**
3. Encrypt the images too, store both off the machine, and note the date, the migration and the row counts.

## Who holds backups, and for how long

A backup holds everyone's data, including `backup_20261213` while that exists.

| Rule                 | What                                                                                                         | State                                              |
| -------------------- | ------------------------------------------------------------------------------------------------------------ | -------------------------------------------------- |
| Who can open one     | Two named custodians, nobody else                                                                            | Rule approved. **Neither has been named**          |
| Passphrase           | Kept apart from the file, by a different custodian or in a different place                                   | Rule approved. Places not chosen                   |
| Log                  | Every time a file is opened, copied, moved or deleted: date, who, why, file SHA-256                          | Rule approved. Table below                         |
| Encrypted backups    | Deleted within 30 days                                                                                       | **Proposed. Needs legal review. Not a commitment** |
| Copies in production | None. If one cannot be avoided: an owner, a reason, a row in `personal_data_registry`, deleted within 7 days | **Proposed. Needs legal review. Not a commitment** |

Never copy tables into another table or schema of the same database as a "backup". It is lost with the database, and it keeps
people who were deleted. Use the script.

When a backup expires, both custodians delete every copy and write that in the log. While a backup exists, so must the deletion
records from after it was made (`account-data-runbook.md`).

| Date (UTC) | File SHA-256 | Opened, copied, moved or deleted | By  | Why |
| ---------- | ------------ | -------------------------------- | --- | --- |
| _none_     |              |                                  |     |     |

## Restore

**Follow [`recovery-certification.md`](recovery-certification.md).** It has the same steps with their checks, the conditions to stop, and the report to sign. What follows is the short version for an incident.

1. Declare the incident and stop writes: pause the sync schedule. The app has no maintenance switch, so tell people not to
   enter new work.
2. **Save the deletion records from the current database**, if it can still be read: `account-deletion.ts save`
   (`account-data-runbook.md`). If it cannot, use the ones the custodians hold. Without them, people who deleted their
   account would come back.
3. Dump the damaged database too. It may be needed.
4. Restore into a **new, empty** database, never over the damaged one: `pg_restore -d <new>`. In a new
   Supabase project first clear the default grants on `public`, as the script does; otherwise functions
   are open to more people than before.
5. Read every error. Only the `ensure_rls` event trigger is expected to fail.
6. Run `scripts/ops/restore-close.sql`, then `scripts/ops/after-restore.sql`, as `postgres`. The first keeps everyone out,
   also our own functions, until step 9; it has worked when it says `CLOSED`. Do this also if the database already answers "closed after a restore". The second puts that trigger back.
7. Run `scripts/ops/state-fingerprint.sql` on both, if the old one can still be read, and compare. The copy is closed, so these may differ
   and nothing else: the row of `database_gate`, the policy `closed after a restore ...` and the triggers `a_closed_after_restore`.
8. **Repeat the deletions** as in "After a restore" in `account-data-runbook.md`, up to its step 6. The replay also reports `backup_20261213` if the backup brought it back.
9. Restore the images, run the replay again, then run `scripts/ops/restore-open.sql`. It opens the database only if no deleted
   person is left and the replay was made with a proof (a checkpoint, or the last number and code, and the witness). Then point the app at the new database and run the smoke test in
   `release-readiness.md`.
10. Rotate the provider keys if the cause was a compromise. Record what was lost.
