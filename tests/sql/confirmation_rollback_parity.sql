-- ===========================================================================
-- Rollback parity for 0022 (strategy version confirmations).
--
-- Proves supabase/rollback/0022_rollback.sql returns the schema to exactly its pre-0022
-- state on everything 0022 touches or could touch, and that 0022 really changed it in
-- between (so the comparison is not vacuous). Compared, for PUBLIC, anon,
-- authenticated and service_role:
--   * every table and column privilege on strategies, strategy_versions, backtests and
--     backtest_trades, plus their raw ACLs;
--   * user triggers on those tables;
--   * whether the confirmations table and any of 0022's functions exist.
--
-- Run from the repository root against a database AT 0021 (before 0022). One
-- transaction ending in ROLLBACK.
-- ===========================================================================
begin;

-- Guard built from row data: a constant cast would be folded at plan time.
select ('CONFIRMATION PARITY: run this before 0022 is applied; found ' || relname)::uuid
from pg_class where oid = to_regclass('public.strategy_version_confirmations');

create temporary table snap (phase text, item text, val text);

create function pg_temp.snapshot(p_phase text) returns void language sql as $$
  insert into pg_temp.snap (phase, item, val)
  select p_phase, format('table %s %s %s', r, t, p), has_table_privilege(r, format('public.%I', t), p)::text
  from unnest(array['public','anon','authenticated','service_role']) r,
       unnest(array['strategies','strategy_versions','backtests','backtest_trades']) t,
       unnest(array['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) p
  union all
  select p_phase, format('column %s %s.%s %s', r, c.relname, a.attname, p),
         has_column_privilege(r, c.oid, a.attnum, p)::text
  from unnest(array['public','anon','authenticated','service_role']) r
  cross join pg_class c
  join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
  cross join unnest(array['SELECT','INSERT','UPDATE','REFERENCES']) p
  where c.oid in ('public.strategies'::regclass, 'public.strategy_versions'::regclass,
                  'public.backtests'::regclass, 'public.backtest_trades'::regclass)
  union all
  select p_phase, format('relacl %s', c.relname),
         coalesce((select string_agg(x::text, ' ' order by x::text) from unnest(c.relacl) x), '<null>')
  from pg_class c
  where c.oid in ('public.strategies'::regclass, 'public.strategy_versions'::regclass,
                  'public.backtests'::regclass, 'public.backtest_trades'::regclass)
  union all
  select p_phase, 'user triggers',
         coalesce((select string_agg(t.tgrelid::regclass || '.' || t.tgname, ',' order by 1) from pg_trigger t
                   where not t.tgisinternal
                     and t.tgrelid in ('public.strategies'::regclass, 'public.strategy_versions'::regclass,
                                       'public.backtests'::regclass, 'public.backtest_trades'::regclass)), '<none>')
  union all
  select p_phase, 'confirmations table', coalesce(to_regclass('public.strategy_version_confirmations')::text, '<none>')
  union all
  select p_phase, 'functions from 0022',
         coalesce((select string_agg(proname, ',' order by proname) from pg_proc
                   where pronamespace = 'public'::regnamespace
                     and proname in ('confirmation_immutable', 'confirmation_cascade_only_delete',
                                     'confirmation_no_truncate', 'backtests_require_confirmation',
                                     'confirm_strategy_version')), '<none>');
$$;

select pg_temp.snapshot('before');
\i supabase/migrations/0022_strategy_version_confirmations.sql
select pg_temp.snapshot('after_0022');
\i supabase/rollback/0022_rollback.sql
select pg_temp.snapshot('after_rollback');

\pset footer off
\echo 'Items that differ between before and after the rollback (empty means none):'
select b.item, b.val as before, r.val as after_rollback
from snap b join snap r on r.item = b.item and r.phase = 'after_rollback'
where b.phase = 'before' and b.val is distinct from r.val order by b.item;

\echo 'How many items 0022 itself changed (must be > 0):'
select count(*) as changed_by_0022
from snap b join snap a on a.item = b.item and a.phase = 'after_0022'
where b.phase = 'before' and b.val is distinct from a.val;

select ('CONFIRMATION PARITY FAIL: ' || count(*) || ' items differ after rollback')::uuid
from snap b join snap r on r.item = b.item and r.phase = 'after_rollback'
where b.phase = 'before' and b.val is distinct from r.val having count(*) > 0;

select ('CONFIRMATION PARITY FAIL: snapshots incomplete: before ' || b || ', after ' || r)::uuid
from (select (select count(*) from snap where phase = 'before') b,
             (select count(*) from snap where phase = 'after_rollback') r) x
where b <> r or b < 100;

select ('CONFIRMATION PARITY FAIL: 0022 changed ' || n || ' items, so the comparison is vacuous')::uuid
from (select count(*) n from snap b join snap a on a.item = b.item and a.phase = 'after_0022'
      where b.phase = 'before' and b.val is distinct from a.val) x
where n = 0;

\echo 'Confirmation rollback parity passed.'
rollback;
