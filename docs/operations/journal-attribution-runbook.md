# Runbook: SPR-08 journal attribution (migration 0027 and the UI flag)

> **Not part of the current release** ([`production-release.md`](production-release.md)). If 0027 is ever wanted, decide before 0030 is applied (R-1 in
> [`approval-register.md`](approval-register.md)). Its backup is gate 1 of that page, not stage 1 below.

**Nothing in this runbook has been done on any hosted environment.** Each stage needs its
own explicit owner approval before anyone runs it. Do the stages in order. **Applying 0027
to production needs a separate approval from merging the PR.**

The methodology and limits are in `docs/journal/attribution.md`.

## Merging the SPR-08 PR deploys the app to production, with the feature switched off

The Vercel project builds every push to `main` as a **production deployment**. Merging the
PR therefore ships the new code at once. It does **not** apply migration 0027 and does not
set any variable.

`VITE_JOURNAL_ATTRIBUTION_UI_ENABLED` is not set in Vercel **Preview** or **Production**, so
the feature is off in both. While it is off:

- the journal pages, the manual form and the trade page are the pre-SPR-08 ones;
- the import page is the legacy importer;
- the strategy page has no per-version journal summary;
- the app sends **no** request naming a 0027 table, column or function.

The app therefore keeps working against a database **without** 0027, which is production
today.

Proof:

- `tests/journalAttribution/flag.test.ts`;
- `scripts/e2e/journal-attribution-disabled.mjs`. In CI, this runs the flag-unset build
  against a local database rebuilt at 0026, with real sign-in, and records every request.

The flag is **build-time** and **public**, the same as `VITE_VIE_ALERTS_UI_ENABLED` (see
`docs/operations/vie-alerts-runbook.md` §Merging, which applies here word for word):

- a change takes effect only on the next build of that Vercel environment;
- a rolled-back deployment keeps the value it was built with;
- the value is visible in the bundle;
- it is not an access control: RLS, the 0027 triggers and the import RPC are.

## There is no staging environment

FortaFlow has **one** hosted Supabase project, production (`mviixxdgkwjbkqnsozkr`). The
former staging project is not listed in the account and its address no longer resolves.

- 0027 has **not** been tested on any hosted database. The evidence is local and CI only.
- **Vercel Preview has no working database.** Its variables still name the former staging
  project, so sign-in and data do not work there. Do not point Preview at production: every
  branch build would then read and write real customer data.
- If a staging project is ever restored or created, check it for 0027 first.

## Release order (each step needs its own approval)

1. Merge the PR (flag off everywhere). Verify production behaves as before.
2. **Production migration.** Stages 1 to 4 below, in one sitting.
3. Set the flag for **Production only** and redeploy (stage 5).

**Approving the merge does not approve step 2, and approving step 2 does not approve step 3.**

**Never enable the flag in an environment whose database does not have 0027.** The pages
would query columns and tables that do not exist. A green CI run, a merged PR or a working
local stack does not meet this condition; only the released environment does.

## Production state before the migration

Read-only check of production on **2026-12-23, 06:21 UTC**:

- the ledger holds 0000 to **0024**, and nothing later;
- 0027 is absent: no ledger entry (by version, name or content) and no 0027 table, function,
  column, constraint, index or trigger;
- 0026 (VIE alerts) is absent too, although it is merged. Merging does not apply migrations.

This is a check of production, not a staging test. It goes stale: stage 2 repeats it.

## Do not use `supabase db push` for this migration

Production is at 0024 and the repository also holds 0026. A dry run against a local database
at 0024 lists **both** `0026_vie_alerts.sql` and `0027_journal_attribution.sql`, so a push
would also release the VIE alerts schema, which needs its own approval. Stage 3 applies 0027
alone.

0027 depends on neither 0025 nor 0026:

- 0026 and 0025 (MT gateway, PR #34, unmerged) touch only their own `vie_*` /
  `mt_gateway_*` tables.
- Proved locally: 0027 applied to a database rebuilt at **0024** (no 0025, no 0026) in one
  transaction, then `tests/sql/journal_attribution.sql` passed all 112 checks there. The
  rollback parity suite also runs at 0024.
- Applying 0027 first leaves a gap in the ledger. When 0026 is released later,
  `supabase db push` needs `--include-all`.
- **Apply 0027 before 0030 (SPR-09).** 0030 adds its CSV-import trigger only if 0027's
  `journal_import_batches` already exists; the other way round, imports are silently not counted.

## Stage 1: verified backup

The project is on the Supabase **free plan, which has no managed backups**. Without this
stage there is nothing to restore from. **Stop if the backup or its restore check fails.**

> **Do not use the five files below.** They restore with exit 0 but leave out the sign-up trigger
> on `auth.users`, the four Storage policies and `ensure_rls` (found 2026-12-23). Use
> `scripts/ops/backup-gate/` instead. It knows 0024 and the states of the current release. **It refuses a
> database with 0026 or 0027**, so it must be extended before a backup is taken after either.

The files contain customer data and password hashes: keep them outside the repository on an
encrypted disk, and never upload or commit them. Storage files (journal images) are not
included; 0027 does not touch them.

Run stages 1 to 4 from the root of a clean checkout of the merged `main`. Take the
connection string from the dashboard (**Connect**, direct or **session** pooler on port
5432, not the transaction pooler on 6543). Type it at the prompt; never put it in a file,
chat or ticket.

```bash
read -rs PROD_DB_URL      # must contain mviixxdgkwjbkqnsozkr; percent-encode the password
case "$PROD_DB_URL" in *mviixxdgkwjbkqnsozkr*) echo ok ;; *) echo "WRONG PROJECT: stop" ;; esac
umask 077; B=~/fortaflow-backups/pre-0027-$(date -u +%Y%m%dT%H%M%SZ); mkdir -p "$B"

bunx supabase db dump --db-url "$PROD_DB_URL" --role-only -f "$B/roles.sql"
bunx supabase db dump --db-url "$PROD_DB_URL" -f "$B/schema.sql"
bunx supabase db dump --db-url "$PROD_DB_URL" --data-only --use-copy -f "$B/data.sql"
bunx supabase db dump --db-url "$PROD_DB_URL" --schema supabase_migrations -f "$B/history_schema.sql"
bunx supabase db dump --db-url "$PROD_DB_URL" --schema supabase_migrations --data-only --use-copy -f "$B/history_data.sql"
ls -l "$B"                # five files, none empty
```

**Prove that it restores.** Use a new, empty local stack in its own folder, with the
repository's own stack stopped (they share ports):

```bash
CLI="$PWD/node_modules/.bin/supabase"; REPO="$PWD"
mkdir -p ~/fortaflow-restore-check && cd ~/fortaflow-restore-check && "$CLI" init
"$CLI" start -x studio,imgproxy,realtime,storage-api,edge-runtime,logflare,vector,supavisor,mailpit,postgres-meta
LOCAL=127.0.0.1:54322/postgres
psql "postgresql://supabase_admin:postgres@$LOCAL" -X -q --single-transaction -v ON_ERROR_STOP=1 \
  -f "$B/roles.sql" -f "$B/schema.sql" -f "$B/history_schema.sql" \
  -c "set session_replication_role = replica" -f "$B/data.sql" -f "$B/history_data.sql"
echo "restore exit $?"    # must be 0
cd "$REPO"
```

`supabase_admin` is the local admin role; `postgres` may not restore `roles.sql` or the
storage tables. Then run this on production and on the copy. The numbers must match, except
for rows written since the dump:

```sql
select (select count(*) from auth.users) as users,
       (select count(*) from public.journal_entries) as trades,
       (select count(*) from public.strategies) as strategies,
       (select count(*) from public.strategy_versions) as versions,
       (select count(*) from supabase_migrations.schema_migrations) as migrations;
```

**Rehearse on the copy.** Run stages 2 to 4 against
`postgresql://postgres:postgres@127.0.0.1:54322/postgres` before production. It is the
closest substitute for staging: production's real schema and rows, but not its hosted
platform. Delete the copy afterwards (`"$CLI" stop --no-backup` in its folder).

## Stage 2: preflight

Run immediately before stage 3. **Any other answer: stop.**

```sql
select
  (select max(version) from supabase_migrations.schema_migrations) as latest,            -- 0024
  (select count(*) from supabase_migrations.schema_migrations
    where version = '0027' or name ilike '%journal_attribution%'
       or array_to_string(statements, ' ') ilike '%journal_entry_events%') as ledger_0027, -- 0
  (select count(*) from pg_class where relname like 'journal\_%' and relkind in ('r','p','v','m')
    and relname not in ('journal_entries', 'journal_entry_images')) as tables_0027,        -- 0
  (select count(*) from pg_proc
    where proname like 'journal\_%' or proname like 'import\_journal%') as functions_0027, -- 0
  (select count(*) from pg_attribute where attrelid = 'public.journal_entries'::regclass
    and not attisdropped and attname in ('strategy_version_id', 'entered_at',
      'import_batch_id', 'import_row_fingerprint')) as columns_0027;                       -- 0
```

- If 0027 is found, stop. A correction must ship as a new migration.
- If `latest` is later than 0024, find out what was released and repeat the rehearsal.
- `git status` is clean, and `git diff 69fc84346b649d7222e22c2d2f25484f8e92d277 -- supabase/migrations/0027_journal_attribution.sql`
  prints nothing: the file is the one that was reviewed and tested.
- The flag is not set in Vercel Production.
- The backup is from today and its restore check passed. Keep the row counts from stage 1.

**Risks to accept before going on:**

- 0027 adds nullable columns, checks and foreign keys, so it briefly takes an exclusive lock
  on `journal_entries`. The 5-second `lock_timeout` makes it give up instead of queueing app
  requests behind it. Choose a quiet time.
- Existing rows are left untouched: no backfill, no reinterpretation of `traded_at`.
- **From then on every journal write is logged as an event, even with the flag off.** After
  the first write, a rollback destroys data (see below).

## Stage 3: apply 0027 (production, separate approval required)

The migration and its ledger entry are one transaction: both happen, or neither does.

```bash
psql "$PROD_DB_URL" -X -q -v ON_ERROR_STOP=1 --single-transaction \
  -c "set local lock_timeout = '5s'" \
  -f supabase/migrations/0027_journal_attribution.sql \
  -c "insert into supabase_migrations.schema_migrations (version, name) values ('0027', 'journal_attribution')"
echo "exit $?"            # must be 0
psql "$PROD_DB_URL" -X -q -c "notify pgrst, 'reload schema'"
```

- `canceling statement due to lock timeout`: nothing changed. Try again at a quieter time.
- Any other error: nothing changed. Stop and investigate; do not edit the file and retry.
- Connection lost: run the stage 2 query to see whether it committed before doing anything.

## Stage 4: verify the database

Run as `postgres`, immediately after stage 3:

```sql
-- the ledger entry
select version, name from supabase_migrations.schema_migrations where version = '0027';
-- 0027 | journal_attribution

-- the three tables exist, with RLS on
select relname, relrowsecurity from pg_class
where relname in ('journal_import_batches','journal_import_rows','journal_entry_events');
-- 3 rows, all true

-- the corrected version: random event ids, numbering per user
select format_type(atttypid, atttypmod) from pg_attribute
where attrelid = 'public.journal_entry_events'::regclass and attname = 'id';            -- uuid
select pg_get_constraintdef(oid) from pg_constraint
where conrelid = 'public.journal_entry_events'::regclass and contype = 'u';
-- UNIQUE (user_id, entry_id, seq)

-- the corrected functions
select proname, md5(replace(prosrc, chr(13), '')) from pg_proc
where pronamespace = 'public'::regnamespace
  and proname in ('import_journal_batch', 'journal_attribution_problem', 'journal_entries_log')
order by proname;
-- import_journal_batch        | 27f7a2885d45dfa53340c0d89714aa5e
-- journal_attribution_problem | 10a50d9660721ceb838f19b8028037c4
-- journal_entries_log         | f03ecba6ab9aaabc1c8551c45e537a56

-- the API roles can read their own rows only, and write nothing directly
select has_table_privilege('authenticated','public.journal_entry_events','insert');   -- false
select has_table_privilege('anon','public.journal_entry_events','select');            -- false
select has_function_privilege('authenticated',
  'public.import_journal_batch(jsonb,jsonb,boolean)','execute');                      -- true
select has_function_privilege('anon',
  'public.import_journal_batch(jsonb,jsonb,boolean)','execute');                      -- false

-- existing rows unchanged (no new column filled)
select count(*) from public.journal_entries
where strategy_version_id is not null or entered_local is not null or import_batch_id is not null;  -- 0
```

Then:

- repeat the stage 1 row counts: only `migrations` changes, by 1, apart from new user rows;
- check that the advisors show no new security warnings;
- with the flag still off, sign in with a test account, then log, edit and delete one trade.

If a check fails, keep the flag off and follow "Kill switch and rollback".

The repository's evidence for the same checks:

- `tests/sql/journal_attribution.sql` (112 checks: times, attribution, provenance, events,
  imports, isolation, append-only, account deletion, catalog);
- `tests/sql/journal_attribution_rollback_parity.sql` (rollback at 0026 and at 0024);
- a local rehearsal of the database steps in stages 1 to 4 and both rollback paths, at 0024 on
  2026-12-23, with sample data only. The advisor and sign-in checks were not part of it.

**PostgREST and pg-safeupdate.** Hosted PostgREST connections preload `safeupdate`. Every
UPDATE in 0027 has a WHERE clause; `tests/journalAttribution/migrationSafeUpdate.test.ts`
guards this. The flag-on E2E exercises the import through the real API.

## Stage 5: enable the UI in production (separate approval required)

1. Confirm stages 1 to 4 and record the evidence.
2. Set `VITE_JOURNAL_ATTRIBUTION_UI_ENABLED=true` for **Vercel Production only** (never "All
   environments", and not Preview, which has no database). Only the exact value `true` works.
3. Redeploy production.
4. Verify with a test account:
   - log a trade with entry time and zone;
   - a DST-gap time is refused;
   - attribute it to a version confirmed before the entry;
   - the trade page shows planned versus actual and a "Logged" history entry;
   - import a small CSV twice: the second import adds 0;
   - check the browser network panel for failed `journal_*` requests: there should be none.

## Monitoring

- Failed calls to `rpc/import_journal_batch` in the API logs. Expected refusals are
  `22023` (bad input), `22007` (time problems) and `55000` (attribution). Anything else is a
  defect.
- `statement_timeout` (57014) on the import would mean a file near 5000 rows is slower than
  measured locally (commit ≈ 2.0 s at 5000 rows). Reduce the limit before raising the
  timeout.

## Kill switch and rollback

Use the first step that solves the problem.

0. **Hide the UI.** Remove the variable from Vercel Production and redeploy. Data stays;
   the app returns to the legacy journal and importer, which work with 0027 present (proved
   by the existing suites, which run at the latest migration).
1. **Fix forward.** Once 0027 is on production, correct it with a new migration. Never edit
   0027 or its ledger entry.
2. **Remove 0027 from the database.** This destroys attribution, trade times, import records
   and the event log. It needs a separate owner decision and a **fresh** backup (stage 1).
   Hide the UI first: a build with the flag on against a database without 0027 sends failing
   requests.

   ```bash
   psql "$PROD_DB_URL" -X -q -v ON_ERROR_STOP=1 --single-transaction -f supabase/rollback/0027_rollback.sql
   ```

   - It **refuses** (55000) while any event, batch or 0027 column value exists. That is the
     case after the first journal write, even with the flag off.
   - Only if the owner has approved losing that data, add
     `-c "set local fortaflow.rollback_discard_journal_attribution = 'on'"` before `-f`.
   - Trades and their pre-0027 columns are kept. It also removes the `0027` ledger row.
   - Its parity with the pre-0027 schema is proved at 0026 and at 0024 by
     `tests/sql/journal_attribution_rollback_parity.sql`.
   - Afterwards the stage 2 query must again give 0024 and zeros.

3. **Restore the backup: last resort**, for damage the steps above cannot repair. It loses
   everything written since the backup, and restoring over the live project has not been
   rehearsed. Plan it separately; do not improvise it.
