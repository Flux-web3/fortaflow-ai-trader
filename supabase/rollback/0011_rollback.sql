-- Rollback for 0011_backtest_trade_geometry.sql
--
-- WHY THIS FILE IS NOT IN ../migrations/
--   `supabase db push` sweeps every .sql in migrations/ in sorted order and reads the
--   version from the numeric prefix, so a rollback filed there would be version 0011
--   too and would run immediately after the thing it undoes. Same reasoning as
--   0001_rollback.sql and 0009_rollback.sql. Paste this into the SQL Editor by hand,
--   on purpose, or not at all.
--
-- WHAT IT COSTS
--   Every exit time, stop, target and size recorded since 0011 was applied. Unlike
--   0009 there is no partial recovery to attempt and no reconstruction to fall back
--   on: the engine computes these while the run is in memory and the run is gone, so
--   the only way to restore them is to backtest again — which produces a different
--   test, not the same one. Charts of saved runs lose their exit markers and their
--   stop and target lines, and fall back to the entry marker `traded_at` still
--   supports.
--
--   Take a verified, encrypted backup first (scripts/ops/backup-gate) if there is any
--   chance of re-applying. Do NOT copy the rows into another table or schema here: such a
--   copy stays behind when a person deletes their account, and 0032 then stops every
--   deletion until somebody removes it (docs/operations/account-data-runbook.md).
--
--   Re-applying 0011 afterwards restores the columns as NULL; that backup is the
--   only thing that restores the values.

alter table public.backtest_trades
  drop column if exists exit_time,
  drop column if exists stop_price,
  drop column if exists target_price,
  drop column if exists units;

-- Column comments go with their columns; nothing to drop separately.
--
-- No policy, grant or index to restore — 0011 added none, because row-level security
-- on backtest_trades is per row and new columns inherited it.
