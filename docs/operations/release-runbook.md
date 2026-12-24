# Release runbook: pull requests #39 to #45 and migrations 0027 to 0033

**Nothing here has been done on any hosted environment.** No pull request below is merged, no
migration after 0024 is applied to production and none of these functions is deployed. **No
verified production backup exists.** Every numbered step in "Sequence" needs its own explicit
owner approval; approving one does not approve the next.

Checked on 2026-12-23 against these exact heads. If a head has moved, repeat the checks.

| PR  | Head                                       | What it is                                                                                    |
| --- | ------------------------------------------ | --------------------------------------------------------------------------------------------- |
| #40 | `a21ee3ec911a427b3be9fd66e50a8299d75f9b76` | MetaApi removed from `broker` and the app                                                     |
| #41 | `57c84813fd85857e37dc873a7a7e067a2c8c448f` | Fonts from our own domain                                                                     |
| #42 | `b655195616457ea20de44aa7cdaaa34163136deb` | Corrected privacy notice (stacked on #41)                                                     |
| #39 | `185e00ae026401028ec76660f563bfcb5016a26e` | SPR-09: limits, export, deletion, monitoring; 0028 to 0030                                    |
| #43 | `213b4318097bc59a0ce9663a0495da181a3777a3` | #39 combined with #40, #41 and #42 (merges into #39)                                          |
| #44 | `c6229a8eb8d59fca7f193f55991606444289e431` | MetaTrader 5 disconnect; 0031. Its code is that of `69651bdbbac8b527c4e04ea755dc6524e87fe8b5` |

**The deletion hardening (0032, and 0033 on top of that) comes after the integration branch**, in its own pull request, based on
`main` and containing #45's exact head `c67ead10bc49c0c2ae12abdac280058fea8f1039`. Merge it after #45, or instead of it.

Production on that date: app at `c33cd09`, database at 0024 (0000 to 0024), `connector` v5 and
`integrations` v7 byte-identical to `main`, `broker` v10 byte-identical to #40.

## Two ways to release

The branch `claude/release-integration-39-44` holds all six, reconciled, with the fix that only the
combination needs. It contains the exact heads above.

- **All at once**, through that branch's pull request: one merge to review and undo, and exactly what
  CI tested. The privacy notice, #39 and #44 then go live together, so **every** condition below
  applies before that one merge, including the decision on the notice.
- **In stages**, through #40 to #44: #40, #41 and #44 need not wait for the decision on the notice.
  Each later pull request then has to be reconciled again (see "Combining the branches").

| Pull request       | If the integration branch is merged with a merge commit                              |
| ------------------ | ------------------------------------------------------------------------------------ |
| #39, #40, #41, #44 | Superseded. GitHub marks them merged, because `main` then contains their heads       |
| #42, #43           | Superseded, but they target other branches, so they stay open and are closed by hand |

If any of the six is merged first, or gains a commit, merge it into the integration branch and run
everything again.

## Release matrix

| Change         | On its own?               | Must ship with                                                                           | Why                                                                                                                                                                                                                           |
| -------------- | ------------------------- | ---------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| #40            | **Yes**                   | nothing                                                                                  | The deployed `broker` already is this code. Until it is merged, deploying `broker` from `main` would bring MetaApi back.                                                                                                      |
| #41            | **Yes**                   | nothing                                                                                  | App only. No migration or function.                                                                                                                                                                                           |
| 0031           | Yes, as a step on the way | `connector` and `integrations` from #44 soon after                                       | The old functions keep working and the database already refuses late writes, but some refusals read as a generic error.                                                                                                       |
| #44 functions  | **No**                    | 0031 **first**                                                                           | Without 0031 every disconnect fails. It changes nothing, but nobody can disconnect.                                                                                                                                           |
| #44 app        | **No**                    | 0031 and both functions **first**                                                        | Its privacy text says a disconnect withdraws every computer's access. That is false until 0031 is applied.                                                                                                                    |
| #42            | After #41                 | The owner's and counsel's decision on the notice                                         | Publishes the notice. If #44 is live, its MetaTrader 5 sentence must be #44's (see "Combining").                                                                                                                              |
| #39            | **No**                    | #43                                                                                      | Alone, its deletion function contains the MetaApi client and its notice is out of date.                                                                                                                                       |
| 0028, 0029     | Yes, in either order      | Their switches stay off until they are applied                                           | Independent of 0026, 0027 and 0031.                                                                                                                                                                                           |
| 0030           | After 0028                | **After 0027, if 0027 is ever going to be applied**                                      | 0030 adds its CSV-import trigger only if 0027's table exists. Applied the other way round, imports are silently not counted.                                                                                                  |
| 0032           | After 0029                | Nothing; without 0029 it cannot be applied                                               | Refuses to finish a deletion while any place is unaccounted for. Adds a trigger to `storage.objects`: no file for an account that is gone. Changes no customer row; a 0029 receipt that says "completed" becomes "incomplete" |
| 0033           | After 0032                | `account-data` **after** it: the function refuses every deletion without it              | Links the deletion receipts, notes when a password, email or phone changes (a small trigger on `auth.users`), and holds uploads for 2 h 10 min after a deletion began. Changes no customer row; numbers earlier receipts      |
| `account-data` | **No**                    | 0029, 0031, **0032, 0033**, #43, #44, two record stores and the end of `backup_20261213` | **Paused.** It refuses unless `ACCOUNT_DELETION_ENABLED` is `true`. Before 0032 it reported "completed" with copies left                                                                                                      |
| 0026, 0027     | Not part of this release  | Their own runbooks                                                                       | Both features are off. 0025 belongs to #34 and is not on `main`.                                                                                                                                                              |

## Before anything: a backup that has been restored

**No production backup exists. This gate is blocked, and every production change waits for it.** The
project is on the free plan, so there is no managed backup either. The gate passes only when the
record below has a complete row.

1. Run `scripts/ops/backup-gate/backup-gate.sh --production` on a trusted computer (its `README.md` says
   how). It only reads production, and keeps nothing unless every check passes:
   - the source is project `mviixxdgkwjbkqnsozkr`, over a verified connection, at 0024, with no
     uploaded files;
   - the archive restores into an empty database with the same content, definitions and permissions;
   - it restores into a separate local Supabase stack with production's permissions and none wider, and
     sign-up, trades, images and separation between people work there;
   - 0031 applies to that copy, and the audit shows no problem row before or after;
   - the encrypted file opens again to the same content.
2. If there are uploaded files by then, copy them separately first. **The backup does not contain them.**
3. Copy the encrypted file off that computer. Two named custodians, and nobody else, can open it; the passphrase is
   kept apart from it, and every use is logged (`backup-restore-runbook.md`). **The custodians have not been named.**
4. Fill in the record from `evidence.txt`. The backup must be less than 24 hours old when 0031 is
   applied. Otherwise start again.

| Backup taken (UTC) | By  | Source and migration | File SHA-256 | Restored, all checks pass | Uploaded files copied | Where it is, who can open it | Approved by |
| ------------------ | --- | -------------------- | ------------ | ------------------------- | --------------------- | ---------------------------- | ----------- |
| _none_             |     |                      |              |                           |                       |                              |             |

**In the backup:** the whole database, every schema. That includes `auth` with everyone's login and password hash, and
`backup_20261213` with its copy of five people. Treat the file accordingly.

**Not in the backup:** uploaded files, Auth and email settings, Edge Functions, their secrets, API keys,
Vercel settings and role passwords. The script's `README.md` says what to do about each.

### Attempts on production

**2026-12-23, 22:35 UTC: blocked. Nothing was backed up.** The cloud environment used for this work
cannot reach the database, has no database password and has no safe place to keep a copy. What was
read, without changing anything: Postgres 17.6, migration 0024 (25 recorded), 5 accounts, 4 strategies,
4 strategy versions, 0 uploaded files, row-level security on all 30 public tables, and `ensure_rls`,
`on_auth_user_created` and the four Storage policies present. Tables, policies and triggers match the
repository at 0024; functions differ only in comments and spacing.

### Rehearsal, on local test data only

**2026-12-23: passed.** This shows that the script works. It is not a backup, and says nothing about
whether production's data restores.

- Complete runs from the repository and from a separate folder passed all 25 checks: 72 tables by
  content, and 1,075 definitions and permissions.
- The production path was run against a local stand-in for the pooler, never against Supabase. No
  password or passphrase reached a command line, a file, the output or the Supabase CLI.
- Refused, with no file kept: a server without Supabase's certificate, a certificate for another
  name, a wrong password, 8 damaged sources and 12 sabotaged restores, among them wider default grants
  and a lost column permission.
- Interrupted at 12 points, up to three times in a row and by closing the terminal: nothing was left.

`tests/operations/backupGate.test.ts` repeats the connection and cleanup refusals in CI. CI does not run
the backup itself.

**The method this page used before was not enough.** The five-file dump in
`journal-attribution-runbook.md` restores with exit 0 but without `on_auth_user_created` (a new person
gets no profile), the four Storage policies and `ensure_rls`. A new Supabase project also opens
functions to more people than production does, unless its default grants are cleared first.

### `backup_20261213`: obsolete, to be removed, not yet

**It blocks step 11 (account deletion). Nobody changes or deletes it yet.** The owner has decided that it is an obsolete
snapshot. What is known, read without changing anything on 24 December 2026:

- **Made** on 13 December 2026 at 00:39:43 UTC, in one step by the `postgres` role, two minutes before the 0020 to 0024 release began.
  Its list of migrations stops at 0019. That it was a safety copy for that release is an inference: nothing says so.
  Who ran it is not known.
- **Holds** profiles (5), strategies (4), strategy versions (4) and migration records (19), and two empty backtest tables. The
  five people are the five current accounts, with names and email addresses. Every row equalled the live one that day.
- **Is not a backup.** It has no logins, 5 of 30 app tables and no keys or rules, and is lost with the database it is in.
- **Who can read it:** the app's API roles cannot. The `postgres` owner role can, so anyone with the database password, the
  dashboard's SQL editor or a connected tool can. So can Supabase's own internal roles: `supabase_admin`,
  `supabase_read_only_user` and `supabase_etl_admin`.
- **Nothing uses it:** no function, view, key, scheduled job or application code.
- **Deletion:** the 0029 check did not see it and reported "completed". 0032 lists it as a copy, so a person who is in it cannot be
  deleted until their rows are gone, and their export includes them.
- **Every production backup includes it** until it is removed, and restoring one brings it back.

**Before it is removed, all of these, in this order:**

1. The backup gate above has a complete row: a verified production backup and a successful restore.
2. The rows are compared with the live ones again. If they differ, stop and tell the owner what would be lost.
3. The owner approves this removal explicitly, in writing.
4. A named operator, not the person who approved it, runs it: `drop schema backup_20261213 cascade;` in one transaction, after
   checking that it lists only the six tables above.
5. `select place, problem from public.personal_data_places() where problem is not null;` returns nothing, once 0032 and 0033 are applied.

| Compared again (UTC) | Approved by | Operator | Removed (UTC) |
| -------------------- | ----------- | -------- | ------------- |
| _none_               |             |          |               |

The backup that allowed the removal still holds the copy until that backup expires.

### After any other restore

**First run `scripts/ops/restore-close.sql` and repeat the deletions** (`account-data-runbook.md`, "After a restore"). Nobody can use the database until `scripts/ops/restore-open.sql` agrees. The script puts `ensure_rls` back itself. After a restore done another way, run this as `postgres`.
Without it, existing tables stay protected but new ones would not be:

```sql
do $$ begin
  if not exists (select 1 from pg_catalog.pg_event_trigger where evtname = 'ensure_rls') then
    create event trigger ensure_rls on ddl_command_end
      when tag in ('CREATE TABLE', 'CREATE TABLE AS', 'SELECT INTO')
      execute function public.rls_auto_enable();
  end if;
end $$;
```

The backup is one instant; anything written later is not in it. No recovery time or data-loss limit has
been approved.

## Acceptance gates

CI cannot close these. **Both are open.** They are hard stops: neither
#44 nor the integration branch is merged before both pass.

### Gate A: a real Windows computer with MetaTrader 5

Everything so far used a stand-in for the MetaTrader terminal on Linux. Use a **demo** account and
a FortaFlow account made for the test, never a customer's.

It needs a FortaFlow server with 0031. There is no staging project, so run it against production
as step 5 of the sequence, or earlier against a local stack that the Windows computer
can reach (`python -m fortaflow_connector --api-url <address> ...`).

| #   | Do                                                    | Pass                                                                                            |
| --- | ----------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| A1  | Install connector 0.2.0, `pair`, `run`                | The page shows the computer online and the demo account's real trades                           |
| A2  | Disconnect in the app while `run` is active           | `run` stops by itself with exit code 2. The page changes to "Confirmed". No new trade is stored |
| A3  | Start `run` again, then try the old pairing code      | Both are refused                                                                                |
| A4  | Connect again as a new connection and pair            | Works, and the old history is untouched                                                         |
| A5  | `unpair` with the network on                          | `%LOCALAPPDATA%\FortaFlow\connector\device.json` is gone and the page shows "Confirmed"         |
| A6  | Pair again, turn the network off, `unpair`            | The file is gone, exit code 1, and the message says to use Retire                               |
| A7  | Disconnect while the computer is asleep, then wake it | "Not confirmed yet" until it wakes, then "Confirmed"                                            |
| A8  | Repeat A1 and A2 with connector 0.1.0                 | It stops when refused                                                                           |
| A9  | Close MetaTrader while `run` is active, then open it  | The page says the terminal is offline, then it recovers                                         |
| A10 | Look at the demo account in MetaTrader                | No order was placed or changed                                                                  |

Record: Windows version, MetaTrader build, Python version, connector commit, date, tester, and the
result of each row.

### Gate B: the hosted functions

The tests run the same source under Bun. Supabase runs it under Deno, behind its own gateway.

| #   | Check                                                                     | Pass                                                                                    |
| --- | ------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| B1  | `supabase functions list`                                                 | `connector` is above v5, `integrations` above v7, both ACTIVE                           |
| B2  | `verify_jwt`                                                              | **`connector` false, `integrations` true**                                              |
| B3  | Download the deployed source and compare it with the approved commit      | Identical                                                                               |
| B4  | `POST` to `connector` with no token, then with a made-up one              | 401 with the function's own message, not the gateway's "Missing authorization header"   |
| B5  | `POST` to `integrations` with no token                                    | 401                                                                                     |
| B6  | From the test account: connect MetaTrader 5, disconnect, disconnect again | 200 each time: `outcome` is `disconnected`, then `already_disconnected`                 |
| B7  | From a second test account: disconnect the first one's connection         | The same answer as for an id that does not exist, and the first connection is unchanged |
| B8  | `scripts/ops/connection-audit.sql`                                        | Every `problem` row is 0                                                                |
| B9  | Function logs for the last hour                                           | No unexpected error. `ZD001` is the write fence working                                 |

## Sequence

Order chosen so that every state in between is one that was tested. #44 comes before #42 and #39
because those wait for legal and owner decisions and #44 does not.

**Merging deploys.** Vercel builds every push to `main` as production. The free plan allows 100
deployments a day, counted across all branches, and that limit was hit on 2026-12-23. Before each
merge check that there is room; after it, check that production serves the merge commit. If not, the
old app is still live: wait and redeploy, and do not go on.

**Use merge commits, never squash.** Squashing #40, #41 or #42 makes #43 conflict in four files,
`broker` among them. Do not delete a branch that another pull request is based on until that one
is pointed at `main`.

| Step | Action                                                                                                                                                                                                                                                                                                                              | Check before going on                                              | Undo                                                        |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ | ----------------------------------------------------------- |
| 1    | Merge #40, then #41                                                                                                                                                                                                                                                                                                                 | Smoke test. Do **not** deploy `broker`: it is already this code    | Promote the previous Vercel deployment                      |
| 2    | Merge `main` into #44, resolve `metatrader.md` (below), CI green                                                                                                                                                                                                                                                                    | The exact head to release is written down                          | None needed                                                 |
| 3    | Backup section above complete. Apply 0031                                                                                                                                                                                                                                                                                           | Audit before and after: every `problem` row 0                      | `supabase/rollback/0031_rollback.sql`                       |
| 4    | Deploy `connector`, then `integrations`, from that head                                                                                                                                                                                                                                                                             | Gate B                                                             | Deploy both again from `c33cd09`, **before** undoing step 3 |
| 5    | Gate A                                                                                                                                                                                                                                                                                                                              | Every row passes                                                   | As steps 4 and 3                                            |
| 6    | Merge #44                                                                                                                                                                                                                                                                                                                           | Smoke test; disconnect the test connection in the app; audit again | Promote the previous Vercel deployment                      |
| 7    | Decisions on the notice. Point #42 at `main`, combine (below), CI green, merge                                                                                                                                                                                                                                                      | The notice shows the right date and the MetaTrader 5 text          | Promote the previous Vercel deployment                      |
| 8    | Combine `main` into #43 (below), CI green. Merge #43 into #39, then #39                                                                                                                                                                                                                                                             | Smoke test. Every SPR-09 switch is still off                       | Promote the previous Vercel deployment                      |
| 9    | Deploy `coach`, `chart-vision`, `market-data`, `strategy-interpret`, `broker`                                                                                                                                                                                                                                                       | `broker` still answers 410 to a MetaTrader sign-in                 | Deploy the previous commit                                  |
| 10   | New backup. Apply 0027 if approved, then 0028, 0029, 0030, 0032, 0033                                                                                                                                                                                                                                                               | Each one's own checks                                              | Newest first; see below                                     |
| 11   | Only when the owner lifts the pause: remove `backup_20261213` (above), set up two record stores and pass `check-record-stores.ts`, make the first checkpoint and put its fingerprint in safe hands, deploy `account-data` with `ALLOWED_ORIGINS`, `DELETION_RECORD_STORES` and `ACCOUNT_DELETION_ENABLED`, turn the app's switch on | Delete a test account that has a paired computer                   | `ACCOUNT_DELETION_ENABLED` off first; then the app's switch |

Steps 3 to 6 belong in one sitting. Stopping after 3, 4 or 5 is safe: the old app works with the
new database and functions. Stopping with new functions and no 0031 is not.

### The same sequence for one merge

1. Decisions on the privacy notice are recorded, and its date is set. CI is green on that head.
2. Steps 3 to 5 above, from the integration branch's head. Its `connector` and `integrations` are
   the same source as #44's.
3. Merge the integration pull request, with a merge commit. This replaces steps 1, 2, 6, 7 and 8.
   Every switch is still off. Smoke test, disconnect the test connection, audit.
4. Steps 9 to 11.

To undo the merge, promote the previous Vercel deployment. The database and functions can stay: the
old app works with them.

### Step 3: applying 0031

As in `journal-attribution-runbook.md` stage 3: one transaction with its ledger row, never
`supabase db push` (production has a gap, and it would also apply 0026 to 0030).

```bash
psql "$PROD_DB_URL" -X -q -v ON_ERROR_STOP=1 < scripts/ops/connection-audit.sql      # before
psql "$PROD_DB_URL" -X -q -v ON_ERROR_STOP=1 --single-transaction \
  -c "set local lock_timeout = '5s'" \
  -f supabase/migrations/0031_connection_disconnect.sql \
  -c "insert into supabase_migrations.schema_migrations (version, name) values ('0031', 'connection_disconnect')"
echo "exit $?"            # must be 0; on any other answer nothing changed
psql "$PROD_DB_URL" -X -q -c "notify pgrst, 'reload schema'"
psql "$PROD_DB_URL" -X -q -v ON_ERROR_STOP=1 < scripts/ops/connection-audit.sql      # after
```

### Step 4: deploying the functions

From a clean checkout of the approved head, with the CLI and not the dashboard or an API tool:

```bash
bunx supabase functions deploy connector --project-ref mviixxdgkwjbkqnsozkr
bunx supabase functions deploy integrations --project-ref mviixxdgkwjbkqnsozkr
```

`supabase/config.toml` turns the gateway's sign-in check off for `connector` only. A deployment
that does not read that file turns it on, and **every paired computer is then locked out**. Name
the functions: a bare `functions deploy` would also deploy `broker` and the others.

## What was tested

Locally, on 2026-12-23, from the exact heads at the top. "All six" is the integration branch, whose
pull request also shows its CI result in all three browser engines. The other tree is not on GitHub.

| Check                                  | After step 6: `main` + #40 + #41 + #44                    | All six                                                                          |
| -------------------------------------- | --------------------------------------------------------- | -------------------------------------------------------------------------------- |
| Unit and component tests               | 2658 pass, 0 fail                                         | 2715 pass, 0 fail                                                                |
| Real-database tests                    | On 0024 + 0031: 38 disconnect and 15 isolation tests pass | On all migrations: 101 pass, 0 fail                                              |
| SQL suites                             | Covered by the next column                                | 15 pass; two known local-only differences                                        |
| Rollback parity                        | Covered by the next column                                | 13 of 13, including 0031 on top of 0030                                          |
| Browser, Chromium                      | Disconnect 19 of 19, on 0024 + 0031                       | Every suite in CI passes. With the switches off, also on 0024 and on 0024 + 0031 |
| Restore drill                          | -                                                         | Pass                                                                             |
| Types, edge check, build, quality gate | Pass                                                      | Pass                                                                             |

Migration order: 0031, 0028, 0029, 0030, then 0026 and 0027 gives the same schema as the numbered
order, except for the CSV-import trigger described above.

## Rolling back

- App first, then functions, then database. Never the database under newer functions.
- Rolling back 0031 loses the record of which computers confirmed. Connections stay disconnected,
  but computers paired to a connection that is disconnected **later** can send again. Prefer
  fixing forward. If the #44 app is live, its privacy text becomes untrue: roll the app back too.
- 0031 can be rolled back with 0028 to 0030 in place, and they can be rolled back with 0031 in
  place. Among themselves: 0033, 0032, 0030, 0029, 0028; 0032 refuses while 0033 is there, and 0029 while 0032 is. 0029, 0030, 0032 and 0033 refuse to throw away receipts or
  consents unless told to. Rolling back 0032 brings back the check that misses copies: deletion must be off.
- A disconnect made in the meantime cannot be undone: the stored key is gone.

## Combining the branches

The integration branch already contains all of this. It is listed for the staged route.

Git reports a conflict in these files. "Combined" means the tree tested for this runbook.

| When         | File                                                                 | Resolution                                                                                                                                   |
| ------------ | -------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| #44 with #40 | `docs/integrations/metatrader.md`                                    | #44's lines **in the two conflicting tables only**. Taking #44's whole file brings back text that calls MetaApi a possible future connector. |
| #42 with #44 | `DisconnectDialog.tsx`, `integrationService.ts`, the connection page | #44's file                                                                                                                                   |
| #42 with #44 | `src/routes/privacy.tsx`                                             | #42's notice, with #44's description of what a disconnect does                                                                               |
| #43 with #44 | `.github/workflows/research-workspace-ci.yml`                        | Both steps. The MetaTrader 5 step goes **before** "SPR-09 switches on": a later step rebuilds the database at 0024, without 0031             |
| #43 with #44 | `scripts/local-supabase/stack.sh`                                    | Both lines, and add 0030 to the versions for `connection_disconnect_rollback_parity.sql`                                                     |

**Git reports nothing for these, and they are still needed:**

| File                                                                           | Change                                                                                                                                                                                                                                                 |
| ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `supabase/functions/account-data/adapter.ts`                                   | **A defect that exists only in the combination.** Set the person's `provider_connections` to `disconnected` just before deleting the login. Without it 1 of 24 deletions under load deleted the files but not the login. With it, 192 of 192 completed |
| `tests/db/account-deletion-connector.local.test.ts`                            | New: that situation, on the real functions and database                                                                                                                                                                                                |
| `tests/functions/account-data/no-bridge.test.ts`                               | Its stand-in database has to accept the new call; it now also checks the order                                                                                                                                                                         |
| `tests/actions/disconnect.test.ts`                                             | Expect the new answer: running jobs are cancelled too, and another person's connection answers like one that does not exist                                                                                                                            |
| `tests/components/disconnectDialog.test.tsx`                                   | Remove: `disconnect.test.tsx` makes the same three checks against the new dialog                                                                                                                                                                       |
| `src/lib/account/exportRegistry.ts`                                            | The export says it leaves out hashed tokens. It also leaves out the paired computers' names and dates, and should say so                                                                                                                               |
| `release-readiness.md`, `account-data-runbook.md`, `spr-09-owner-decisions.md` | They say a disconnect does not stop MetaTrader 5. Take the integration branch's text                                                                                                                                                                   |

## External clean-up still open

There is no record that any of this was done. Merging or deploying does not do it.

1. Delete the one remaining MetaApi account. It may hold a broker password.
2. Revoke the MetaApi token there. Until then treat it as valid and able to trade.
3. Delete the `METAAPI_TOKEN` secret in Supabase. Nothing reads it.
4. Tell the affected person to change their MetaTrader password.
5. Delete the retired functions `metaapi-decommission` and `tickscalper-authorize`.

In this order; the details are in #40's `docs/operations/f3-broker-function-metaapi.md`.
