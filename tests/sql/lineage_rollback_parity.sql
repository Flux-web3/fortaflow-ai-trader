-- ===========================================================================
-- Rollback parity for 0023 (strategy version lineage).
--
-- Proves supabase/rollback/0023_rollback.sql returns the catalog to exactly its pre-0023
-- state on everything 0023 touches, and that 0023 really changed it in between (so the
-- comparison is not vacuous). Compared for PUBLIC, anon, authenticated and service_role:
--   * table and column privileges on strategies, strategy_versions, backtests and
--     backtest_trades, plus their raw ACLs;
--   * user triggers on those tables; constraints and columns of strategy_versions;
--   * the full definition (md5 of pg_get_functiondef) and ACL of the 0009
--     save_strategy_version(uuid, jsonb, text), and which 0023 functions exist;
--   * constraints of strategies and the version-label column defaults (0023 G9).
--
-- Run from the repository root against a database AT 0022 (before 0023). One transaction
-- ending in ROLLBACK.
-- ===========================================================================
begin;

select ('LINEAGE PARITY: run this before 0023 is applied; found ' || proname)::uuid
from pg_proc where proname = 'create_strategy' and pronamespace = 'public'::regnamespace;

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
  select p_phase, 'strategy_versions constraints',
         (select string_agg(conname || '=' || pg_get_constraintdef(oid), ' | ' order by conname)
          from pg_constraint where conrelid = 'public.strategy_versions'::regclass)
  union all
  select p_phase, 'strategy_versions columns',
         (select string_agg(attname || ':' || format_type(atttypid, atttypmod), ',' order by attnum)
          from pg_attribute where attrelid = 'public.strategy_versions'::regclass and attnum > 0 and not attisdropped)
  union all
  select p_phase, 'save_strategy_version(uuid,jsonb,text) definition',
         md5(pg_get_functiondef('public.save_strategy_version(uuid, jsonb, text)'::regprocedure))
  union all
  select p_phase, 'save_strategy_version(uuid,jsonb,text) acl',
         coalesce((select string_agg(x::text, ' ' order by x::text) from pg_proc p, unnest(p.proacl) x
                   where p.oid = 'public.save_strategy_version(uuid, jsonb, text)'::regprocedure), '<null>')
  union all
  select p_phase, 'strategies constraints',
         (select string_agg(conname || '=' || pg_get_constraintdef(oid), ' | ' order by conname)
          from pg_constraint where conrelid = 'public.strategies'::regclass)
  union all
  select p_phase, format('default %s.%s', c.relname, a.attname),
         coalesce(pg_get_expr(d.adbin, d.adrelid), '<none>')
  from pg_attribute a join pg_class c on c.oid = a.attrelid
  left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
  where (c.oid, a.attname) in (('public.strategies'::regclass, 'version'),
                               ('public.backtests'::regclass, 'strategy_version'))
  union all
  select p_phase, 'functions from 0023',
         coalesce((select string_agg(p.oid::regprocedure::text, ',' order by 1) from pg_proc p
                   where p.pronamespace = 'public'::regnamespace
                     and (p.proname in ('create_strategy', 'version_write_guard', 'strategy_definition_of',
                                        'strategy_version_label')
                          or p.oid::regprocedure::text = 'save_strategy_version(uuid,jsonb,text,uuid,uuid,jsonb)')), '<none>');
$$;

select pg_temp.snapshot('before');
\i supabase/migrations/0023_strategy_version_lineage.sql
select pg_temp.snapshot('after_0023');
\i supabase/rollback/0023_rollback.sql
select pg_temp.snapshot('after_rollback');

\pset footer off
\echo 'Items that differ between before and after the rollback (empty means none):'
select b.item, b.val as before, r.val as after_rollback
from snap b join snap r on r.item = b.item and r.phase = 'after_rollback'
where b.phase = 'before' and b.val is distinct from r.val order by b.item;

\echo 'How many items 0023 itself changed (must be > 0):'
select count(*) as changed_by_0023
from snap b join snap a on a.item = b.item and a.phase = 'after_0023'
where b.phase = 'before' and b.val is distinct from a.val;

select ('LINEAGE PARITY FAIL: ' || count(*) || ' items differ after rollback')::uuid
from snap b join snap r on r.item = b.item and r.phase = 'after_rollback'
where b.phase = 'before' and b.val is distinct from r.val having count(*) > 0;

select ('LINEAGE PARITY FAIL: snapshots incomplete: before ' || b || ', after ' || r)::uuid
from (select (select count(*) from snap where phase = 'before') b,
             (select count(*) from snap where phase = 'after_rollback') r) x
where b <> r or b < 100;

select ('LINEAGE PARITY FAIL: 0023 changed ' || n || ' items, so the comparison is vacuous')::uuid
from (select count(*) n from snap b join snap a on a.item = b.item and a.phase = 'after_0023'
      where b.phase = 'before' and b.val is distinct from a.val) x
where n = 0;

\echo 'Lineage rollback parity passed.'
rollback;
