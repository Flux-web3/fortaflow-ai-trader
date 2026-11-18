-- ===========================================================================
-- Precheck for 0016_parent_ownership.sql — READ-ONLY.
--
-- WHAT IT ANSWERS
-- Will 0016 apply cleanly to this database, and if not, how many rows are in
-- the way? One row per parent/child relationship 0016 tightens, with three
-- counts and nothing else:
--
--   linked_rows    child rows whose reference column is not null
--   cross_tenant   child rows whose parent exists but belongs to a DIFFERENT
--                  user than the child row's own user_id — the rows 0016 exists
--                  to make impossible, and the ones that would stop it applying
--   orphaned       child rows whose reference names a parent that does not
--                  exist at all. Should be zero: the single-column foreign keys
--                  in place before 0016 forbid it. Counted anyway, because a
--                  restore with triggers disabled or a hand-run
--                  `session_replication_role = replica` can leave them behind,
--                  and 0016 would refuse those too.
--
-- 0016 applies only if cross_tenant and orphaned are zero on every row.
--
-- WHAT IT DOES NOT RETURN
-- No row ids, no user ids, no column values — counts only, so the output is
-- safe to paste into a ticket. If a count is non-zero, the predicates below are
-- the ones to reuse (as the owner, with care) to look at the rows themselves.
--
-- SAFE ON STAGING AND PRODUCTION
-- It is a single SELECT: no DDL, no DML, no function with side effects, no
-- temporary objects. It takes only ACCESS SHARE locks, the same as any read.
-- Run it as the project owner (the `postgres` role, as the SQL Editor does), so
-- RLS does not hide rows from the count — RLS-filtered counts would read zero
-- and mean nothing. To make the read-only guarantee structural rather than a
-- promise, run it in a read-only session:
--
--   PGOPTIONS='-c default_transaction_read_only=on' \
--     psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -f supabase/checks/0016_parent_ownership_precheck.sql
--
-- or paste it into the SQL Editor as-is. Cost: one pass over each child table
-- joined to its parent by primary key — these are per-trader tables, so this is
-- milliseconds, not minutes.
--
-- The same predicates are what 0016's own guard evaluates before it changes
-- anything; this file is that guard, run ahead of time and without the abort.
-- ===========================================================================

select relationship, linked_rows, cross_tenant, orphaned
from (
  select 1 as ord, 'journal_entries.strategy_id -> strategies' as relationship,
         count(*) as linked_rows,
         count(*) filter (where p.id is not null and p.user_id <> c.user_id) as cross_tenant,
         count(*) filter (where p.id is null) as orphaned
  from public.journal_entries c
  left join public.strategies p on p.id = c.strategy_id
  where c.strategy_id is not null

  union all
  select 2, 'alerts.strategy_id -> strategies',
         count(*),
         count(*) filter (where p.id is not null and p.user_id <> c.user_id),
         count(*) filter (where p.id is null)
  from public.alerts c
  left join public.strategies p on p.id = c.strategy_id
  where c.strategy_id is not null

  union all
  select 3, 'backtests.strategy_version_id -> strategy_versions',
         count(*),
         count(*) filter (where p.id is not null and p.user_id <> c.user_id),
         count(*) filter (where p.id is null)
  from public.backtests c
  left join public.strategy_versions p on p.id = c.strategy_version_id
  where c.strategy_version_id is not null

  union all
  select 4, 'stress_tests.backtest_id -> backtests',
         count(*),
         count(*) filter (where p.id is not null and p.user_id <> c.user_id),
         count(*) filter (where p.id is null)
  from public.stress_tests c
  left join public.backtests p on p.id = c.backtest_id
  where c.backtest_id is not null

  union all
  select 5, 'trade_adherence.entry_id -> journal_entries',
         count(*),
         count(*) filter (where p.id is not null and p.user_id <> c.user_id),
         count(*) filter (where p.id is null)
  from public.trade_adherence c
  left join public.journal_entries p on p.id = c.entry_id
  where c.entry_id is not null

  union all
  select 6, 'adherence_violations.entry_id -> journal_entries',
         count(*),
         count(*) filter (where p.id is not null and p.user_id <> c.user_id),
         count(*) filter (where p.id is null)
  from public.adherence_violations c
  left join public.journal_entries p on p.id = c.entry_id
  where c.entry_id is not null

  union all
  select 7, 'journal_entry_images.entry_id -> journal_entries',
         count(*),
         count(*) filter (where p.id is not null and p.user_id <> c.user_id),
         count(*) filter (where p.id is null)
  from public.journal_entry_images c
  left join public.journal_entries p on p.id = c.entry_id
  where c.entry_id is not null
) as checks
order by ord;
