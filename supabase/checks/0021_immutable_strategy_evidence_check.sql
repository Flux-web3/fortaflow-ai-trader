-- Read-only verification of migration 0021 (FFB-090). Safe on any database: it reads
-- the catalogue only. Run after applying 0021 (staging first):
--   psql "$DATABASE_URL" -X -f supabase/checks/0021_immutable_strategy_evidence_check.sql
-- Every row should read "ok". The ledger row is read separately:
--   select version from supabase_migrations.schema_migrations where version = '0021';
-- Behaviour (what the triggers actually refuse) is proven by
-- tests/sql/evidence_immutability.sql, which writes and rolls back.

with
api_table_privileges(role_name, tbl, priv, expected) as (
  select r, t, p, e from (values ('anon'), ('authenticated')) r(r)
  cross join (values
    ('strategy_versions', 'SELECT', true),  ('strategy_versions', 'INSERT', true),
    ('strategy_versions', 'UPDATE', false), ('strategy_versions', 'DELETE', false),
    ('strategy_versions', 'TRUNCATE', false),
    ('backtests', 'SELECT', true),          ('backtests', 'INSERT', true),
    ('backtests', 'UPDATE', false),         ('backtests', 'DELETE', true),
    ('backtests', 'TRUNCATE', false),
    ('backtest_trades', 'SELECT', true),    ('backtest_trades', 'INSERT', true),
    ('backtest_trades', 'UPDATE', false),   ('backtest_trades', 'DELETE', false),
    ('backtest_trades', 'TRUNCATE', false)) m(t, p, e)
),
expected_triggers(tgname, tbl, fn, tgtype) as (
  -- tgtype bits: ROW=1 BEFORE=2 INSERT=4 DELETE=8 UPDATE=16 TRUNCATE=32
  values
    ('strategy_versions_immutable',    'public.strategy_versions', 'public.strategy_versions_immutable()',  19),
    ('strategy_versions_cascade_only', 'public.strategy_versions', 'public.evidence_cascade_only_delete()', 11),
    ('strategy_versions_no_truncate',  'public.strategy_versions', 'public.evidence_no_truncate()',         34),
    ('backtests_lifecycle',            'public.backtests',         'public.backtests_lifecycle()',          23),
    ('backtest_trades_immutable',      'public.backtest_trades',   'public.backtest_trades_immutable()',    23),
    ('backtest_trades_cascade_only',   'public.backtest_trades',   'public.evidence_cascade_only_delete()', 11),
    ('backtest_trades_no_truncate',    'public.backtest_trades',   'public.evidence_no_truncate()',         34)
),
expected_functions(fn) as (
  values ('public.strategy_versions_immutable()'), ('public.backtests_lifecycle()'),
         ('public.backtest_trades_immutable()'), ('public.evidence_cascade_only_delete()'),
         ('public.evidence_no_truncate()')
),
checks(check_name, ok) as (
  select 'anon + authenticated: SELECT/INSERT/UPDATE/DELETE/TRUNCATE on versions, runs and trades match the 0021 matrix (30 cells)',
         bool_and(has_table_privilege(role_name, format('public.%I', tbl), priv) = expected)
  from api_table_privileges
  union all
  select 'backtests column UPDATE: authenticated on status only, anon on no column',
         bool_and(has_column_privilege(r.r, 'public.backtests', a.attname, 'UPDATE')
                  = (r.r = 'authenticated' and a.attname = 'status'))
  from (values ('anon'), ('authenticated')) r(r)
  cross join pg_attribute a
  where a.attrelid = 'public.backtests'::regclass and a.attnum > 0 and not a.attisdropped
  union all
  select 'the 7 evidence triggers exist, are enabled, call the right function and fire on the right events',
         count(*) = 7
  from expected_triggers e
  join pg_trigger t on t.tgname = e.tgname and t.tgrelid = e.tbl::regclass and not t.tgisinternal
  where t.tgfoid = to_regprocedure(e.fn) and t.tgtype = e.tgtype and t.tgenabled = 'O'
  union all
  select 'the 5 trigger functions exist and pin search_path to empty',
         count(*) = 5
  from expected_functions f
  join pg_proc p on p.oid = to_regprocedure(f.fn)
  where p.proconfig @> array['search_path=""']
  union all
  select 'none of the 5 functions is executable by anon, authenticated or PUBLIC',
         count(*) = 5 and bool_and(
           not has_function_privilege('anon', p.oid, 'EXECUTE')
           and not has_function_privilege('authenticated', p.oid, 'EXECUTE')
           and not exists (select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x
                           where x.grantee = 0 and x.privilege_type = 'EXECUTE'))
  from expected_functions f
  join pg_proc p on p.oid = to_regprocedure(f.fn)
  union all
  select 'evidence_cascade_only_delete() is SECURITY DEFINER (its parent lookup must not depend on the caller)',
         coalesce((select prosecdef from pg_proc where oid = to_regprocedure('public.evidence_cascade_only_delete()')), false)
  union all
  select 'no other trigger on the evidence tables would bypass or duplicate these (informational: user triggers = 7)',
         (select count(*) from pg_trigger
          where not tgisinternal
            -- Later, known triggers with their own checks: 0022's confirmation gate and
            -- 0023's version write guard (it only adds refusals for API roles).
            and tgname not in ('backtests_require_confirmation', 'strategy_versions_write_guard')
            and tgrelid in ('public.strategy_versions'::regclass, 'public.backtests'::regclass,
                            'public.backtest_trades'::regclass)) = 7
)
select case when ok then 'ok' else 'NOT OK' end as result, check_name
from checks;
