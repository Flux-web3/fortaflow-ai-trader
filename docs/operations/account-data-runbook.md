# Runbook: account export and deletion

**Self-service deletion is paused.** Nothing on this page is live: migrations 0029, 0031 and 0032 are
not applied to production, `account-data` is not deployed and the app's switch is off. Until the owner
approves turning it on, a person who asks to be deleted goes through "Delete an account by hand".

| Switch                                     | Where           | What it does                                                         |
| ------------------------------------------ | --------------- | -------------------------------------------------------------------- |
| `ACCOUNT_DELETION_ENABLED`, exactly `true` | Function secret | Without it the function refuses every request and reads nothing      |
| `DELETION_RECORD_STORES`                   | Function secret | Two places outside this project for deletion records. Not chosen yet |
| `VITE_ACCOUNT_DATA_UI_ENABLED=true`        | Vercel          | Shows the export and the delete button                               |

Turn deletion on only after 0032 is applied, two record stores exist, `backup_20261213` is dealt with
and D8, D10 and D16 in `spr-09-owner-decisions.md` are decided.

## How a deletion works

1. **Look everywhere.** `account_data_audit` reads every table in every schema and searches whole rows
   for the person's id, email and phone, whatever the columns are called. It stops, with nothing deleted, if:
   - a schema, table, bucket or database is not in `personal_data_registry` (`coverage_unknown`);
   - it may not read one, or one is locked (`coverage_unknown`);
   - a copy or a stray file holds the person and deleting the account would leave it (`copies_remain`).
2. **Save a record** in two places outside the database that the deletion is starting. If fewer than two confirm, stop.
3. Delete files, close the connections, delete the login (every linked table follows), erase sign-in history that
   names the person, then delete files again.
4. **Look everywhere again,** and save the result outside. Only an empty answer with the result saved in two places is `completed`. The
   database refuses any other `completed`.

No file can be added to the folder of an account that is gone, whatever session or upload link is used.

A row in **another** person's account that mentions this one, such as a note, is theirs. It stays, does not stop the
deletion, and is counted in the receipt under `mentioned`.

## The export

It runs in the person's browser under their own permissions and stops at any failed read. The server lists what it
holds (`my_data_coverage`). Anything not in the file and not listed as left out makes the file, its README and the
page say it is **incomplete**. Rows from a registered copy such as `backup_20261213` are in the `copies` folder. An unknown
table is counted but not opened: its rows could belong to anyone. If a person gets an incomplete file, run `check`
(below), find their rows by hand and send them the rest.

## Delete an account by hand

Needs 0029, 0031 and 0032 on that database. **Production has none of them yet.** If a request arrives first, record
the date, tell the person it was received, and ask the owner to approve the migrations. Do not improvise with SQL:
nothing would check the result.

You need: the owner's approval for this person, a trusted computer, this repository at the approved commit, and
two folders on **different disks**, outside any repository, that the two custodians hold.

1. **Confirm who is asking.** They must write from the account's own email address, or sign in. Find their id in
   Supabase, Authentication, Users. Offer the export first.
2. **Look.** This changes nothing:

   ```bash
   export SUPABASE_URL=https://mviixxdgkwjbkqnsozkr.supabase.co
   read -rs SUPABASE_SERVICE_ROLE_KEY && export SUPABASE_SERVICE_ROLE_KEY   # type or paste; not shown
   bun scripts/ops/account-deletion.ts check --project mviixxdgkwjbkqnsozkr.supabase.co --user <id>
   ```

3. **Deal with every disconnected copy it lists.**
   - `blockers`: a place nobody has classified. Find out what it is. Either it is removed, with the owner's approval, or a
     migration adds it to `personal_data_registry`. Never classify something as `none` to get past this.
   - `manual`: rows of this person in a known copy. The owner approves the removal. Then one person runs it and another reads
     it first, one table at a time:

     ```sql
     begin;
     delete from <schema>.<table> where <id column> = '<id>';   -- must report the number `check` gave
     commit;                                                    -- any other number: rollback
     ```

     `backup_20261213` is not to be changed at all yet, not even for one person (`release-runbook.md`).

   - Other companies. FortaFlow cannot delete there. Tell the person to ask them: Anthropic (what was sent to the AI
     features), and the broker or exchange they connected (Binance, Bybit, Coinbase, cTrader, Kraken, OKX). Yahoo and
     Binance also supply prices; no account detail is sent for that. Supabase and Vercel keep request logs, which can contain
     the person's random id, for as long as their plans say.
   - Copies this cannot see: downloads, spreadsheets, support messages, other computers. Ask each person with
     access, and note their answers.

4. **Delete.** Run `check` again until it says OK, then:

   ```bash
   bun scripts/ops/account-deletion.ts delete --project mviixxdgkwjbkqnsozkr.supabase.co --user <id> \
     --records /path/to/first --records /path/to/second
   ```

5. **Verify.** It is finished only if the tool printed `COMPLETED` and exited with 0. Anything else: see the next table.
6. **Record** the date, receipt number, both people's names and the copies handled. No name, email or id of the person
   deleted. Then tell the person, including that encrypted backups still hold them until those expire.
7. `unset SUPABASE_SERVICE_ROLE_KEY`.

## When it does not finish

Running it again is always safe, also after the login has gone.

| Receipt                                | Meaning                                                             | Do                                                                                          |
| -------------------------------------- | ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `blocked`, `coverage_unknown`          | Nothing was deleted. `blockers` names the places                    | Step 3                                                                                      |
| `blocked`, `copies_remain`             | Nothing was deleted. `residual` names the copies                    | Step 3                                                                                      |
| `blocked`, `record_failed`             | Nothing was deleted. Fewer than two record stores confirmed         | Fix the store, try again                                                                    |
| `blocked`, `remote_cleanup_failed`     | Nothing was deleted; there is an old MetaTrader row                 | The person may go on (`--without-third-party`), and should change their MetaTrader password |
| `blocked`, `storage_failed`            | The login still exists; some files may be gone                      | Check Storage, then try again                                                               |
| `incomplete`, `auth_delete_failed`     | Files are gone, the login is not                                    | Try again                                                                                   |
| `incomplete`, `residual_found`         | The login is gone, something is left                                | `residual` names the tables. Remove those rows as in step 3, then run it again              |
| `incomplete`, `coverage_unknown`       | The login is gone; a place appeared that nobody classified          | Step 3, then run it again                                                                   |
| `incomplete`, `audit_failed`           | The login is gone; the last look did not work                       | Run it again                                                                                |
| `incomplete`, `record_failed`          | Everything is gone, but fewer than two stores have the result       | `save` (below) completes the receipt                                                        |
| `started`, more than a few minutes old | It stopped midway. With `deleting_at` set, data may be gone already | Run it again                                                                                |

After the login has gone, a new run knows only the person's id. A copy that holds nothing but an email address is then found
only because its table is unclassified. So settle every blocker **before** step 4.

An old MetaTrader row means the retired bridge may still hold a copy of the login. The client that could
delete it was removed (F-3), so the owner has to delete that account at the bridge. Production had no such
rows on 23 December 2026.

A receipt has no name, email or user id. Given a user id, find it with
`subject_digest = public.account_subject_digest('<id>')`. A finished receipt cannot be changed; each run makes a new one.

## Deletion records outside the database

If the database is lost, its receipts are lost, and a restored backup brings deleted people back. So each record is also kept
in at least two separate places. **Two must confirm before anything is deleted, and two before it is "completed".** With exactly
two places, either one being down holds deletions up. Set up a third to avoid that.

A record holds: a receipt number, the SHA-256 of the person's random id, dates, the result, and names and counts of
tables. It also has a running number, so a record missing from every place leaves a gap, and a checksum that shows damage
(it does not prove who wrote it). It has no name, email or id. It is still about a person, to somebody who also has a backup, so the custodians keep it.

- **By hand:** the two folders. Except on the local stack, the tool refuses two folders on one disk. After every deletion, and before every backup, run:

  ```bash
  bun scripts/ops/account-deletion.ts save --project <host> --records /path/to/first --records /path/to/second
  ```

- **Self-service:** two HTTPS stores under different domains, neither in this Supabase project. The code cannot know who
  owns a domain, so choose two companies and two accounts. Each must accept `PUT <url>/<name>` with a bearer token, return
  the same text on `GET`, and answer 404 for a name it does not have. It should refuse to replace or delete. Whoever can write to
  both can make a replay delete an account, so guard the keys like the service key. Which services, and who holds their keys, is the owner's
  decision. Nothing has been set up.
- **How long:** until every backup made before the deletion has expired, plus a margin. Proposed: 30 days after that.
  **Not approved; needs legal review.** Nothing deletes records automatically.

## After a restore

**A restored database must not serve anyone until this says OK.** Do it before pointing the app at it.

1. Straight after `pg_restore`, run `scripts/ops/restore-close.sql` as `postgres`. Until step 7 only the service key can read or
   change anything. A deleted person's old password may work, but it reaches nothing. If the backup is older than 0032, apply the
   migrations.
2. Collect every record from both places into two folders. If the old database can still be read, run `save` there first.
3. Load them and look. Without records it refuses to go on:

   ```bash
   bun scripts/ops/account-deletion.ts replay --project <new host> --records /path/to/first --records /path/to/second
   ```

4. Read the answer.
   - `due`: people whose deletion had finished and who are back, in any table of any schema, even without a login.
   - `undecided`: a deletion that started and whose end is unknown. Two people decide. Delete the account by hand, or, if the
     person is still a customer, repeat the command with `--keep <receipt>` and write down why.
   - `problems`: unclassified or unreadable places. A backup from before `backup_20261213` was removed brings that back too.
   - `record_missing`: a deletion with that number was made and nobody has its record. Look for it. If it is explained, add
     `--accept-missing <number>`. One missing after the last known number leaves no gap, so also ask the custodians how many
     there are.
   - Records found in only one place: find out why before adding `--accept-single`.
5. Add `--delete`. Each person is deleted again by the same code, with a new receipt.
6. Repeat until it prints OK and exits with 0. Put the uploaded files back; files of deleted people are refused. Remove the old
   database: beside the new one, it is a copy of everyone.
7. Run `scripts/ops/restore-open.sql` as `postgres`. It looks again, and opens the database only if nobody is left.

`scripts/ops/replay-drill.ts` rehearses this in CI: it restores a real dump under the running local services, shows that
deleted people's logins work again but reach nothing, and that the replay removes them and nobody else. It repeats that with the
same backup, with a later one, with missing and damaged records, after a replay that stopped halfway, and with two at once.

## When a migration adds a table, schema or bucket

Add its row to `public.personal_data_registry` in the same migration. `tests/sql/deletion_coverage.sql` fails until you do.

| Class     | Use it when                                                                                                       |
| --------- | ----------------------------------------------------------------------------------------------------------------- |
| `account` | Rows belong to a person and go with the login, by a key with `on delete cascade`                                  |
| `none`    | It holds nobody. It is still searched, and a match stops the deletion                                             |
| `copy`    | A disconnected copy exists and cannot be avoided. Name the column with the person's id. A person in it is blocked |

If Supabase adds a table of its own, deletions stop until a migration classifies it. That is intended.

## Limits

- It sees one database project. Downloads, other computers, providers' own copies and logs are outside it (step 3).
- It finds ids, email addresses and phone numbers. It does not find a name alone, or text that is encoded, compressed or
  encrypted. Unknown tables are refused whatever they contain; a **known** table holding encoded text is not noticed.
- A file whose **name** holds someone else's id or email stops that person's deletion, because it cannot be told from a
  stray copy. An operator looks at it (step 3). Nothing is lost, but it can delay a deletion.
- A classified table whose rows outlive accounts stops deletions if it holds binary or encrypted content, or gains a column whose
  name sounds like a person's data. Neither can be trusted to be empty.
- The last look is one moment. Someone with database access could make a copy a second later. The next deletion would find it.
- Postgres keeps removed rows in its files until it cleans up, and Supabase's own infrastructure copies follow its schedule.

Disconnecting a single provider account is separate and deletes its stored credentials at once. The
app cannot revoke access at a cTrader broker or an exchange; the person must do that there. Disconnecting MetaTrader 5
stops anything new being stored at once; it cannot close the program on the computer (`connection-disconnect-runbook.md`).
