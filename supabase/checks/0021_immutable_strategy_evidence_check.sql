-- Read-only verification of migration 0021 on any database (staging first).
-- Safe on production: it only reads the catalogue.
--   psql "$DATABASE_URL" -X -f supabase/checks/0021_immutable_strategy_evidence_check.sql
-- Every line should read "ok". The ledger row is read separately (list_migrations or
-- select version from supabase_migrations.schema_migrations where version = '0021').
select case when ok then 'ok' else 'NOT OK' end as result, check_name
from (values
  ('strategy_versions_immutable trigger enabled',
   exists (select 1 from pg_trigger where tgname = 'strategy_versions_immutable'
           and tgrelid = 'public.strategy_versions'::regclass and tgenabled = 'O')),
  ('backtests_lifecycle trigger enabled',
   exists (select 1 from pg_trigger where tgname = 'backtests_lifecycle'
           and tgrelid = 'public.backtests'::regclass and tgenabled = 'O')),
  ('backtest_trades_immutable trigger enabled',
   exists (select 1 from pg_trigger where tgname = 'backtest_trades_immutable'
           and tgrelid = 'public.backtest_trades'::regclass and tgenabled = 'O')),
  ('authenticated cannot UPDATE/DELETE strategy_versions',
   not has_table_privilege('authenticated', 'public.strategy_versions', 'UPDATE')
   and not has_table_privilege('authenticated', 'public.strategy_versions', 'DELETE')),
  ('authenticated cannot UPDATE/DELETE backtest_trades',
   not has_table_privilege('authenticated', 'public.backtest_trades', 'UPDATE')
   and not has_table_privilege('authenticated', 'public.backtest_trades', 'DELETE')),
  ('authenticated may UPDATE backtests.status only',
   has_column_privilege('authenticated', 'public.backtests', 'status', 'UPDATE')
   and not has_column_privilege('authenticated', 'public.backtests', 'metrics', 'UPDATE')
   and not has_column_privilege('authenticated', 'public.backtests', 'strategy_version_id', 'UPDATE')),
  ('authenticated keeps INSERT on versions/backtests/trades and DELETE on backtests',
   has_table_privilege('authenticated', 'public.strategy_versions', 'INSERT')
   and has_table_privilege('authenticated', 'public.backtests', 'INSERT')
   and has_table_privilege('authenticated', 'public.backtest_trades', 'INSERT')
   and has_table_privilege('authenticated', 'public.backtests', 'DELETE')),
  ('anon has no write on evidence tables',
   not has_table_privilege('anon', 'public.strategy_versions', 'UPDATE')
   and not has_table_privilege('anon', 'public.backtest_trades', 'UPDATE')
   and not has_column_privilege('anon', 'public.backtests', 'status', 'UPDATE')),
  ('trigger functions not executable by anon/authenticated',
   to_regprocedure('public.backtests_lifecycle()') is not null
   and to_regprocedure('public.strategy_versions_immutable()') is not null
   and to_regprocedure('public.backtest_trades_immutable()') is not null
   and not coalesce(has_function_privilege('authenticated', to_regprocedure('public.backtests_lifecycle()'), 'EXECUTE'), true)
   and not coalesce(has_function_privilege('anon', to_regprocedure('public.backtests_lifecycle()'), 'EXECUTE'), true)
   and not coalesce(has_function_privilege('authenticated', to_regprocedure('public.strategy_versions_immutable()'), 'EXECUTE'), true)
   and not coalesce(has_function_privilege('authenticated', to_regprocedure('public.backtest_trades_immutable()'), 'EXECUTE'), true)),
  ('trigger functions pin search_path to empty',
   (select bool_and(proconfig @> array['search_path=""']) from pg_proc
    where proname in ('strategy_versions_immutable', 'backtests_lifecycle', 'backtest_trades_immutable')
      and pronamespace = 'public'::regnamespace))
) as c(check_name, ok);
