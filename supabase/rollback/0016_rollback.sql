-- ---------------------------------------------------------------------------
-- Rollback for 0016_parent_ownership.sql
--
-- NOT in supabase/migrations/ on purpose: `supabase db push` applies every .sql
-- in that directory in sorted order and reads the version from the numeric
-- prefix, so a rollback filed there would be version 0016 too and would undo
-- its own migration on the very next deploy. Same reasoning as
-- 0001_rollback.sql and every rollback since. Paste this into the SQL Editor by
-- hand, on purpose, or not at all.
--
-- WHAT IT COSTS
-- No data. It only swaps constraints back, so no row is deleted, nulled or
-- re-owned. What it gives up is the guarantee: once this runs, a signed-in
-- trader can again create rows of their own that point at another trader's
-- strategy, version, backtest or journal entry (finding R-48). Prefer fixing
-- forward unless 0016 is the proven cause of an outage.
--
-- ORDER
-- The single-column keys go back BEFORE the composite ones are dropped, so the
-- seven children are never briefly unparented — the same order 0009_rollback
-- uses, for the same reason. Every existing row satisfies the single-column key
-- (it is strictly weaker than the composite one), so re-adding it cannot fail.
-- Idempotent: every add is preceded by a drop-if-exists.
-- ---------------------------------------------------------------------------

-- 1. Restore the 0001 / 0009 / 0015 single-column foreign keys, with their
--    original names and delete actions.
alter table public.journal_entries
  drop constraint if exists journal_entries_strategy_id_fkey;
alter table public.journal_entries
  add constraint journal_entries_strategy_id_fkey
  foreign key (strategy_id) references public.strategies (id) on delete set null;

alter table public.alerts
  drop constraint if exists alerts_strategy_id_fkey;
alter table public.alerts
  add constraint alerts_strategy_id_fkey
  foreign key (strategy_id) references public.strategies (id) on delete set null;

alter table public.backtests
  drop constraint if exists backtests_strategy_version_id_fkey;
alter table public.backtests
  add constraint backtests_strategy_version_id_fkey
  foreign key (strategy_version_id) references public.strategy_versions (id) on delete set null;

alter table public.stress_tests
  drop constraint if exists stress_tests_backtest_id_fkey;
alter table public.stress_tests
  add constraint stress_tests_backtest_id_fkey
  foreign key (backtest_id) references public.backtests (id) on delete cascade;

alter table public.trade_adherence
  drop constraint if exists trade_adherence_entry_id_fkey;
alter table public.trade_adherence
  add constraint trade_adherence_entry_id_fkey
  foreign key (entry_id) references public.journal_entries (id) on delete cascade;

alter table public.adherence_violations
  drop constraint if exists adherence_violations_entry_id_fkey;
alter table public.adherence_violations
  add constraint adherence_violations_entry_id_fkey
  foreign key (entry_id) references public.journal_entries (id) on delete cascade;

alter table public.journal_entry_images
  drop constraint if exists journal_entry_images_entry_id_fkey;
alter table public.journal_entry_images
  add constraint journal_entry_images_entry_id_fkey
  foreign key (entry_id) references public.journal_entries (id) on delete cascade;

-- 2. Drop the composite keys 0016 added.
alter table public.journal_entries      drop constraint if exists journal_entries_strategy_id_user_id_fkey;
alter table public.alerts               drop constraint if exists alerts_strategy_id_user_id_fkey;
alter table public.backtests            drop constraint if exists backtests_strategy_version_id_user_id_fkey;
alter table public.stress_tests         drop constraint if exists stress_tests_backtest_id_user_id_fkey;
alter table public.trade_adherence      drop constraint if exists trade_adherence_entry_id_user_id_fkey;
alter table public.adherence_violations drop constraint if exists adherence_violations_entry_id_user_id_fkey;
alter table public.journal_entry_images drop constraint if exists journal_entry_images_entry_id_user_id_fkey;

-- 3. Drop the two (id, user_id) keys 0016 created. Only after §2: the composite
--    keys depend on them.
--
--    strategies_id_user_id_key and backtests_id_user_id_key are NOT dropped.
--    0009 created them and 0009's own composite keys (strategy_versions,
--    backtests and backtest_trades) still depend on them; they belong to
--    0009_rollback.sql.
alter table public.strategy_versions drop constraint if exists strategy_versions_id_user_id_key;
alter table public.journal_entries   drop constraint if exists journal_entries_id_user_id_key;
