-- Rollback for 0010_active_account.sql
--
-- WHY THIS FILE IS NOT IN ../migrations/
--   `supabase db push` sweeps every .sql in migrations/ in sorted order and reads
--   the version from the numeric prefix, so a rollback filed there would be
--   version 0010 too and would run immediately after the thing it undoes. Same
--   reasoning as 0001_rollback.sql and 0009_rollback.sql. Paste this into the SQL
--   Editor by hand, on purpose, or not at all.
--
-- WHAT IT COSTS
--   Every trader's account selection. That is a preference and not data — each one
--   is one click to re-pick, and with the column gone the client falls back to the
--   first live account on the first connected connection, which is what a new
--   account gets anyway. Nothing synced, journalled or backtested depends on it.
--
--   Take a verified, encrypted backup first (scripts/ops/backup-gate) if there is any
--   chance of re-applying. Do NOT copy the rows into another table or schema here: such a
--   copy stays behind when a person deletes their account, and 0032 then stops every
--   deletion until somebody removes it (docs/operations/account-data-runbook.md).

-- ---------------------------------------------------------------------------
-- 1. The trigger, then its function
-- ---------------------------------------------------------------------------
-- In this order because the function cannot be dropped while a trigger still
-- references it, and dropping the trigger first also means the column drop below
-- cannot fire a validation of a column that is on its way out.
drop trigger if exists profiles_validate_active_account on public.profiles;
drop function if exists public.profiles_validate_active_account();

-- ---------------------------------------------------------------------------
-- 2. The column
-- ---------------------------------------------------------------------------
-- Takes its foreign key and the partial index with it — both are dependent
-- objects, so no separate drop is needed and `if exists` covers a database where
-- the migration never landed.
alter table public.profiles
  drop column if exists active_account_id;
