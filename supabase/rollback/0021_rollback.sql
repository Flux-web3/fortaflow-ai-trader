-- Rollback for 0021 (FFB-090). Restores the pre-0021 grants and removes the three
-- evidence triggers and their functions. It re-opens the holes 0021 closed (owner edits
-- to versions, finished runs and trades over the Data API), so use it only to unblock a
-- broken app path, and record why. It does not touch any row.
-- Remove the ledger row in the same transaction so a re-apply is possible.
begin;
drop trigger if exists strategy_versions_immutable on public.strategy_versions;
drop trigger if exists backtests_lifecycle          on public.backtests;
drop trigger if exists backtest_trades_immutable    on public.backtest_trades;
drop function if exists public.strategy_versions_immutable();
drop function if exists public.backtests_lifecycle();
drop function if exists public.backtest_trades_immutable();
-- 0001's effective grants: Supabase default privileges give API roles all table
-- privileges and RLS decides rows.
grant update, delete on public.strategy_versions to anon, authenticated;
grant update          on public.backtests        to anon, authenticated;
grant update, delete  on public.backtest_trades  to anon, authenticated;
delete from supabase_migrations.schema_migrations where version = '0021';
commit;
