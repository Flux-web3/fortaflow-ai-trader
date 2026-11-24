-- ===========================================================================
-- Rollback parity for 0021 (FFB-090).
--
-- Proves that supabase/rollback/0021_rollback.sql restores EXACTLY the pre-0021
-- privilege state, and that 0021 really changed it in between (so the comparison is
-- not vacuous). Compared, for PUBLIC, anon, authenticated and service_role, on
-- strategy_versions, backtests and backtest_trades:
--   * every table privilege (SELECT INSERT UPDATE DELETE TRUNCATE REFERENCES TRIGGER,
--     and MAINTAIN on PostgreSQL 17+), as effective privilege (has_table_privilege);
--   * every column privilege (SELECT INSERT UPDATE REFERENCES) on every column;
--   * the raw ACLs (relacl and every attacl), as sorted sets of aclitems;
--   * user triggers and the 0021 functions (must all be gone again).
--
-- Run it from the repository root against a database AT 0020, i.e. before 0021
-- (local, or staging before 0021 is applied). One transaction ending in ROLLBACK: it
-- applies 0021 and the rollback inside it and leaves nothing behind.
--   psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -f tests/sql/evidence_rollback_parity.sql
-- ===========================================================================

begin;

-- Each guard below builds its message from row data: a constant cast would be folded
-- at plan time and raise whatever the WHERE clause says.
select ('ROLLBACK PARITY: run this before 0021 is applied; found ' || p.proname)::uuid
from pg_proc p where p.oid = to_regprocedure('public.backtests_lifecycle()');

create temporary table snap (phase text, item text, val text);

create function pg_temp.snapshot(p_phase text) returns void language sql as $$
  insert into pg_temp.snap (phase, item, val)
  -- table privileges
  select p_phase, format('table %s %s %s', r.r, t.t, p.p),
         has_table_privilege(r.r, format('public.%I', t.t), p.p)::text
  from (values ('public'), ('anon'), ('authenticated'), ('service_role')) r(r)
  cross join (values ('strategy_versions'), ('backtests'), ('backtest_trades')) t(t)
  cross join (select unnest(array['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']
                            || case when current_setting('server_version_num')::int >= 170000
                                    then array['MAINTAIN'] else array[]::text[] end)) p(p)
  union all
  -- column privileges
  select p_phase, format('column %s %s.%s %s', r.r, c.relname, a.attname, p.p),
         has_column_privilege(r.r, c.oid, a.attnum, p.p)::text
  from (values ('public'), ('anon'), ('authenticated'), ('service_role')) r(r)
  cross join pg_class c
  join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
  cross join (values ('SELECT'), ('INSERT'), ('UPDATE'), ('REFERENCES')) p(p)
  where c.oid in ('public.strategy_versions'::regclass, 'public.backtests'::regclass,
                  'public.backtest_trades'::regclass)
  union all
  -- raw table ACLs, as a sorted set
  select p_phase, format('relacl %s', c.relname),
         coalesce((select string_agg(x::text, ' ' order by x::text) from unnest(c.relacl) x), '<null>')
  from pg_class c
  where c.oid in ('public.strategy_versions'::regclass, 'public.backtests'::regclass,
                  'public.backtest_trades'::regclass)
  union all
  -- raw column ACLs
  select p_phase, format('attacl %s.%s', c.relname, a.attname),
         coalesce((select string_agg(x::text, ' ' order by x::text) from unnest(a.attacl) x), '<null>')
  from pg_class c
  join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
  where c.oid in ('public.strategy_versions'::regclass, 'public.backtests'::regclass,
                  'public.backtest_trades'::regclass)
  union all
  -- user triggers on the three tables
  select p_phase, 'user triggers',
         coalesce((select string_agg(t.tgname, ',' order by t.tgname) from pg_trigger t
                   where not t.tgisinternal
                     and t.tgrelid in ('public.strategy_versions'::regclass, 'public.backtests'::regclass,
                                       'public.backtest_trades'::regclass)), '<none>')
  union all
  select p_phase, 'functions from 0021',
         coalesce((select string_agg(proname, ',' order by proname) from pg_proc
                   where pronamespace = 'public'::regnamespace
                     and proname in ('strategy_versions_immutable', 'backtests_lifecycle',
                                     'backtest_trades_immutable', 'evidence_cascade_only_delete',
                                     'evidence_no_truncate')), '<none>');
$$;

select pg_temp.snapshot('before');
\i supabase/migrations/0021_immutable_strategy_evidence.sql
select pg_temp.snapshot('after_0021');
\i supabase/rollback/0021_rollback.sql
select pg_temp.snapshot('after_rollback');

\pset footer off
\echo 'Items that differ between before and after the rollback (empty means none):'
select b.item, b.val as before, r.val as after_rollback
from snap b join snap r on r.item = b.item and r.phase = 'after_rollback'
where b.phase = 'before' and b.val is distinct from r.val
order by b.item;

\echo 'How many items 0021 itself changed (must be > 0, or this test proves nothing):'
select count(*) as changed_by_0021
from snap b join snap a on a.item = b.item and a.phase = 'after_0021'
where b.phase = 'before' and b.val is distinct from a.val;

select ('ROLLBACK PARITY FAIL: ' || count(*) || ' items differ after rollback')::uuid
from snap b join snap r on r.item = b.item and r.phase = 'after_rollback'
where b.phase = 'before' and b.val is distinct from r.val
having count(*) > 0;

select ('ROLLBACK PARITY FAIL: snapshots are incomplete: before ' || b || ', after rollback ' || r)::uuid
from (select (select count(*) from snap where phase = 'before') as b,
             (select count(*) from snap where phase = 'after_rollback') as r) x
where b <> r or b < 100;

select ('ROLLBACK PARITY FAIL: 0021 changed ' || n || ' items, so the comparison is vacuous')::uuid
from (select count(*) as n from snap b join snap a on a.item = b.item and a.phase = 'after_0021'
      where b.phase = 'before' and b.val is distinct from a.val) x
where n = 0;

\echo 'Rollback parity passed: effective and raw privileges, triggers and functions are exactly as before 0021.'

rollback;
