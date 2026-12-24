-- Rollback for 0009_strategy_version_integrity.sql
--
-- WHY THIS FILE IS NOT IN ../migrations/
--   `supabase db push` sweeps every .sql in migrations/ in sorted order and reads
--   the version from the numeric prefix, so a rollback filed there would be
--   version 0009 too and would run immediately after the thing it undoes. Same
--   reasoning as 0001_rollback.sql. Paste this into the SQL Editor by hand, on
--   purpose, or not at all.
--
-- WHAT IT COSTS
--   Dropping strategy_versions.definition destroys every snapshot taken since 0009
--   was applied, and unlike the pre-0009 rows there is no strategy to reconstruct
--   them from — an edited strategy has moved on. So this is not symmetric with the
--   migration: 0009 recovered what it could, and this drops what 0009 recorded.
--   Every backtest run in between goes back to pointing at a version label rather
--   than at rules.
--
--   Take a verified, encrypted backup first (scripts/ops/backup-gate) if there is any
--   chance of re-applying. Do NOT copy the rows into another table or schema here: such a
--   copy stays behind when a person deletes their account, and 0032 then stops every
--   deletion until somebody removes it (docs/operations/account-data-runbook.md).
--
--   backtests.strategy_version_id is the cheap half — the text label it was
--   derived from is still in strategy_version, untouched, so dropping the FK loses
--   only the join.

-- ---------------------------------------------------------------------------
-- 4. The RPC
-- ---------------------------------------------------------------------------
-- Dropped before the column it writes, so it cannot be called against a table
-- that no longer has the column.
drop function if exists public.save_strategy_version(uuid, jsonb, text);

-- ---------------------------------------------------------------------------
-- 3. Restore the single-column foreign keys
-- ---------------------------------------------------------------------------
-- Put the 0001 constraints back before dropping the composite ones, so the child
-- tables are never briefly unparented — a window in which an orphan row could be
-- inserted and then fail the constraint being re-added.
alter table public.strategy_versions
  drop constraint if exists strategy_versions_strategy_id_fkey;
alter table public.strategy_versions
  add constraint strategy_versions_strategy_id_fkey
  foreign key (strategy_id) references public.strategies (id) on delete cascade;

alter table public.backtests
  drop constraint if exists backtests_strategy_id_fkey;
alter table public.backtests
  add constraint backtests_strategy_id_fkey
  foreign key (strategy_id) references public.strategies (id) on delete cascade;

alter table public.backtest_trades
  drop constraint if exists backtest_trades_backtest_id_fkey;
alter table public.backtest_trades
  add constraint backtest_trades_backtest_id_fkey
  foreign key (backtest_id) references public.backtests (id) on delete cascade;

alter table public.strategy_versions
  drop constraint if exists strategy_versions_strategy_id_user_id_fkey;
alter table public.backtests
  drop constraint if exists backtests_strategy_id_user_id_fkey;
alter table public.backtest_trades
  drop constraint if exists backtest_trades_backtest_id_user_id_fkey;

-- The unique constraints existed only to be the target of those composite FKs.
alter table public.strategies drop constraint if exists strategies_id_user_id_key;
alter table public.backtests  drop constraint if exists backtests_id_user_id_key;

-- Kept, not dropped: strategy_versions_user_id_idx indexes that table's own RLS
-- predicate. 0009 added it because 0001 stated the rule and missed this table, and
-- reverting the versioning work is no reason to reintroduce a sequential scan.

-- ---------------------------------------------------------------------------
-- 2. The run -> version foreign key
-- ---------------------------------------------------------------------------
-- The index goes with the column it indexes; dropping the column would take it
-- anyway, but naming it makes the intent explicit.
drop index if exists public.backtests_strategy_version_id_idx;
alter table public.backtests drop column if exists strategy_version_id;

-- ---------------------------------------------------------------------------
-- 1. The definition snapshot
-- ---------------------------------------------------------------------------
alter table public.strategy_versions
  drop constraint if exists strategy_versions_definition_source_check;
alter table public.strategy_versions
  drop column if exists definition_source,
  drop column if exists definition;
