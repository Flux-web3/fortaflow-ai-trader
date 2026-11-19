-- Rollback for 0021 (FFB-090). STAGING OR LOCAL ONLY. Never run against production
-- without a separate, explicit owner decision.
--
-- Restores exactly the pre-0021 privilege state and removes everything 0021 created:
--   * re-grants what 0021 revoked from anon and authenticated —
--       strategy_versions: UPDATE, DELETE, TRUNCATE
--       backtests:         UPDATE (whole table; the status-only column grant is removed)
--       backtest_trades:   UPDATE, DELETE, TRUNCATE
--     (0021 revoked exactly these, from exactly these two roles; nothing else);
--   * drops the 7 triggers and the 5 functions;
--   * removes the 0021 ledger row where a Supabase ledger exists.
-- It re-opens the holes 0021 closed. Use it only to unblock a broken app path, and
-- record why. It touches no data row.
--
-- tests/sql/evidence_rollback_parity.sql proves the effective privileges after this file
-- equal those before 0021 (every table and column privilege, for every role).
--
-- Run it as ONE transaction:
--   psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 --single-transaction -f supabase/rollback/0021_rollback.sql
-- It contains no BEGIN/COMMIT itself, so the parity test can run it inside its own
-- transaction.

drop trigger if exists strategy_versions_immutable    on public.strategy_versions;
drop trigger if exists strategy_versions_cascade_only on public.strategy_versions;
drop trigger if exists strategy_versions_no_truncate  on public.strategy_versions;
drop trigger if exists backtests_lifecycle            on public.backtests;
drop trigger if exists backtest_trades_immutable      on public.backtest_trades;
drop trigger if exists backtest_trades_cascade_only   on public.backtest_trades;
drop trigger if exists backtest_trades_no_truncate    on public.backtest_trades;

drop function if exists public.strategy_versions_immutable();
drop function if exists public.backtests_lifecycle();
drop function if exists public.backtest_trades_immutable();
drop function if exists public.evidence_cascade_only_delete();
drop function if exists public.evidence_no_truncate();

-- The column-level grant first, so no column ACL entry is left behind.
revoke update (status) on public.backtests from authenticated;

grant update, delete, truncate on public.strategy_versions to anon, authenticated;
grant update, truncate         on public.backtests         to anon, authenticated;
grant update, delete, truncate on public.backtest_trades   to anon, authenticated;

do $$
begin
  if pg_catalog.to_regclass('supabase_migrations.schema_migrations') is not null then
    delete from supabase_migrations.schema_migrations where version = '0021';
  end if;
end;
$$;
