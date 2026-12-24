# Recovery: checklist and acceptance report

> **NOT CERTIFIED.** No production backup exists, so none has been restored. Rehearsals on test data show that the tools work. They say nothing about production's data.
> This changes only when the report in section 5 is complete for a **real production backup**, restored into an empty project, and signed by two people.

Use this page to restore after a disaster and to rehearse it. The backup itself is gate 1 of [`production-release.md`](production-release.md). Records, checkpoints and replay are explained in
[`account-data-runbook.md`](account-data-runbook.md), "After a restore".

## 1. Before you start

- Restore into a **new, empty** project, never over production. A new Supabase project may cost money: that needs approval (R-3).
- Both custodians are there. One has the file, the other the passphrase. Log it in `backup-restore-runbook.md`.
- From the custodian of the signing key: the last checkpoint, its seal, and **its number**, told by telephone.
- The old database, if it can still be read: run `account-deletion.ts save` there first, and dump it too.
- No app, function or schedule points at the new project.

## 2. The order

| #   | Do                                                                                                                                                                                                                                     | It worked when                                                                                                                       |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | Compare the file's SHA-256 with `evidence.txt`. Open it (`openssl enc -d ...` in `scripts/ops/backup-gate/README.md`)                                                                                                                  | The same. Inside: `fortaflow.dump`, `roles.sql`, `fingerprint.txt`                                                                   |
| 2   | **Only if the backup was armed** (`roles.sql` has `pgrst.db_pre_request`), in the new project before anything else: `alter role authenticator set pgrst.db_pre_request = 'public.request_gate';`                                       | Every API request fails. That is right. **A dump does not carry this setting; without it a new project's API does not ask the gate** |
| 3   | Clear the default grants on `public`, as section 7 of `backup-gate.sh` does                                                                                                                                                            |                                                                                                                                      |
| 4   | `pg_restore`. Read every error                                                                                                                                                                                                         | Only `ensure_rls` may fail                                                                                                           |
| 5   | `scripts/ops/restore-close.sql`, then `scripts/ops/after-restore.sql`, as `postgres`                                                                                                                                                   | The first says `CLOSED`                                                                                                              |
| 6   | `bash scripts/ops/release/restore-acceptance.sh integrity <fingerprint.txt>`                                                                                                                                                           | `RESULT: integrity CHECKS PASSED`                                                                                                    |
| 7   | If the backup is older than 0034: apply the missing migrations in the order of `scripts/ops/release/order.txt` (`migrate.sh` works only on production and the local stack, so with `psql --single-transaction`), then step 5 **again** | The ledger has all seven; `CLOSED`                                                                                                   |
| 8   | Repeat the deletions: `collect`, `replay` with the checkpoint, its seal and the witness, then with `--delete`, until it is OK                                                                                                          | Exit 0, nothing due, nothing undecided                                                                                               |
| 9   | Put the uploaded files back. Run `replay` again                                                                                                                                                                                        | OK. Files of deleted people are refused                                                                                              |
| 10  | `scripts/ops/restore-open.sql`                                                                                                                                                                                                         | It opens. If it refuses, it says why                                                                                                 |
| 11  | `bash scripts/ops/release/restore-acceptance.sh final <fingerprint.txt>`                                                                                                                                                               | `RESULT: final CHECKS PASSED`                                                                                                        |
| 12  | **Arm it again, always:** `scripts/ops/gate-arm.sql`. A database that was opened is not armed if the setting of step 2 is missing                                                                                                      | `select public.database_gate_state()` says `open`, not `unarmed`                                                                     |
| 13  | Everything in section 3 that no backup holds                                                                                                                                                                                           |                                                                                                                                      |
| 14  | `verify` against every place, then a new checkpoint, signed and published                                                                                                                                                              | OK. Before this, deletion stays off                                                                                                  |
| 15  | Smoke tests S2 to S8, then point the app at it. Remove the old database: beside the new one, it is a copy of everyone                                                                                                                  |                                                                                                                                      |

`SUPABASE_DB_URL` and `PGSSLROOTCERT` for steps 6, 8 and 11 are set as in `account-data-runbook.md`. Unset them at the end. `restore-acceptance.sh` refuses to run on production.

## 3. What has to be there

| Area                      | What                                                                                                                                                             | In the backup?                     | Checked by                                                             |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- | ---------------------------------------------------------------------- |
| Database                  | Every row of `public`, the ledger, `backup_20261213` while it exists                                                                                             | Yes                                | Step 6: by content                                                     |
| Database                  | Tables, keys, indexes, types, views, sequences                                                                                                                   | Yes                                | Step 6: by definition                                                  |
| Auth                      | Logins, identities, sessions, second factors                                                                                                                     | Yes                                | Step 6: by content; every login has a profile and a way to sign in     |
| Auth                      | Email templates, SMTP, Google, address list, password rules, rate limits                                                                                         | **No**                             | By hand, from the dashboard. Signing up with a new email address works |
| Auth                      | Signing keys (JWT) and API keys                                                                                                                                  | **No**, a new project has new ones | Everybody signs in again. New keys go to Vercel                        |
| Storage                   | Buckets, their index and policies; `journal-images` is private                                                                                                   | Yes                                | Step 6                                                                 |
| Storage                   | The files themselves                                                                                                                                             | **No**                             | Count and total size against the index; open three                     |
| Roles                     | The API's four roles and their settings                                                                                                                          | In `roles.sql`, without passwords  | Steps 2 and 6                                                          |
| Security                  | Row-level security on every table, policies, grants, default grants: none wider                                                                                  | Yes                                | Step 6, and step 11 by trying them                                     |
| Triggers                  | `on_auth_user_created`, `refuse_file_without_account`, those of 0033 and 0034                                                                                    | Yes                                | Step 6                                                                 |
| Triggers                  | `ensure_rls`                                                                                                                                                     | Its creation fails for `postgres`  | Step 5 puts it back, step 6 looks                                      |
| Functions in the database | Text and permissions                                                                                                                                             | Yes                                | Step 6                                                                 |
| Edge Functions            | All seven, and `account-data` if it is live                                                                                                                      | **No**                             | Gates 3 and 4. `connector` has `verify_jwt` false                      |
| Secrets                   | Every name in the release page's table. **`INTEGRATIONS_ENCRYPTION_KEY` must be the old one**, or stored exchange keys are lost and people have to connect again | **No**                             | `secrets list`: names only                                             |
| Schedules                 | The caller of `integrations` with `RUN_JOBS_SECRET`, if there is one                                                                                             | **No**                             | One sync job finishes                                                  |
| App                       | `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY` and the switches in Vercel; domain                                                                                 | **No**                             | S1 to S8                                                               |
| Paired computers          | Their tokens are in the database, but the address of the project changes                                                                                         | Partly                             | People pair again                                                      |
| Deletion history          | Receipts and seals in the backup; later ones only in the outside places                                                                                          | Partly                             | Steps 8 and 14                                                         |

## 4. Stop, and keep it closed

Any one of these. Nobody opens the database "for now", and the owner is told.

1. The file's SHA-256 differs, or it does not open.
2. `pg_restore` reports an error other than `ensure_rls`.
3. `restore-close.sql` does not say `CLOSED`, or anything answers a request before step 10.
4. `restore-acceptance.sh` prints a `FAIL`, in either phase.
5. A wider permission, a missing policy or row-level security that is off, even in one table.
6. There are no deletion records, or two places disagree and nobody can explain it.
7. The checkpoint is missing, does not match its fingerprint, or is not the number that the custodian said.
8. The signature is made with another key, or the witness has an older seal than the custodian.
9. The replay finds more records after the checkpoint than the custodians expect.
10. Somebody is `undecided` and two people have not written down a decision.
11. `restore-open.sql` refuses. Setting `no_outside_proof` or `no_deletions_ever` to get past it is a decision by two people, in writing, never a repair.
12. After step 12 the state is not `open`.
13. Two databases could both be open.
14. Anybody's data is visible to somebody else.

**To go back:** leave the new project closed, or delete it. Production, if it still runs, was never touched.

## 5. Acceptance report

Fill in a copy outside Git, without names or email addresses. An empty line means **not accepted**.

| #   | Item                                                                         | Result |
| --- | ---------------------------------------------------------------------------- | ------ |
| R1  | Real production backup, or a rehearsal on test data?                         |        |
| R2  | Backup taken (UTC), last migration, armed or not                             |        |
| R3  | SHA-256 of the encrypted file, and of `fingerprint.txt`                      |        |
| R4  | Restored into (kind of project), started and ended (UTC)                     |        |
| R5  | Output of `pg_restore`: every error                                          |        |
| R6  | `restore-close.sql`: `CLOSED` at (UTC)                                       |        |
| R7  | Output of `restore-acceptance.sh integrity`, whole                           |        |
| R8  | Migrations applied after the restore                                         |        |
| R9  | Checkpoint: number, fingerprint, who confirmed it (role), and how            |        |
| R10 | Seal: number, key id, signature right, witness agrees                        |        |
| R11 | Records: number in each place, found in one place only, after the checkpoint |        |
| R12 | Replay: due before, repeated, due after, undecided and the decision          |        |
| R13 | Every `--accept-` option or `fortaflow.` setting used, and why               |        |
| R14 | `restore-open.sql`: opened at (UTC)                                          |        |
| R15 | Output of `restore-acceptance.sh final`, whole                               |        |
| R16 | `gate-arm.sql` run; `database_gate_state()`                                  |        |
| R17 | Uploaded files: expected, restored, refused                                  |        |
| R18 | Each "No" in section 3: done by hand and checked                             |        |
| R19 | New checkpoint made, signed and published; `verify`                          |        |
| R20 | Smoke tests S2 to S8                                                         |        |
| R21 | What was lost: time between the backup and the incident                      |        |
| R22 | Copies removed: old database, dump, working folder                           |        |
| R23 | Accepted by the operator (role, date)                                        |        |
| R24 | Accepted by a custodian who is not the operator (role, date)                 |        |

No recovery time and no limit for lost data has been approved (D16). R4 and R21 give the first real numbers.

| Certified restore of a production backup (UTC) | Report kept at | Accepted by (two roles) |
| ---------------------------------------------- | -------------- | ----------------------- |
| _none_                                         |                |                         |
