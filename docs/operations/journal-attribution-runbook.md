# Runbook: SPR-08 journal attribution (migration 0027 and the UI flag)

**Nothing in this runbook has been done on any hosted environment.** Each stage needs its
own explicit owner approval before anyone runs it. Do the stages in order, staging before
production.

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

## Release order (each step separately approved)

1. Merge the PR (flag off everywhere). Verify production behaves as before.
2. Apply 0027 to **staging** (stage 1 below) and verify (stage 2).
3. Set `VITE_JOURNAL_ATTRIBUTION_UI_ENABLED=true` for **Preview only** and redeploy. Verify
   on staging (stage 3).
4. Apply 0027 to **production** (stages 1–2 again).
5. Set the flag for **Production only** and redeploy. Verify (stage 3).

**Never enable the flag in an environment whose database does not have 0027.** The pages
would query columns and tables that do not exist. A green CI run, a merged PR or a working
local stack does not meet this condition; only the released environment does.

## Stage 1: apply migration 0027

**Preconditions.** Check all of these on the target database:

- **0027 has never been applied there.**
  - `select version from supabase_migrations.schema_migrations where version = '0027';`
    returns no row.
  - `select to_regclass('public.journal_entry_events');` returns null.
  - If either finds 0027, **stop**. A correction must then ship as a new migration.
- **0026 and 0025 do not matter.** 0027 depends on neither:
  - 0026 (VIE alerts) and 0025 (MT gateway, PR #34, unmerged) touch only their own
    `vie_*` / `mt_gateway_*` tables.
  - Proved locally: 0027 applied to a database rebuilt at **0024** (no 0025, no 0026) in one
    transaction, then `tests/sql/journal_attribution.sql` passed all 100 checks there. The
    rollback parity suite also runs at 0024.
  - The hosted FortaFlow project's ledger, read on 2026-12-22, ends at **0024**: neither 0026
    nor 0027 is applied. Applying 0027 there before 0026 leaves a gap in numbering, which
    `supabase db push` handles with `--include-all` when 0026 follows later. Record the
    order actually used.
- **Existing journal rows** need nothing. 0027 adds nullable columns only, and existing rows
  are left untouched: no backfill, no reinterpretation of `traded_at`.

**Apply.** Run `supabase db push` against the target, or run
`supabase/migrations/0027_journal_attribution.sql` as `postgres` in one transaction.

## Stage 2: verify the database

Run as `postgres`:

```sql
-- the three tables exist, with RLS on
select relname, relrowsecurity from pg_class
where relname in ('journal_import_batches','journal_import_rows','journal_entry_events');
-- 3 rows, all true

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

Also check that the advisors show no new security warnings.

The repository's evidence for the same checks:

- `tests/sql/journal_attribution.sql` (100 checks: times, attribution, provenance, events,
  imports, isolation, append-only, account deletion, catalog);
- `tests/sql/journal_attribution_rollback_parity.sql` (rollback at 0026 and at 0024).

**PostgREST and pg-safeupdate.** Hosted PostgREST connections preload `safeupdate`. Every
UPDATE in 0027 has a WHERE clause; `tests/journalAttribution/migrationSafeUpdate.test.ts`
guards this. The flag-on E2E exercises the import through the real API.

## Stage 3: enable the UI in one environment

1. Confirm stages 1–2 for that environment and record the evidence.
2. As a separate approved change, set `VITE_JOURNAL_ATTRIBUTION_UI_ENABLED=true` for **that
   Vercel environment only** (never "All environments"). Only the exact value `true` works.
3. Redeploy that environment.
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

0. **Hide the UI.** Remove the variable from that Vercel environment and redeploy. Data stays;
   the app returns to the legacy journal and importer, which work with 0027 present (proved
   by the existing suites, which run at the latest migration).
1. **Remove the feature from the database.** This destroys attribution, trade times, import
   records and the event log.
   - It needs a separate owner decision, and an export first if the data must be kept.
   - Run `supabase/rollback/0027_rollback.sql` in one transaction.
   - The rollback **refuses** (55000) while any event, batch or 0027 column value exists,
     unless the session sets `fortaflow.rollback_discard_journal_attribution = 'on'`.
   - Its parity with the pre-0027 schema is proved at 0026 and at 0024 by
     `tests/sql/journal_attribution_rollback_parity.sql`.
   - It also removes the `0027` row from `supabase_migrations.schema_migrations`.
2. Hide the UI (step 0) **before** step 1, never after: a build with the flag on against a
   database without 0027 sends failing requests.
